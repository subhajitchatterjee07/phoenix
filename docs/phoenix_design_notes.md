# Phoenix: design notes (running list for the HLD/LLD)

## Resume model: REPLAY FROM THE START (important)
After a crash, the new worker re-runs the task's workflow function from the top.
Every step that already has a row in `events` returns its saved result instantly
(no LLM call, no email). Execution continues normally from the first step with no row.

Why not just jump to the first missing step?
- The workflow keeps working data in memory (e.g. the list of 50 summaries that
  step 101 "write report" needs). A crash wipes that memory.
- Replaying steps 1..89 rebuilds those variables from the saved results in `events`,
  cheaply: each finished step is just a lookup.
- So workflow code can be written as an ordinary function; the @step wrapper does
  the crash-proofing.

Consequence (the determinism rule):
- Replay must make the same decisions in the same order as the first run.
- Anything unpredictable (LLM calls, now(), random(), API calls) must happen INSIDE
  a @step, so its result is saved once and replayed after that.
- Calling now()/random() in workflow code OUTSIDE a step can send a replay down a
  different branch than the original run.

## The @step contract (current version)
When step N of task T is called:
1. Look in `events` for (T, N). If a row exists, return the saved result. Run nothing.
2. Otherwise, run the actual function.
3. Save the result, ONLY IF tasks.fencing_token = my token AND the lease is live
   (one statement):
   - normal step: write the `events` row
   - side-effect step (email etc.): write the `events` row + `outbox` row in ONE transaction
   If rejected: stop working on T entirely, go back to the loop and claim another task.
4. Return the result.

Errors inside a step:
- Transient (timeout, 429, 5xx): retry with exponential backoff + jitter (use Retry-After if given).
- Permanent (404), or transient still failing after retries: record events.status = ERROR
  with `error` text, and the task continues.

Step lifecycle: (not reached) -> running, in memory only -> OK | ERROR (row committed).
A crash or rejected write while running leaves NO row: "unsaved = never happened".
No STARTED rows in `events`: they would give visibility, but replay would have to treat
them as not done (extra rule, extra write per step). Visibility comes from logs/traces (L5).

## Components (H2)
- Phoenix API (HTTP): the only door for humans. Start task (insert tasks PENDING); approve/reject
  (decisions + tasks back to PENDING in one transaction). Optional MCP adapter calls the API,
  never the DB, and never exposes Approve.
- Worker x N: long-running loop; claim task, run steps. Writes tasks (claim/lease/status),
  events, outbox (creates rows). Calls the LLM provider directly, inside @step.
- Dispatcher: sends PENDING outbox rows with idem_key, marks them SENT. Never touches tasks.
- Postgres: single source of truth. Blob storage: large step outputs.
- Boxes never call each other: they coordinate through Postgres rows (durable, independent
  failure, no addresses needed, one source of truth, retries via leases). Cost: up to one poll
  interval of latency; Postgres is the central dependency.

## Data flow of one email (H3)
1. Worker, step 81 inside @step: LLM call for the body, then ONE transaction (token current +
   lease live): events row (42, 81, OK) + outbox row (hash(42,81), Acme, body, PENDING).
2. Dispatcher: finds PENDING row, calls email provider with idem_key, marks row SENT.
3. Email provider delivers to Acme and drops repeats with the same key.

