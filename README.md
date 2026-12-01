# Phoenix

**A durable runtime for long-running AI agent tasks.** Kill it at any moment and every task
still finishes: no duplicate emails, no LLM work paid twice, the same result.

[![CI](https://github.com/subhajitchatterjee07/phoenix/actions/workflows/ci.yml/badge.svg)](https://github.com/subhajitchatterjee07/phoenix/actions/workflows/ci.yml)
![release](https://img.shields.io/github/v/tag/subhajitchatterjee07/phoenix?label=release)
![TypeScript](https://img.shields.io/badge/TypeScript-Node%2022-3178c6)
![Postgres](https://img.shields.io/badge/Postgres-16-336791)

An AI agent task can run for hours (dozens of LLM calls), wait days for a human approval, and
send real emails. Somewhere in that time a process will be OOM-killed, a machine will freeze,
the LLM provider will rate-limit you, or you will deploy new code. Phoenix is built so that
none of that matters.

## The promise, and the test that proves each part

Every guarantee has a chaos test that breaks the system on purpose and runs in CI.

| When this happens | Phoenix does | Proven by |
|---|---|---|
| A worker is `kill -9`'d mid-task (20 times in one task) | Replays the task from its saved steps; **no finished LLM call is paid again** | Chaos 2: 201 steps, 15 extra calls for 20 kills (only the call in flight at each kill) |
| The LLM provider rate-limits 30% of calls | All workers back off **together**; a 429 doesn't use up a retry | Chaos 3: 20 / 20 tasks DONE, 1 attempt per step |
| A crash between "decided to send" and "sent" | Exactly **one** email per decision | Chaos 4: crashes at every outbox failpoint, each email delivered once |
| A worker dies or freezes for 60 s | Another worker takes over within **38 s**; the frozen one's late writes are **rejected** | Chaos 5: takeover measured at 27 s and 29 s, 0 stale writes |
| Everything restarts while a task waits days for approval | The task stays parked, then resumes when approved, re-paying nothing | Chaos 6: `docker compose down` + `up`, approve, DONE |
| New code ships while tasks are in flight | Each task replays the workflow **version** it started on | Chaos L5: a v1 task survives a v2 deploy |
| The tools server is `kill -9`'d mid-calculation | The call is retried and succeeds; after a worker crash, replay makes **0** tool calls | Chaos 7b: step retried (4 attempts), 0 MCP calls on replay |
| 50 tasks, 3 workers racing for them | Each task runs exactly once | Chaos 1: 200 LLM calls for 200 steps, **0 wasted** |

## The cost of a crash

The same agent, crashed at the same points, with Phoenix and with a naive retry (no step log, no
outbox). Phoenix pays for the one call that was in flight; the naive retry pays for everything again,
**including emails to customers who already got one**.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/metrics/recovery-dark.svg">
  <img alt="With Phoenix a crash costs 1 extra LLM call and 0 duplicate emails; with naive retry up to 34 extra calls and 16 duplicate emails." src="docs/metrics/recovery-light.svg">
</picture>

Measured by `npm run metrics` on the full stack (median of 3 runs per point); the numbers, the
method and the noise band are in [`docs/metrics/recovery.md`](docs/metrics/recovery.md).

## Tested on a real model

The chaos tests run on a fake LLM, where they're free and repeatable. To show it works with a
model nobody controls, two runs on **DeepSeek (via OpenRouter)**, recorded unedited:

- **The model wrote the plan itself**, valid on the first try: three `calculate` calls on the
  Python tools server to compare prices on the same basis, a report, an approval, then one email
  (outbox: SENT, 1 attempt). 8 steps, 5,688 tokens.
- **`kill -9` mid-task:** another worker took over and finished; each of the 5 steps ran exactly once.
- **Both runs together cost $0.0019.**

The plans, every saved step, and what the real model did differently from the fake:
[`docs/proof/real-model-run.md`](docs/proof/real-model-run.md).

## How it works

```mermaid
flowchart LR
  U([User / client]) -->|POST /tasks, approve| API
  subgraph Phoenix
    API[API<br/>Fastify]
    W1[Worker]
    W2[Worker]
    W3[Worker]
    D[Dispatcher]
  end
  PG[(Postgres<br/>tasks · events · outbox<br/>decisions · provider_cooldown)]
  API --> PG
  W1 & W2 & W3 <-->|claim · lease · save steps| PG
  D <-->|outbox rows| PG
  W1 & W2 & W3 -->|inside a step| LLM[[LLM provider<br/>OpenRouter]]
  D -->|Idempotency-Key| EMAIL[[Email provider]]
```

The components never call each other; they coordinate only through Postgres. Five ideas carry
the whole design:

1. **Durable steps and replay.** Anything unpredictable (an LLM call, the time, a random number)
   runs inside `step()`. Its result is saved in `events` before the workflow moves on. After a
   crash, the next worker re-runs the workflow from the top: finished steps return their saved
   result instantly, and only the first unfinished step really runs. A fingerprint of each
   step's arguments catches code that changed under a running task (`NonDeterminism`).
2. **Leases and fencing tokens.** A worker claims a task atomically (`FOR UPDATE SKIP LOCKED`),
   holds a 30 s lease renewed by a heartbeat, and gets a fencing token that goes up on every
   claim. Every write it makes checks "my token AND my lease is live" in the same statement, so
   a worker that froze and woke up can't overwrite the new owner's work.
3. **Transactional outbox.** A step that sends an email writes its result and an outbox row in
   one transaction. A separate dispatcher sends it with an idempotency key, so a crash at any
   point yields exactly one delivery.
4. **A shared provider cool-down.** The LLM provider's rate limit is per API key, not per
   worker, so a 429 anywhere makes every worker wait. Outages under 15 minutes only delay tasks.
5. **Human approval as a step.** A task can park for days with no owner and no lease, survive any
   number of restarts, and resume exactly where it stopped when someone approves it.

## Quick start

Needs Docker and Node 22.

```bash
cp .env.example .env
npm ci
docker compose up -d --build --wait     # Postgres, API, 3 workers, dispatcher, fake LLM, fake email
```

Phoenix plans each task with an LLM: from the goal and the input it writes a small plan
(loops, references), saves it as step 1, validates it, then runs it. With the fake LLM, you choose
the plan it returns. Here: summarise each source, write a report, wait for approval, email the boss.

```bash
curl -s localhost:9001/plan -H 'content-type: application/json' -d '[
  {"forEach": "$input.sources", "as": "source", "do": [
    {"id": "summary", "type": "llm_summarize", "args": {"text": "{{source}}", "focus": "lunch prices"}}]},
  {"id": "report",   "type": "write_report",     "args": {"from": "$summary[*]"}},
  {"id": "approval", "type": "request_approval", "args": {"report": "$report"}},
  {"id": "mail",     "type": "send_email",       "args": {"to": "$input.boss", "brief": "$report", "guarantee": "AT_LEAST_ONCE"}}]'

curl -s localhost:8000/tasks -H 'content-type: application/json' -d '{
  "goal": "Compare the lunch prices of these schools",
  "input": { "sources": ["text A", "text B", "text C"], "boss": "boss@example.com" } }'
# → {"taskId": 1}

curl -s localhost:8000/tasks/1                  # status: WAITING_APPROVAL
curl -s localhost:8000/tasks/1/steps            # make_plan, 3 summaries, the report: results and attempts
curl -s localhost:8000/tasks/1/steps/6/approve -H 'content-type: application/json' -d '{"decidedBy": "you"}'
curl -s localhost:8000/tasks/1/outbox           # the email: PENDING → SENT
```

### Or just talk to it in the terminal

`npm run phoenix` opens a Codex-style terminal app: type a goal, and the plan and each step appear
once as they're saved (a spinner shows the step in flight), then the report. Here is a real run
(DeepSeek, live web search) of *"Tell me about the top 10 companies in India … good to invest for 1 year"*:

<img src="docs/screenshots/tui-run.svg" alt="The Phoenix terminal app after a finished task: the plan, three web searches, a Wikipedia page read, three summaries, then the full report with a top-10 table, and 'done · 9 steps · 14,790 tokens'." width="760">

**Approval mode** (the app's default; **shift-tab** switches to auto) shows you the plan first:
approve it, reject it, or press **c** and say what to change, and the planner revises it. Then every
step that acts (a web search, a page read, a tool, an email) waits for your `y`; `n` skips it and
the task carries on without it. Every decision is a saved step, so a crash replays the same path.

<img src="docs/screenshots/tui-plan-review.svg" alt="Approval mode: the same goal's eight-step plan listed for review, with 'Run this plan? y approve · n reject · c suggest changes · esc decide later'." width="760">

**ctrl-t** lists your tasks: pick one with ↑/↓ and Enter, then show, watch, resume, run again,
cancel, approve or reject it, whichever its status allows. **esc** only stops watching: the task
keeps running on the workers, even if you quit. `/attach <files>` sends files as the next goal's
sources. (Scripts and piped input get a plain line-by-line chat instead.) The screenshots are
generated from the app itself by `npm run screenshots`.

**Live web search.** `web_search` uses a fake search engine by default. Add `WEB_SEARCH=tavily` to `.env`
for real results from [Tavily](https://tavily.com) (keyless and rate-limited; add `TAVILY_API_KEY` for
more), and `fetch_page` reads any public page (private and internal addresses are refused).

By default everything runs against a **fake LLM** and a **fake email server** (free,
deterministic, with fault injection). To use a real model, set `LLM_BASE_URL`, `LLM_API_KEY`
and `LLM_MODEL` (any OpenRouter / OpenAI-compatible endpoint).

### Break it yourself

```bash
npm test                 # 325 unit tests (and 14 pytest tests in tools-server/)
npm run chaos:p2         # kill -9 a worker 20 times during one task
npm run chaos:p5         # kill one worker, freeze another for 60 s
npm run chaos:p6         # restart everything while a task waits for approval
npm run chaos:p7b        # kill the tools server mid-call, then the worker
```

## API

| Method | Path | Does |
|---|---|---|
| POST | `/tasks` | Create a task; `input` is validated against the workflow's schema → `201 { taskId }` |
| GET | `/tasks?limit=10` | Recent tasks, newest first |
| GET | `/tasks/:id` | Status, failure reason, tokens used |
| GET | `/tasks/:id/steps` | Every saved step: type, status, result or error, attempts, tokens |
| GET | `/tasks/:id/outbox` | Delivery status of the task's emails |
| POST | `/tasks/:id/steps/:step/approve` · `/reject` | Decide a waiting approval (decision + status in one transaction; a double click gets `409`) |
| POST | `/tasks/:id/cancel` · `/resume` | Stop a task (its worker lets go within a heartbeat); run a cancelled or failed one again, replaying its saved steps for free |
| GET | `/alerts` | Tasks with no progress for 20 min, emails pending for 10 min |

## Engineering practice

Phoenix is built the way a team ships production software:

- **Design first.** A high-level design (failure model, guarantees, key decisions) and a
  low-level design (schema, state machines, every query) before code. Each gap the
  implementation exposed was decided explicitly and recorded:
  [`docs/phoenix_design_notes.md`](docs/phoenix_design_notes.md) holds the full decision log.
- **Reviewed pull requests.** About 110 PRs, one ticket each (until #88, capped at 100 changed
  lines by CI), each explaining *why*, the crash scenario it handles, and what went wrong
  on the way.
- **Tests that can fail.** Every new test is checked by breaking the code it protects on purpose
  (removing a lock, an index condition, a retry rule) and watching it go red.
- **A chaos gate per phase.** Each phase ships only when its chaos test passes. Chaos 0, 1, 3, 4, 5,
  6, 7 and 7b run in CI on every PR; Chaos 2 (5 minutes, 20 kills) runs before every release. Flaky
  tests are root-caused, not re-run until green.
- **Releases.** `dev` is the integration branch; `main` only receives release PRs after the full
  suite passes. Six releases: `v0.1.0` → `v1.1.0`.

## Tech stack

TypeScript on Node 22 · Postgres 16 (the only queue, no broker) · Fastify · zod · pino (JSON
logs) · vitest · Docker Compose · GitHub Actions · OpenAI-compatible LLM client (OpenRouter).

```
src/        tui.tsx (the terminal app) · cli.ts · client.ts · api.ts · worker.ts · dispatcher.ts · step.ts (replay engine) · heartbeat.ts
            queries.ts (every SQL statement) · planner.ts · plan.ts (validation) · interpreter.ts
            resolve.ts · steps.ts (step runners) · registry.ts · workflows.ts (v1) · workflow-v2.ts
tools-server/  server.py (Python MCP server: calculate) · test_server.py
testing/    fake-llm.ts · fake-email.ts · fake-web.ts · chaos/ (one script per guarantee)
docs/       HLD.md · LLD.md · PLAN_FORMAT.md · phoenix_design_notes.md
migrations/ 001_init.sql · 002_provider_cooldown.sql · 003_workflow_version.sql
```

## Status and roadmap

| Release | What it added |
|---|---|
| v0.1.0 | Foundation: schema, migrations, fake LLM, a naive end-to-end baseline |
| v0.2.0 | Durable replay, retries with backoff, the transactional outbox |
| v0.3.0 | Leases, fencing tokens, atomic claim, a shared provider rate limit |
| v0.4.0 | The REST API and human approvals |
| v1.0.0 | Versioned workflows, JSON logs and alerts; the **LLM planner** (workflow v2: plan → validate → run, with loops and references); web steps (`web_search`, `fetch_page` with an SSRF allowlist); a Python MCP tools server (`calculate`, allowlisted `mcp_tool`); recovery metrics; tested on a real model |
| v1.1.0 | A Codex-style **terminal app** (`npm run phoenix`, on Ink); **live web**: Tavily search and SSRF-safe fetching of any public page; **cancel and resume**; **run again** and a planner that corrects its own invalid plans; **approval mode** (review and revise the plan, OK or skip each step that acts) |

Known limitations, tracked openly: no authentication on approve / reject yet; a task that hits
the same bug on every attempt retries forever (a dead-letter state is planned); step results
are limited to 64 KB.

## Read more

- [`docs/HLD.md`](docs/HLD.md): requirements, failure model, architecture, key decisions
- [`docs/LLD.md`](docs/LLD.md): schema, state machines, the `step()` contract, every query
- [`docs/PLAN_FORMAT.md`](docs/PLAN_FORMAT.md): how the planner's plans use loops and references
- [`CONTRIBUTING.md`](CONTRIBUTING.md): branches, PR rules, releases