## Decisions so far
- Sequential steps inside a task; fan-out later.
- Keep fencing_token (monotonic, +1 per claim; guarded writes check my token + live lease).
- Lease 30 s, renew every 10 s; poll every ~5 s with jitter. Worst takeover ~ lease + poll.
- Claim guard is an allowlist: status IN ('PENDING','RUNNING').
- Single status column on tasks; human decisions in `decisions` (task_id, step_id).
- Approve = one transaction (insert decision + task back to PENDING, lease cleared).
- DONE when the last step commits; email delivery is tracked in outbox.status.
- Workers are long-running loops (claim -> run -> release -> claim next), not one pod per task.
- events.status (OK | ERROR) + error text: status for code, error for humans.
- Postgres as the queue (no RabbitMQ/Kafka for now). Reasons: one transaction can cover
  claim + events + outbox (a broker can't join a DB transaction: the dual-write problem);
  task state (leases, WAITING_APPROVAL for days, replay) has to live in the DB anyway;
  load is tiny (few long tasks), so polling is cheap; one less system to run.
  Revisit if: many short tasks, low-latency pickup, or fan-out to many consumers.
  Then: keep the outbox and add a relay that publishes outbox rows to the broker.
- One codebase, three entry points (api, worker, dispatcher), one Docker image.
  A modular monolith, not microservices: all three share one Postgres on purpose.
- Schema changes go through numbered migrations (PHX-006, 16 Nov 2026).
  `migrations/NNN_name.sql` files are applied in name order by `src/migrate.ts`
  (`npm run db:migrate`), and a `schema_migrations` table records which have run.
  Each file runs in ONE transaction with its `schema_migrations` row (a crash leaves
  all of it or none). A session advisory lock serialises migrators, so 3 workers
  booting together apply each file exactly once.
  Rejected: Postgres `docker-entrypoint-initdb.d` (runs only on an empty volume, so
  L5's `workflow_version` column could never reach an existing database);
  `CREATE TABLE IF NOT EXISTS` in one file (can't express ALTERs).
  Ordering at boot (PHX-010): a one-shot `migrate` compose service; api, worker and
  dispatcher wait for it with `condition: service_completed_successfully`, because
  `pg_isready` only means "accepting connections", not "schema ready".
- Configuration (PHX-007, 16 Nov 2026): LLD §9 values are env vars of the same name,
  validated with zod at boot; any bad value stops the process with every problem listed.
  Added to §9: `DATABASE_URL` (required) and the name `POLL_JITTER_MS` (§9 had only the value).
  LLM settings (base URL, key, model) are deferred to PHX-011.
- LLM client and fake (PHX-009, 16 Nov 2026): the official `openai` npm client talks to
  OpenRouter; the fake LLM speaks the same API, so switching between the fake and a real
  model (e.g. `deepseek/deepseek-chat`) is only a base URL + key + model change.
  Every LLM call sends `X-Phoenix-Task` and `X-Phoenix-Step` headers (OpenRouter ignores
  them) so the fake can count calls per (task, step); the chaos assertion "LLM calls per
  saved step = 1" reads `GET /stats`. Rejected: counting by a hash of the prompt (two
  steps with the same prompt would merge).
- Image and paths (PHX-010, 16 Nov 2026): one multi-stage Node image (`phoenix-app`)
  compiles `src/` and `testing/` to `dist/src` and `dist/testing`, so commands are
  `node dist/src/<box>.js`; `migrations/` is copied to `dist/migrations`. Inside compose,
  `DATABASE_URL` uses host `postgres`. Fake LLM listens on 9001 (HLD §8; PHX-009 had 8090
  by mistake).
- LLM client settings (PHX-011, 16 Nov 2026): `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`
  default to the fake, so a paid model is only used when all three are set on purpose.
  The `openai` client runs with `maxRetries: 0`: its default would silently retry 429/5xx
  twice under our own step() retries (LLD §4.3), multiplying calls and hiding them from
  `events.attempts`. One retry layer, and it is ours.
- Seed script (PHX-012, 16 Nov 2026): `testing/seed.ts` (`npm run seed -- "<goal>"`)
  inserts a PENDING task straight into Postgres. DEV/TEST ONLY: it bypasses the API, which
  stays the product's only task writer (HLD §4). Needed until `POST /tasks` (PHX-043).
- Phase 1 workflow (PHX-013, 16 Nov 2026): `src/workflows.ts` `runTask` is hard-coded and
  naive on purpose: fetch → summarise each source → report, results only in memory.
  "fetch" reads `input.sources` (texts) from the task row; the real `fetch_page` (web) is
  phase 7. Step ids: 1 = fetch, 2..N+1 = summaries, N+2 = report.
- Phase 1 worker (PHX-014, 16 Nov 2026): `workOnce` = SELECT a PENDING task, UPDATE it to
  RUNNING, run, mark DONE. Naive on purpose: the SELECT→UPDATE gap lets two workers run
  the same task (test widens the ~1 ms gap to 50 ms to make it deterministic).
  TEMPORARY DEVIATION from LLD §3.1/§5.1: if the workflow throws, the task is marked
  FAILED with `failure_reason`, because with no leases yet "leave it alone" would mean
  RUNNING forever. Replaced by retries (phase 3) and lease expiry (phase 5).
- Large step results (PHX-017, 17 Nov 2026): LLD §2 sends results over
  `INLINE_RESULT_MAX_BYTES` (64 KB) to blob storage via `result_pointer`, but no blob store is
  designed yet. Until it is, `saveEvent` THROWS a clear error for such results (nothing in
  phases 2-4 produces them). Parked as PHX-064 on the board, to be designed later.
  `withTransaction(fn, db = pool)` takes an optional pool so tests can use a throwaway database.
- step() part 1 (PHX-018, 17 Nov 2026): `StepContext` gains optional `db` (tests only; the
  worker never sets it), added to LLD §4.1. Until PHX-019, `step()` only replays: a saved
  row is returned without calling `fn` (OK → value, ERROR → value); a step with no saved
  row throws "running new steps arrives in PHX-019". Nothing calls `step()` yet.
- step() part 2 (PHX-019, 17 Nov 2026): `fn` returns `StepOutput<T> = { value, tokens? }`
  so `step()` can save `events.tokens` (LLM steps pass `reply.tokens`; others omit it).
  If `fn` throws, nothing is saved and the error is rethrown (retries PHX-026, ERROR rows
  PHX-027). The first run returns the JSON round-tripped value (via canonicalJson), so it is
  identical to what replay returns; values JSON would change (Date, undefined) are rejected.
- Time and randomness (PHX-020, 17 Nov 2026): `now(ctx)` (epoch ms) and `random(ctx)` are
  plain functions in `step.ts`, not `ctx.now()` methods, so `StepContext` stays plain data.
  ESLint bans `Date.now()`, `new Date()` (no args), `Math.random()`, `crypto.randomUUID()`
  and `fetch` in `src/workflows.ts`; file I/O and MCP calls are left to review (rule 1).
- Porting the workflow (PHX-021, 17 Nov 2026): `fn(args, { stepId, signal })` so LLM steps
  can tag `X-Phoenix-Step` and pass the abort signal (LLD §4.3). Until the fencing guard
  (PHX-038), a duplicate key on save (another worker saved the step first) is thrown as
  `Fenced`, and the worker drops the task without changing its status (design rule 5).
  The phase 1 "fetch" (reading `input.sources`) is not a step: it is deterministic, so step
  ids are 1..N = summaries, N+1 = report.
- Chaos kill loop (PHX-022, 18 Nov 2026): the fake LLM's latency knob
  (`FAKE_LLM_LATENCY_MS`) is pulled forward from PHX-024 so tasks last long enough for a
  kill to land mid-task; the call is counted on arrival, so a call cut off by a kill still
  counts. Until leases (phase 5), the harness SIMULATES LEASE EXPIRY: after each kill it
  sets the task back to PENDING (test-only; no product code). First run: 20 kills on a
  201-step task → DONE, 220 LLM calls, 19 steps called exactly twice (the one in flight at
  each kill), no saved step ever paid again.
- Chaos 2 pass rules (PHX-023, 18 Nov 2026): the only LLM call allowed to repeat is the step
  IN FLIGHT at a kill (called, never saved). Steps run one at a time, so each crash wastes at
  most one call: (1) DONE with all steps saved, (2) every step called ≥ 1, (3) extra calls
  ≤ kills. A first "at most twice per step" rule was wrong: two kills can land in the same
  in-flight step (seen: 3 and 4 calls) while total extra calls stayed ≤ kills. Proven to
  fail on a broken replay (finished steps re-paid): 16 extra calls for 5 kills. Limit: one
  re-paid finished step could hide inside the allowance if some kills land during boot.
- Fake LLM faults (PHX-024, 18 Nov 2026): 429 (+ optional Retry-After), 500 and hang rates,
  set by env or at runtime via `POST /faults` so a chaos run can switch faults on without
  restarting the fake (which would reset its counters). Failed calls are counted too, so
  phase 3 can see retries in `/stats`.
- Error classification (PHX-025, 18 Nov 2026): each tool turns its failures into LLD §4.3
  types at its boundary, so `step()`'s retries only ask "transient or permanent?".
  429/408/5xx/timeout/connection → `TransientError` (429 carries `Retry-After`); other 4xx →
  `PermanentError`; our own aborted signal → `Fenced` (only a lost lease aborts it, so it is
  never retried). A 404 is permanent for the STEP, not the task. "LLM reply has no content"
  stays unclassified until real data says whether it is a glitch or a content filter.
- Retries (PHX-026, 18 Nov 2026): `runWithRetries` in `step.ts`, wired into `step()`.
  Full-jitter backoff per LLD §4.3; a 429's `Retry-After` replaces backoff but is CAPPED at
  `BACKOFF_CAP_MS` (30 s), so a provider saying "wait an hour" cannot stall the task: after
  5 attempts the step fails permanently instead. Only `TransientError` is retried. The wait
  is abortable (lease lost → `Fenced`). `events.attempts` now holds the real count.
- Recorded failures (PHX-027, 18 Nov 2026): when retries end in `PermanentError`, `step()`
  saves an ERROR row (message, real attempt count, no result) and returns `{ ok: false }`;
  replay returns it without calling `fn`. The workflow (approved) CONTINUES without a failed
  source: the report is told "Source N: not available (reason)". The task fails only if
  every summary failed or the report step itself failed (nothing to deliver).
- Chaos 3 pass rule (PHX-028, 18 Nov 2026): 20 tasks, fake LLM 429 on 30% of calls, no
  Retry-After (backoff path). Five 429s in a row (0.3^5 = 0.24% of calls) is an honest
  give-up, so "every task DONE" would flake about 1 run in 20. Approved rule: (1) no task
  stuck; each is DONE or FAILED only with "gave up after 5 attempts" (report step gave up),
  (2) every ERROR row is a 5-attempt give-up, (3) some OK step has attempts > 1, (4) per
  step, fake LLM calls ≥ saved attempts (≥, not =: the naive claim may run a step twice
  until PHX-036). Rule (3) first counted give-up rows too and missed "attempts always 1".
- Fake email (PHX-029, 18 Nov 2026): the design said only "honours Idempotency-Key, counts
  deliveries per key". Decided: `POST /emails` with an `Idempotency-Key` header. A repeat
  key with the same body replays the original `{ id }` (Stripe / Resend behaviour); a
  repeat key with a different body is a 409, so two steps sharing one key (breaking D4)
  fail loudly instead of silently dropping an email. No key → 400: our dispatcher always
  sends one. No fault knobs until a ticket needs them (dispatcher retries are unit-tested
  with a stub). Chaos 4 checks every outbox key has one delivery and no extra keys exist.
- Failpoints (PHX-030, 18 Nov 2026): not in the HLD or LLD, only on the board. Decided:
  `failpoint(name)` SIGKILLs its own process when `CRASH_AT` equals `name`: a true kill -9,
  so no finally or exit handler can tidy up the half-done work we want to test. The names
  are a closed list in config, so a typo fails at boot instead of never firing (a failpoint
  that never fires makes a chaos test pass for nothing). The code stays stateless: the
  chaos script makes a crash happen once by restarting without `CRASH_AT`. The mechanism
  ships now; the points are placed by PHX-031 (outbox) and PHX-032 (dispatcher).
- Side-effect steps (PHX-031, 18 Nov 2026). LLD §5.5 fixed the transaction; the call shape
  was open because the registry and planner (§6) aren't built. Decided: (1) one `step()`
  with an optional outbox builder, `step(ctx, type, args, fn, { outbox: (value) => row })`;
  `saveEvent` inserts the outbox row in the same transaction; an ERROR outcome writes no
  outbox row. (2) Until the planner exists, task input may carry `email: { to, guarantee }`,
  and the workflow then adds a final `send_email` step whose brief is the report. (3) The
  LLM writes the body; the subject is the task goal. Failpoints `between_event_and_outbox`
  (inside the transaction) and `after_outbox_commit` live in `saveEvent`. 031a = save,
  031b = step() + workflow.
- Dispatcher send (PHX-032, 22 Nov 2026). LLD §7 locked a row "in a transaction" without
  saying whether the lock is held during the HTTP send. Decided: HOLD it. BEGIN, lock one
  due row (SKIP LOCKED), send, mark SENT, COMMIT. A second dispatcher skips the row, so
  nothing is sent twice in parallel. If the dispatcher dies mid-send, Postgres drops the
  lock, the row is still PENDING, and the next pass resends with the SAME idem_key, which
  the provider dedupes. The cost is one connection and an open transaction per send,
  bounded by the new `EMAIL_TIMEOUT_MS` (10 s). The new `EMAIL_BASE_URL` defaults to the
  fake, like `LLM_BASE_URL`. A timeout or network error is transient: we can't know if
  the email was delivered, and a resend with the key is safe. 032a = client, 032b = loop.
- Dispatcher retries (PHX-033, 22 Nov 2026). LLD §7 named `backoff(attempts)` without
  defining it. Decided: reuse the step formula and config (`backoffMs()` moved out of
  `runWithRetries` and shared): full jitter, 1 s base, 30 s cap, Retry-After capped, so 8
  attempts span about 2 minutes. An unclassified error counts as transient (a glitch
  shouldn't lose an email; a real bug still ends FAILED after 8). The failed row backs off,
  so the rows behind it are sent meanwhile (fixes B-29). AT_MOST_ONCE (033b): mark SENT and
  COMMIT before the send, never retry; if the send throws, set FAILED + last_error so an
  operator sees it may not have arrived.
- Chaos 4 (PHX-034, 22 Nov 2026): `chaos/p4-outbox.sh`, the phase 4 gate. It crashes the
  worker at `between_event_and_outbox` and at `after_outbox_commit`, then the dispatcher at
  `after_send_before_sent`, each one starting a single container with `CRASH_AT` and waiting
  for exit 137 (D-26). Worker crashes use the kill-loop's simulated lease expiry (RUNNING
  back to PENDING) until phase 5. AT_LEAST_ONCE only: the dispatcher failpoint is on that
  path, and AT_MOST_ONCE ordering is proven by unit tests (PHX-033b). It failed as expected
  on an event committed before its outbox row, and on a dispatcher that changes the key.
- H5 spike (PHX-035, 22 Nov 2026): a shared provider limit, retry and cost budgets. The
  problem: the provider's limit is per API key, but each worker backs off on its own. Three
  polite workers still add up, and 5 attempts per call multiply the load during an outage.
  Under sustained overload, steps used up their attempts and were recorded as ERROR, so a
  few minutes of outage did permanent damage. Decided:
  1. **A shared cool-down**, not a token bucket. One row, `provider_cooldown('llm', until)`.
     Any 429 or 5xx pushes `until` forward (Retry-After, else backoff, GREATEST so never
     back), and every LLM attempt waits it out first. A token bucket would need one write
     per call on a hot row, plus the provider's real limit to configure it. Deferred until
     real limits matter.
  2. **The cool-down is the retry budget.** While it holds, no worker calls the provider.
  3. **A 429 doesn't use an attempt** (the provider did no work), but waiting is bounded by
     `OVERLOAD_MAX_WAIT_MS` = 15 min per step. 5xx and timeouts still count toward the 5.
     I first offered "waiting doesn't count" as enough. It wasn't: every real call during an
     outage is a 429 and counted, so steps still failed after about 2.5 min. Corrected
     before deciding.
  4. **Cost:** per-task `token_budget` and `max_steps` only (P7, PHX-039). No global cap;
     the provider-side spend limit on the API key is the outer guard.
  Scope: LLM only; the dispatcher keeps per-row backoff (PHX-033). New tickets: PHX-066
  (table + shared wait), PHX-067 (429s don't count, bounded wait).
- Heartbeat (PHX-037, 22 Nov 2026). The LLD covered "renew returns 0 rows → abort" but not
  a renew that throws. Decided: one failure isn't proof we lost the task (the 30 s lease
  tolerates 2 missed beats), so log it and retry next beat. But after a full lease with no
  successful renew, abort: another worker may own the task, and we'd keep paying for LLM
  calls whose saves will be rejected. The timer is a chained `setTimeout` instead of the
  sketch's `setInterval`, so a slow renew never overlaps the next. `stop()` also has to
  handle a renew that is in flight when it's called (a flag, not just `clearTimeout`).
- Phase 5 order and guard shape (PHX-038/040a, 22 Nov 2026). Guarded saves need a worker
  that holds a real lease, but the worker only got `claim()` + heartbeat in PHX-040, two
  tickets after the guards. Shipping the guards first would have rejected every save.
  Decided: a new PHX-040a wires the claim + heartbeat into the worker first. The chaos
  scripts now fast-forward lease expiry (`SET lease_expires_at = now()`) instead of setting
  a task back to PENDING. Then PHX-038 guards the saves. Guard shape: the `tokens_used`
  UPDATE at the top of `saveEvent`'s transaction becomes the guard (my token AND a live
  lease AND RUNNING; 0 rows → ROLLBACK → `Fenced`). It also locks the task row until
  COMMIT, so no claim can bump the token between the guard and the events/outbox inserts:
  the same safety as LLD §5.4's `INSERT ... WHERE EXISTS`, with one check instead of two.
- Limits and finish (PHX-039, 22 Nov 2026). The LLD had `step()` fail the task itself when
  a limit was hit, and didn't say how it learns `tokens_used`. Decided: (1) the claim
  returns `token_budget` and `tokens_used`; `ctx` carries them, and `step()` adds each newly
  saved step's tokens. Only the owner adds tokens (guarded saves), so the count is exact
  with no query per step. A step's cost is only known after it runs, so the budget can be
  overshot by one step at most; the check is `used >= budget` before each new step.
  (2) `step()` throws `LimitExceeded`; the worker writes the guarded FAILED with the reason.
  All task-status writes stay in the worker, and a limit stays distinct from an unexpected
  error (which PHX-040 leaves to lease expiry). DONE and FAILED are guarded by my token
  (LLD §5.6); 0 rows means someone else owns the task now, so the worker writes nothing.
- Worker error policy (PHX-040, 22 Nov 2026). The LLD said an unexpected error leaves the
  task for lease expiry (another worker retries within 30 s). But the workflow also threw
  plain errors for its own final verdicts (invalid input, "no source could be summarised",
  a report or email recorded as failed). Those replay to the same error, so under the
  literal rule they would cycle forever. Decided: a `TaskFailed` class for verdicts
  (`LimitExceeded` extends it); the worker writes the guarded FAILED for those. Everything
  else (bugs, the database down at the finish, NonDeterminism after a bad deploy) is logged
  and left for a retry. A task that keeps hitting the same bug retries every ~30 s forever:
  the poison-task gap, tracked as B-40 until phase 9 (DLQ).
- Freeze and block-loop (PHX-041, 22 Nov 2026). The LLD said `kill -STOP` / `kill -CONT`.
  Measured: our containers run with `init: true`, so `docker kill --signal STOP` stops only
  PID 1 (docker-init, state `T`) while node keeps running (`Sl`). A freeze built that way
  freezes nothing, and Chaos 5 would pass vacuously. `freeze.sh` uses `docker pause` (the
  cgroup freezer stops every process). The "block the event loop" step is a vitest test,
  not a step in the product (your call). A step busy-waits synchronously while a separate
  child process claims the task; the busy loop ends when the child's marker file appears
  (no timing guesses), and the blocked step's save must be `Fenced` with nothing written.
- Chaos 5 (PHX-042, 22 Nov 2026), the phase 5 gate, with real leases (nothing
  fast-forwarded). HLD P2 says takeover "within ~35 s", but by the design's own numbers
  the worst case is lease 30 + poll 5 + jitter 1 = 36 s. The script asserts ≤ 38 s
  (36 + 2 s for docker/psql), computed from those defaults, and prints the measured time.
  It runs in CI. The task is about 61 s long (60 sources at 1 s), so when the frozen worker
  wakes, the new owner is still RUNNING; that makes the fencing token, not the status
  check, what rejects it.
- Shared cool-down built (PHX-066, 22 Nov 2026), as decided in H5 (D-30). The opt-in is per
  step, `step(..., { provider: "llm" })`, so built-in steps (`now`, `random`) never touch
  the table. Before every attempt, `runWithRetries` waits out the provider's cool-down.
  On a 429 or 5xx it pushes the cool-down forward (Retry-After, else backoff) instead of
  sleeping alone; the next pass waits it out with everyone else. `TransientError` now
  carries the HTTP status, so a timeout or connection error (which may be only this
  worker's network) does NOT pause every worker. Chaos 3 still passes: 108 LLM calls vs
  119–123 before, 19 steps retried vs 26–30. Still to come in PHX-067: 429s don't use an
  attempt, bounded by `OVERLOAD_MAX_WAIT_MS`.
- 429s are free (PHX-067, 22 Nov 2026), the rest of H5 (D-30). In `runWithRetries` a 429
  doesn't use one of the 5 attempts. The backoff exponent still grows through a streak of
  429s (a separate failure counter), so the provider isn't hammered every 0.5 s. The bound
  is the clock since the step's first 429 (cool-down waits included): at
  `OVERLOAD_MAX_WAIT_MS` (15 min) the step ends as PermanentError "provider overloaded for
  N min". This supersedes D-24's Chaos 3 rule: with only 429s injected nothing can give up
  any more, so the gate is now strict (every task DONE, no ERROR rows), and "retries
  happened" means a step made more calls than its saved attempts.
- API bodies (PHX-043, 29 Nov 2026). LLD §8's `POST /tasks` body had no `input`, but every
  task needs `input.sources`, so an API-created task would always have ended FAILED.
  Decided: `input` is required and checked with the workflow's own zod schema (`Input`,
  exported from `workflows.ts`: one source of truth), so a bad input is a 400 at once, not
  a FAILED task later. zod runs in each handler (`safeParse` → 400 with
  `z.prettifyError`), with no Fastify type-provider dependency. `maxSteps` defaults to
  `DEFAULT_MAX_STEPS`, and `tokenBudget` to none.
- Approval step (PHX-045, 29 Nov 2026). LLD §4.6 sketched `requestApproval` as its own code
  (lookup, park, save). Decided: build it ON `step()`. Its fn reads the decision for its own
  step id; with none, it parks the task (guarded like a save: my token + live lease +
  RUNNING, so owner and lease are cleared) and throws `Suspend`, which `step()` doesn't save.
  Replay, NonDeterminism, the step limit and the guarded save come free. Until the planner
  (phase 7), task input `approval: true` makes the workflow request approval of the report
  before any email (the same stand-in pattern as `email`, D-27). A REJECTED that reaches the
  worker anyway is a `TaskFailed` verdict; normally the API fails the task itself (§5.7).
- Approve / reject (PHX-046, 29 Nov 2026). Two gaps in LLD §5.7. (1) Who decides: the body
  carries `decidedBy` (plus an optional `comment`). There's no auth yet; who may approve is
  a later design item, logged as a known gap. (2) Which step: the task row doesn't record
  the step it waits at, and approving the wrong one would set PENDING and loop the task
  back into parking forever. Decided: derive it. A parked task waits at its first step with
  no event (`max(step_id) + 1`), and the guarded UPDATE checks that in the same statement:
  a wrong step is a 409. No new column. Reject also writes `failure_reason`, so
  `GET /tasks/:id` says who rejected it and why.
- L5 spike (PHX-048, 29 Nov 2026): code changes with tasks in flight, and observability.
  The problem: replay assigns step ids in call order, so a deploy that adds a step 4 makes
  every task saved past step 3 hit `NonDeterminism` and retry forever. Tasks waiting days
  for approval can't be drained first. Decided:
  1. **Pin `workflow_version` per task** (migration 003, set at creation), with every live
     version's workflow kept side by side in code. Any change that moves steps or changes
     their args is a new version; a version is deleted only when no unfinished task uses it.
     Rejected: Temporal-style patch markers (branches pile up in the code), and draining
     (impossible with day-long approvals).
  2. **Workers claim only versions they have** (`workflow_version = ANY($mine)` in the claim),
     so a rolling deploy never hands a v2 task to an old pod. Rejected: stop-the-world deploys.
  3. **Observability:** pino JSON logs with taskId, stepId, fencingToken and workerId on every
     line (a takeover = same taskId, higher token), plus two alert queries (RUNNING with no new
     event for N min; PENDING outbox older than N min). OpenTelemetry deferred.
  Consequence (stated, not asked): `NonDeterminism` now means an existing version was edited,
  a bug. It stays on D-34's retry path, so a rollback heals the task. New tickets: PHX-069
  (version pinning), PHX-070 (JSON logs), PHX-071 (stuck queries), PHX-072 (Chaos L5).
- Version pinning built (PHX-069, 29 Nov 2026), as decided in L5 (D-42). Migration 003 adds
  `tasks.workflow_version` (default 1). `WORKFLOWS = { 1: runTask }` and
  `CURRENT_WORKFLOW_VERSION = 1` live in `workflows.ts`. The API passes the current version
  into `createTask`, and the worker passes `Object.keys(WORKFLOWS)` into `claim()`.
  `queries.ts` takes both as arguments rather than importing `workflows.ts`, which would
  make an import cycle (workflows → step → queries). The claim's `versions` argument
  defaults to `[1]` for tests only.
- JSON logs built (PHX-070, 29 Nov 2026), as decided in L5 (D-42). `src/log.ts` has pino
  10.4.0, pinned as a direct dependency (the version Fastify already ships). Every line
  carries `workerId`. Worker lines add `taskId` and `fencingToken`, the dispatcher's add
  `taskId`, `stepId` and `idemKey`, and `step()` logs one `step N saved` line with all four.
  Written synchronously: pino's default SonicBoom buffer is async, so a `kill -9` would lose
  exactly the lines just before the crash. Two exceptions: the failpoint line stays on
  `console.error` (synchronous to a pipe, printed right before SIGKILL), and `migrate`
  (one-shot) prints plain text. Message wording is unchanged, so the chaos greps still match.
- Stuck alerts (PHX-071, 29 Nov 2026). The L5 decision named two queries but not where they
  run or what N is. Decided: `GET /alerts` on the API, for a monitor to poll (pull-based, no
  new process; the dispatcher must never read `tasks`). Thresholds `STUCK_TASK_MINUTES` = 20
  (above H5's 15 min overload wait, so a step waiting out a provider outage isn't a false
  alarm) and `STUCK_OUTBOX_MINUTES` = 10 (8 attempts with a 30 s backoff cap end in about
  4 min). "Progress" is `tasks.updated_at`, which every guarded save and the claim set and a
  renew doesn't; a test pins that, since the query depends on it.
- Chaos L5 (PHX-072, 29 Nov 2026). No real v2 exists until the planner, so the rolling deploy
  is staged in-process (your call): two simulated pods with different `WORKFLOWS` maps, a
  real database and the fake LLM, and a test-only v2 that adds a `now` step at the start, so
  every step id moves. The only product change is a seam: `workOnce(db, run, versions)`
  (default: its own `WORKFLOWS` keys). A control replays the v1 task with v2's code and gets
  `NonDeterminism`: the board's L5 question, shown rather than described.
- Step registry (PHX-049, 29 Nov 2026). LLD §6.1 and PLAN_FORMAT.md disagreed: the LLD's args
  pointed at earlier steps by number (`textRef: number`, `fromSteps`), while PLAN_FORMAT
  resolves `$page` / `$fees[*]` into values first and validates "after resolution". Decided:
  resolved values, so each schema checks exactly what the step receives (and what
  `input_hash` fingerprints), and no step needs database access to read other steps. Scope:
  only the 4 types that can run today (llm_summarize, write_report, request_approval,
  send_email); the others join with their phase, so the planner can never propose a step
  with no implementation. v1's own step args stay as they are (pinned).
- Planner step (PHX-050, 29 Nov 2026). Two gaps. (1) The fake LLM answered everything with
  `fake answer <hash>`, which isn't a plan. Decided: the fake recognises `make_plan` by a
  fixed marker at the start of the system prompt and answers with a plan (default: forEach
  `$input.sources` → `llm_summarize`; then `write_report`). `POST /plan` replaces it, for
  Chaos 7; `/reset` restores it. There's no plan bypass in the product. The marker string
  is written in both places (product code must not import test code), and a test keeps
  them equal. (2) A planner reply that isn't valid JSON is a `TransientError`: model output
  varies, so asking again usually fixes it, up to the 5 attempts, then ERROR → the task
  FAILS with the reason. Workflow v2 isn't registered in `WORKFLOWS` until the interpreter
  exists (PHX-052/053). 050a = the fake's planner mode, 050b = `makePlan`.
- Plan validation (PHX-051, 30 Nov 2026). PLAN_FORMAT says args are validated "after
  resolution", but values that hold references are only known at run time, and the most
  common planner slip (a wrong arg name) is visible right away. Decided: `validatePlan`
  checks up front, before any step is paid for: structure, known step types, unique ids,
  every required arg present and no unknown ones, literal values (no `$` / `{{ }}`) against
  the schema, `forEach` over a real list in the task input, and the expanded step count +
  `make_plan` against `max_steps`. Values that hold references are checked when the
  interpreter resolves them (PHX-052). All problems go into one `TaskFailed` reason, each
  naming its path (`plan[0].do[0].args: missing "text"`). It's a hand-written walk, not a
  zod union, because union errors don't say which item failed. 051a = all of that,
  051b = references point at something defined earlier.
- Plan interpreter (PHX-052, 30 Nov 2026). PLAN_FORMAT gives the runner's shape, but not
  what happens when one step fails for good. Decided: the v1 rule (D-23), made general.
  A failed `llm_summarize` becomes the text "not available (<reason>)" and the plan goes on.
  A failed `write_report`, `request_approval` or `send_email` fails the task, and so does a
  `write_report` whose inputs all failed (there's nothing to deliver). `resolve()` is pure,
  so a replay rebuilds identical args. Resolved args are checked against the registry; an
  invalid one is a `TaskFailed` naming the step. 052a = `resolve()`, 052b = the step runners
  and the loop over a plan's steps; `forEach` and `$id[*]` are PHX-053.
- Loops and workflow v2 live (PHX-053, 1 Dec 2026). `resolve()` now handles `$id[*]` (every
  iteration's result, in order) and `{{name.field}}` (the current loop element; a whole-string
  `{{name}}` keeps its type, inside text it's interpolated). The interpreter runs a loop body
  once per element in input order, so replays get the same step ids. `runTaskV2` = `makePlan`
  → `validatePlan` → `runSteps`, registered as `WORKFLOWS[2]` and made current. D-49 (your
  call): under v2, `POST /tasks` accepts any JSON object as `input`. The planner reads it, and
  `validatePlan` rejects a plan that doesn't fit it, so "no sources" is now a FAILED task with
  a reason, not a 400. v1 tasks keep v1's schema (pinned). Chaos 6 and the README quick start
  create v2 tasks, so they tell the fake planner to plan the approval + email. Also: the
  100-line PR limit was dropped (ruleset check removed, CI job deleted).
- Naive baseline (PHX-060, 1 Dec 2026), for phase 8's metrics. Decided (your call): a worker
  flag, `NAIVE_BASELINE=1` (default `0`, compose passes it through), rather than a separate
  runner that would re-implement the workflows and drift. With it on, `step()` runs `fn` with
  the same retries but never looks up or saves anything, so a crash means the task starts
  over and pays again. A side effect goes straight to the provider with a fresh random key,
  so a repeat is a duplicate. Workflows, planner, leases and fakes are identical: the only
  difference is the durability, which is exactly what the comparison measures.
- Recovery metrics (PHX-061, 1 Dec 2026). Scenario (your call): the outreach agent, 20
  companies each summarised and emailed, then a report (42 steps), with a `kill -9` at 25 /
  50 / 75 % of the run under Phoenix and under `NAIVE_BASELINE=1`. A final-email-only plan
  would almost never show a duplicate. `npm run metrics` (tsx, by hand before a release,
  not CI) writes `docs/metrics/recovery.json` + `.md`, and fails if Phoenix ever breaks a
  guarantee (> 1 extra call per crash, or any duplicate). Timing was noise-bound at first
  (negative "time lost", cold starts), so each mode gets a discarded warm-up run, each
  point is the median of 3, and a time inside the no-crash runs' own spread shows as
  "≈ 0". The fake LLM gained `GET /tokens` for exact token counts.
- fetch_page (PHX-076, 1 Dec 2026). The first step that reaches the web, with a URL chosen by
  an LLM-written plan, which makes it an SSRF risk (the metadata service, Postgres, internal
  APIs). Decided (your call): an allowlist, `WEB_ALLOWED_HOSTS` (host:port pairs; the default
  is just the fake web server), http(s) only, and redirects never followed, so an allowed host
  can't bounce a fetch elsewhere. "Any public host, block private IPs" is a known gap for later
  (DNS rebinding and redirects make it subtle). The fake web server (port 9003) generates a
  stable page from any path, lets you set pages, and has 404 / redirect / fault knobs. Page
  text is tags stripped and capped at 20,000 characters (under the 64 KB limit). A failed
  fetch degrades like a summary (D-48 extended): one dead link shouldn't fail the task.
- web_search (PHX-077, 1 Dec 2026). `web_search { query }` → `{ query, results (≤ 5), topUrl }`,
  matching PLAN_FORMAT's `$search.topUrl`. The engine is operator config (`WEB_SEARCH_URL`,
  default: the fake web server's `/search`), not chosen by the plan, so it needs no allowlist;
  the URLs it returns still go through `fetch_page`'s allowlist. The fake's results link to its
  own pages, built from the request's Host, so a worker that searched via `fake-web:9003` can
  fetch them. No results is permanent, and it degrades like a fetch. Replay returns the
  **saved** results even after the engine's answer changes, with 0 new searches or fetches
  (tested). PLAN_FORMAT's example plan now runs end to end as written; its old arg names
  (`textRef`) were fixed to the registry's (`text`).
- phoenix-tools, calculate (PHX-055, 1 Dec 2026). The Python MCP server, `tools-server/`
  (official SDK `mcp==1.27.0`, FastMCP, Streamable HTTP on 8100, `stateless_http` per LLD §6.3
  rule 4, internal to compose). `calculate` uses a ~20-line stdlib `ast` walker, not
  `simpleeval`/`sympy`: no dependency for something this small, and the allowlist of node
  types is visible in one place. Limits found by testing: an exponent cap (`9**9**9` hangs the
  process, and with it every task waiting on the server) and a 200-character cap; `True + 1`
  is refused (bools are ints in Python). `requirements.txt` instead of the LLD's
  `pyproject.toml`: the image's pip (25.0) can't install a dependency group, and a single pin
  is all we need. CI gets a pytest job; `chaos:p0` makes a real MCP call (2*(3+4) = 14).
- MCP client (PHX-057, 1 Dec 2026). `src/tools/mcp.ts`, `@modelcontextprotocol/sdk` 1.32.2.
  `callTool(server, tool, args, signal)`: the allowlist is checked before any connection; one
  connection per call (the servers are stateless and a call runs once per step). Errors per LLD
  §4.3. I first mapped JSON-RPC InvalidParams / MethodNotFound to permanent, but a breakage
  showed no test could reach it: both the TS SDK and Python FastMCP return bad arguments and
  unknown tools as tool *error results* (checked live against phoenix-tools), so the branch was
  deleted. A server that did send such a protocol error would be retried, then saved as ERROR.
  No `MCP_TIMEOUT_MS`: the SDK's 60 s default bounds a call, and nobody needs to tune it yet.
- Tool steps (PHX-058, 1 Dec 2026). PHX-056 (analyze_table, describe_stats) dropped (your
  call): `calculate` alone proves tools as durable steps, and pandas would add ~100 MB. So
  `analyze_data` is gone too, and the default `MCP_ALLOWLIST` is just `phoenix-tools: [calculate]`.
  New registry types: `calculate { expression }` (→ phoenix-tools) and `mcp_tool { server, tool,
  input }` (any allowlisted read-only tool). Both are saved steps and, like fetches, degrade on
  a permanent failure (D-48). Found while building it: `write_report.from` only took strings,
  so a calculated number (or an mcp_tool object) couldn't reach a report. It now takes any
  values and JSON-encodes non-strings in the prompt; the "every input failed" check had to
  learn that inputs may not be strings (a test caught the crash).
- Chaos 7b (PHX-059, 1 Dec 2026). The phase 7b gate: (A) kill -9 phoenix-tools mid-call; the
  connection error is transient, so the step retries and succeeds once the server is back;
  (B) kill the worker with both calculations saved; the replay makes 0 MCP calls. The server
  stays stateless: it logs one line per call, and `docker compose logs` keeps them across a
  kill, so the script counts calls there. `TOOLS_DELAY_MS` (chaos only, like the fake LLM's
  latency) makes the kill land mid-call. Runs in CI (~1.5 min).
- Real-model proof (REL-04, 1 Dec 2026). Two runs on DeepSeek via OpenRouter, recorded in
  `docs/proof/` (unedited Postgres rows): plan + calculate + approval + email; and a kill -9
  mid-task with each step running exactly once. $0.0019 for both. Two findings, logged as gaps
  (D-55), not fixed for v1.0: (1) the model copied computed values into a plan literal instead
  of referencing the `calculate` steps, which validation can't detect; (2) it wrapped `$id[*]` in
  an extra list, which only works because `write_report.from` accepts any values since PHX-058.
  Releases now get an annotated tag and a GitHub Release page (CONTRIBUTING).
- Terminal chat (PHX-078, 1 Dec 2026, post-v1.0). Nobody would use Phoenix through hand-written
  curl JSON. Decided (your call): an interactive REPL, `npm run phoenix` (`src/cli.ts`), over
  the REST API: a client like curl, so "boxes coordinate only through Postgres" is untouched.
  A typed line is the goal; `/attach` files become `input.sources` for the next goal only.
  It polls the task, then its steps (in that order, so a DONE task's steps are all there),
  printing the plan and each step; the last report in full. An approval is a y/n question;
  Enter leaves it parked (a default "no" would fail the task by accident). Ctrl-C stops
  watching, never the task. Needed one API addition, `GET /tasks?limit=` (newest first) for
  `/list`. No new dependencies (readline, fetch).
- fetch_page on the open web (PHX-079, 1 Dec 2026, closes B-59). Decided (your call): any public
  site, safely. Rules: hosts in WEB_ALLOWED_HOSTS stay trusted (the fake web is private). Any
  other host: http(s), port 80/443, and every IP it resolves to must be public (no loopback,
  private, link-local / metadata, CGNAT, multicast, reserved; IPv4-mapped IPv6 counts as IPv4).
  The check runs INSIDE the connection's `lookup` hook (node:http), so the IP checked is the IP
  connected to: no DNS-rebinding gap. Node skips `lookup` for an IP literal, so literals are
  checked before the request (found on review; `http://169.254.169.254/` would have got through).
  Redirects are now followed by hand (≤ 5), each hop a new request through the same checks.
  Reads ≤ 2 MB; text types only. Known limit: the text extraction is still tag stripping, so
  menus and navigation come along (a readability extractor is a later improvement).
- Live search on Tavily (PHX-080, 1 Dec 2026). Decided (your call): Phoenix only, through Tavily's
  REST API (the setup file's "Path B"); nothing installed on the machine or into Claude Code.
  `WEB_SEARCH=fake|tavily` (default fake, so tests and chaos stay offline and free). Keyless
  by default (verified live: Tavily allows rate-limited keyless search), `TAVILY_API_KEY`
  optional. Results are mapped to `{ title, url }`, so the step's saved shape, PLAN_FORMAT's
  `$search.topUrl` and replay are unchanged. Known limit: page text keeps HTML entities
  (`&nbsp;`) and menus; a proper extractor (or Tavily's extract) is a later improvement.
- First live run with real search (D-57, 1 Dec 2026, on PHX-080). DeepSeek planned
  `web_search → llm_summarize($search_orcl)`, summarising the search RESULT (an object), not a
  fetched page; `llm_summarize.text` only took strings, so the task FAILED after 3 searches.
  Fix, as D-54 did for reports: `text` takes any non-empty value, JSON-encoded for the model.
  And Tavily's `content` (a relevant extract) is now kept as a ≤ 500-char `snippet` per result,
  so summarising search results has facts in it, not just titles. Also: Ctrl-C / Ctrl-D at the
  REPL prompt left a pending readline question, so Node exited with code 13 and an "unsettled
  top-level await" warning; the REPL now exits cleanly on close.
- Cancel and resume (PHX-081, 1 Dec 2026, D-58). Decided (your call): a new status, CANCELLED
  (migration 004), not FAILED-with-a-reason, so cancelled and broken tasks stay distinct. Cancel:
  PENDING / RUNNING / WAITING_APPROVAL → CANCELLED. The running worker needs no new signal: renew
  and every guarded save require status RUNNING, so its next heartbeat fails, the abort signal
  fires, and it drops the task (rule 5). Resume: CANCELLED / FAILED → PENDING; a worker claims it
  with a new token and replays, so saved steps cost nothing. A FAILED task resumed under fixed
  code continues past its old failure (1525 could). Cost of a cancel: at most the one call in
  flight. The state-machine diagram (docs/Phoenix_Task_State_Machine.png) predates CANCELLED.
  Also: seed.test now uses a throwaway DB (it burned one main-DB task id per test run).
- Arrow-key picker (PHX-082, 1 Dec 2026, post-v1.0). Typing a task id was easy to get wrong: a
  bare `1525` at the prompt became a new task whose goal was "1525" (task 1530). Decided (your
  call): a picker like Claude Code's. In a terminal, `/list` shows a ↑/↓ menu of recent tasks,
  then a menu of only the actions that task's status allows; each choice runs the existing
  command (`/resume 1525`…), so there is one code path. Built on readline's own keypress events
  (its handler is set aside while a menu is open, so keys don't echo); no new dependency. Piped
  input and the startup list stay plain text.
- A Codex-style TUI (PHX-083, 1 Dec 2026, D-59). The line-by-line chat looked like a log, and its
  menus left stale copies behind whenever a row wrapped. Decided (your calls): a Codex-style
  transcript, built on Ink (React for terminals, what Claude Code uses): the project's first UI
  dependency (ink 8, react 19, ink-text-input; ink-testing-library for tests), pinned exactly.
  Finished output (goal, each saved step as a readable line, the report) goes through Ink's
  <Static>: printed once into scrollback, never redrawn. Only the live area redraws: spinner,
  approval (y/n), the ctrl-t task switcher (an overlay, only when asked), the input box, a status
  line. src/client.ts holds the API calls both front-ends share. The PHX-082 hand-rolled picker
  is gone (the TUI replaced it); menuKey and actionsFor live on in the overlay. Piped input keeps
  the plain chat. Known quirk: ink-text-input drops characters written faster than one render
  (not reachable by typing; a paste is one chunk).
- A rejected plan (PHX-084, 1 Dec 2026, D-60). Your task 1532 failed validation, and resuming it
  could never help: resume replays the saved plan. Decided (your call): both.
  (A) Self-correction inside make_plan: each reply is validated before the step returns; an invalid
  plan goes back to the model with the validator's reason, up to 2 times; only a valid plan is
  saved, so replay stays exact (the corrections are one step). (B) "Run it again":
  POST /tasks/:id/replan copies goal, input and limits into a NEW task (any finished status, so it
  also re-runs a DONE task for fresh data); the old task is untouched, so history isn't rewritten.
  Also found while testing: ctrl-t's stray "t" was restored on a setTimeout, a race. Under load an
  Enter could submit "t" as a goal (the flaky test showed a task "t"). Now undone in the same
  keypress; a test checks no frame ever shows it.
- Approval mode (PHX-085, 2 Dec 2026, D-61). Decided (your calls): per-task mode, `auto` (as
  before; the API's default, so chaos, metrics and the README's curl stay unchanged) or `approve`
  (the app's default; shift-tab switches). In approve mode: (1) the plan is reviewed: approve,
  reject (fails the task), or CHANGES with a comment, which re-plans in the same task (the old plan
  + feedback go back to the planner; the revised plan is a new saved step, reviewed again);
  (2) steps that act (web_search, fetch_page, calculate, mcp_tool, send_email) ask first; "no"
  SKIPS the step: its value becomes "not available (skipped by …)", the same path as a failed
  fetch, and the task goes on. Migration 005: tasks.mode, tasks.waiting_for (what a parked task
  asks, so the app can show it and decide() knows a rejected *step* means skip, not fail),
  decisions.decision + CHANGES. Every review and gate is a request_approval step, so replay takes
  the same turns. Auto mode is byte-for-byte the old path, so in-flight tasks need no new workflow
  version. Also: README screenshots generated from the real app (`npm run screenshots`) with task
  1533's saved steps as the fixture, rendered to SVG; checked in headless Chrome (ImageMagick and
  cairosvg mis-render tspans and font lists, which is a renderer problem, not the SVG).
