import { createHash } from "node:crypto";
import type pg from "pg";
import { config } from "./config.js";
import { pool, withTransaction } from "./db.js";
import { failpoint } from "./failpoint.js";

// Every SQL statement of LLD §5, one function each. Added ticket by ticket.

export type SavedEvent = {
  stepType: string;
  inputHash: string;
  status: "OK" | "ERROR";
  result: unknown; // null when status is ERROR
  error: string | null;
  attempts: number;
  tokens: number;
};

/** A finished step's saved row (LLD §4.2 step 1), or null if the step never finished. */
export async function loadEvent(taskId: number, stepId: number, db: pg.Pool = pool): Promise<SavedEvent | null> {
  const { rows } = await db.query<SavedEvent>(
    `SELECT step_type AS "stepType", input_hash AS "inputHash", status, result_inline AS result,
            error, attempts, tokens
     FROM events WHERE task_id = $1 AND step_id = $2`,
    [taskId, stepId],
  );
  return rows[0] ?? null;
}

/** A side effect for the dispatcher to perform (LLD §2 outbox). Saved only with an OK event. */
export type OutboxRow = { kind: "email"; guarantee: "AT_LEAST_ONCE" | "AT_MOST_ONCE"; recipient: string; payload: unknown };
export type NewEvent = SavedEvent & { taskId: number; stepId: number; fencingToken: number; outbox?: OutboxRow | undefined };

/** Same on every retry of one step, different across steps (HLD D4): the provider dedupes on it. */
export const idemKey = (taskId: number, stepId: number) => createHash("sha256").update(`${taskId}:${stepId}`).digest("hex");

/**
 * Saves a finished step, adds its tokens to the task and, for a side-effect step, writes its
 * outbox row, all in ONE transaction (LLD §5.4, §5.5): a crash leaves all of them or none.
 * Returns false, having written nothing, if the task is no longer mine (step() → Fenced).
 */
export async function saveEvent(e: NewEvent, db: pg.Pool = pool): Promise<boolean> {
  // JSON.stringify, not the raw value: pg would send a JS array as a Postgres array, not JSON.
  const json = e.result === undefined ? null : JSON.stringify(e.result);
  const bytes = json === null ? 0 : Buffer.byteLength(json);
  if (bytes > config.INLINE_RESULT_MAX_BYTES) {
    // result_pointer + blob storage are not built yet: parked ticket PHX-064 on the board.
    throw new Error(
      `task ${e.taskId} step ${e.stepId}: result is ${bytes} bytes, over INLINE_RESULT_MAX_BYTES ` +
        `(${config.INLINE_RESULT_MAX_BYTES}); blob storage for large results is not built yet (PHX-064)`,
    );
  }
  const fenced = new Error("fenced"); // thrown to ROLLBACK, caught below
  const saved = await withTransaction(async (client) => {
    // THE GUARD (LLD §5.4, D-32): add my tokens only if the task is still mine (my token, a live
    // lease, RUNNING). It also row-locks the task until COMMIT, so no claim can bump the token
    // between this check and the inserts below. 0 rows: write nothing.
    const guard = await client.query(
      `UPDATE tasks SET tokens_used = tokens_used + $2, updated_at = now()
       WHERE task_id = $1 AND fencing_token = $3 AND lease_expires_at > now() AND status = 'RUNNING'`,
      [e.taskId, e.tokens, e.fencingToken],
    );
    if (guard.rowCount === 0) throw fenced;
    await client.query(
      `INSERT INTO events (task_id, step_id, step_type, input_hash, status, result_inline,
                           error, attempts, tokens, fencing_token)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [e.taskId, e.stepId, e.stepType, e.inputHash, e.status, json, e.error, e.attempts, e.tokens, e.fencingToken],
    );
    if (!e.outbox) return;
    failpoint("between_event_and_outbox"); // Chaos 4: the events row must roll back too
    const { kind, guarantee, recipient, payload } = e.outbox;
    await client.query(
      `INSERT INTO outbox (idem_key, task_id, step_id, kind, guarantee, recipient, payload)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [idemKey(e.taskId, e.stepId), e.taskId, e.stepId, kind, guarantee, recipient, JSON.stringify(payload)],
    );
  }, db).then(() => true, (err: unknown) => {
    if (err === fenced) return false;
    throw err;
  });
  if (!saved) return false;
  if (e.outbox) failpoint("after_outbox_commit"); // Chaos 4: saved and queued, step() never returned
  return true;
}

export type ClaimedTask = {
  taskId: number; token: number; goal: string; input: unknown; maxSteps: number; tokenBudget: number | null; tokensUsed: number;
  workflowVersion: number; mode: "auto" | "approve";
};

/**
 * LLD §5.2: atomically take the oldest claimable task: PENDING, or RUNNING with an expired
 * lease (a takeover). One statement, so two workers can never both win: SKIP LOCKED makes a
 * concurrent claimer pass over the row being claimed and take the next one. Each claim bumps
 * the fencing token, so the previous owner's writes can be rejected (PHX-038).
 */
/** `versions`: the workflow versions this worker has code for (LLD §12; tests default to [1]). */
export async function claim(me: string, db: Pick<pg.Pool, "query"> = pool, versions: readonly number[] = [1]): Promise<ClaimedTask | null> {
  const { rows } = await db.query<ClaimedTask>(
    `UPDATE tasks
     SET owner = $1, status = 'RUNNING', fencing_token = fencing_token + 1,
         lease_expires_at = now() + $2 * interval '1 second', updated_at = now()
     WHERE task_id = (
       SELECT task_id FROM tasks
       WHERE status IN ('PENDING', 'RUNNING') -- an allowlist (design rule 8)
         AND (lease_expires_at IS NULL OR lease_expires_at < now()) -- NULL < now() is not true
         AND workflow_version = ANY($3) -- a rolling deploy never hands a task to a pod without its code
       ORDER BY created_at
       LIMIT 1
       FOR UPDATE SKIP LOCKED
     )
     RETURNING task_id AS "taskId", fencing_token AS token, goal, input, max_steps AS "maxSteps",
               token_budget AS "tokenBudget", tokens_used AS "tokensUsed", workflow_version AS "workflowVersion", mode`,
    [me, config.LEASE_SECONDS, versions],
  );
  return rows[0] ?? null;
}

/**
 * PHX-081: a person stops a task. A RUNNING worker isn't told: its next renew or save is refused
 * (they require status RUNNING), so it aborts and drops the task (rule 5). null = nothing to cancel.
 */
export async function cancelTask(taskId: number, by: string, db: Pick<pg.Pool, "query"> = pool): Promise<string | null> {
  const { rows } = await db.query<{ status: string }>(
    `UPDATE tasks SET status = 'CANCELLED', owner = NULL, lease_expires_at = NULL, failure_reason = $2, updated_at = now()
     WHERE task_id = $1 AND status IN ('PENDING', 'RUNNING', 'WAITING_APPROVAL') RETURNING status`,
    [taskId, `cancelled by ${by}`],
  );
  return rows[0]?.status ?? null;
}

/**
 * PHX-081: run a CANCELLED or FAILED task again. Back to PENDING; a worker claims it (new fencing
 * token) and replays: saved steps return their results for free, and it carries on from the first
 * unfinished one. null = not resumable.
 */
export async function resumeTask(taskId: number, db: Pick<pg.Pool, "query"> = pool): Promise<string | null> {
  const { rows } = await db.query<{ status: string }>(
    `UPDATE tasks SET status = 'PENDING', owner = NULL, lease_expires_at = NULL, failure_reason = NULL, updated_at = now()
     WHERE task_id = $1 AND status IN ('CANCELLED', 'FAILED') RETURNING status`,
    [taskId],
  );
  return rows[0]?.status ?? null;
}

/** LLD §5.3: extend my lease. false = 0 rows: my token is stale (someone claimed it) or it isn't RUNNING. */
export async function renew(taskId: number, token: number, db: Pick<pg.Pool, "query"> = pool): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE tasks SET lease_expires_at = now() + $3 * interval '1 second'
     WHERE task_id = $1 AND fencing_token = $2 AND status = 'RUNNING'`,
    [taskId, token, config.LEASE_SECONDS],
  );
  return rowCount === 1;
}

/** H5 (LLD §4.3): how long until `provider` may be called again, by the database's clock. 0 = now. */
export async function cooldownRemainingMs(provider: string, db: Pick<pg.Pool, "query"> = pool): Promise<number> {
  const { rows } = await db.query<{ ms: number }>(
    "SELECT GREATEST(0, extract(epoch FROM until - now()) * 1000)::float8 AS ms FROM provider_cooldown WHERE provider = $1",
    [provider],
  );
  return rows[0]?.ms ?? 0;
}

/** H5: nobody calls `provider` for the next `ms`. Pushes the cool-down forward, never back. */
export async function extendCooldown(provider: string, ms: number, db: Pick<pg.Pool, "query"> = pool): Promise<void> {
  await db.query(
    `INSERT INTO provider_cooldown (provider, until) VALUES ($1, now() + $2 * interval '1 millisecond')
     ON CONFLICT (provider) DO UPDATE SET until = GREATEST(provider_cooldown.until, EXCLUDED.until)`,
    [provider, ms],
  );
}

export type NewTask = {
  goal: string; input: unknown; maxSteps?: number | undefined; tokenBudget?: number | undefined; workflowVersion: number; mode?: "auto" | "approve" | undefined;
};
export type TaskView = { taskId: number; goal: string; status: string; failureReason: string | null; tokensUsed: number; mode: string; waitingFor: unknown };
const TASK_VIEW = `task_id AS "taskId", goal, status, failure_reason AS "failureReason", tokens_used AS "tokensUsed", mode, waiting_for AS "waitingFor"`;

/** LLD §8 POST /tasks: a new PENDING task; any worker's next poll claims it. */
export async function createTask(t: NewTask, db: Pick<pg.Pool, "query"> = pool): Promise<number> {
  const { rows } = await db.query<{ taskId: number }>(
    `INSERT INTO tasks (goal, input, max_steps, token_budget, workflow_version, mode) VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING task_id AS "taskId"`,
    [t.goal, JSON.stringify(t.input), t.maxSteps ?? config.DEFAULT_MAX_STEPS, t.tokenBudget ?? null, t.workflowVersion, t.mode ?? "auto"],
  );
  return rows[0]!.taskId;
}

/**
 * PHX-084: run a finished task again as a NEW task (same goal, input and limits), planned afresh.
 * The old task stays as it was: history is never rewritten. null = not finished.
 */
export async function replanTask(taskId: number, workflowVersion: number, db: Pick<pg.Pool, "query"> = pool): Promise<number | null> {
  const { rows } = await db.query<{ taskId: number }>(
    `INSERT INTO tasks (goal, input, max_steps, token_budget, workflow_version, mode)
     SELECT goal, input, max_steps, token_budget, $2, mode FROM tasks
     WHERE task_id = $1 AND status IN ('DONE', 'FAILED', 'CANCELLED')
     RETURNING task_id AS "taskId"`,
    [taskId, workflowVersion],
  );
  return rows[0]?.taskId ?? null;
}

/** LLD §8 GET /tasks/:id, or null if there is no such task. */
export async function getTask(taskId: number, db: Pick<pg.Pool, "query"> = pool): Promise<TaskView | null> {
  const { rows } = await db.query<TaskView>(
    `SELECT ${TASK_VIEW}
     FROM tasks WHERE task_id = $1`,
    [taskId],
  );
  return rows[0] ?? null;
}

/** PHX-078 GET /tasks: the most recent tasks, newest first (the terminal's /list). */
export async function listTasks(limit: number, db: Pick<pg.Pool, "query"> = pool): Promise<TaskView[]> {
  const { rows } = await db.query<TaskView>(
    `SELECT ${TASK_VIEW}
     FROM tasks ORDER BY task_id DESC LIMIT $1`,
    [limit],
  );
  return rows;
}

/** LLD §8 GET /tasks/:id/steps: every finished step, in order, with its saved outcome. */
export async function listSteps(taskId: number, db: Pick<pg.Pool, "query"> = pool) {
  const { rows } = await db.query(
    `SELECT step_id AS "stepId", step_type AS "stepType", status, result_inline AS result, error, attempts, tokens,
            created_at AS "createdAt"
     FROM events WHERE task_id = $1 ORDER BY step_id`,
    [taskId],
  );
  return rows;
}

/** LLD §8 GET /tasks/:id/outbox: delivery status of the task's side effects (no payloads). */
export async function listOutbox(taskId: number, db: Pick<pg.Pool, "query"> = pool) {
  const { rows } = await db.query(
    `SELECT step_id AS "stepId", kind, guarantee, recipient, status, attempts, last_error AS "lastError",
            next_attempt_at AS "nextAttemptAt", sent_at AS "sentAt"
     FROM outbox WHERE task_id = $1 ORDER BY step_id`,
    [taskId],
  );
  return rows;
}

export type Decision = { decision: "APPROVED" | "REJECTED" | "CHANGES"; decidedBy: string; comment: string | null };

/** LLD §4.6: a person's decision on approval step `stepId`, or null if nobody has decided yet. */
export async function loadDecision(taskId: number, stepId: number, db: Pick<pg.Pool, "query"> = pool): Promise<Decision | null> {
  const { rows } = await db.query<Decision>(
    `SELECT decision, decided_by AS "decidedBy", comment FROM decisions WHERE task_id = $1 AND step_id = $2`,
    [taskId, stepId],
  );
  return rows[0] ?? null;
}

/** LLD §4.6: park my task until someone decides, with no owner and no lease. false = not mine any more. */
export async function parkForApproval(taskId: number, token: number, db: Pick<pg.Pool, "query"> = pool, waitingFor: unknown = { kind: "report" }): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE tasks SET status = 'WAITING_APPROVAL', owner = NULL, lease_expires_at = NULL, waiting_for = $3, updated_at = now()
     WHERE task_id = $1 AND fencing_token = $2 AND lease_expires_at > now() AND status = 'RUNNING'`,
    [taskId, token, JSON.stringify(waitingFor)],
  );
  return rowCount === 1;
}

/**
 * LLD §5.7 approve / reject, in ONE transaction: the task leaves WAITING_APPROVAL (APPROVED →
 * PENDING, a worker resumes it; REJECTED → FAILED) and the decision is recorded. Only for the
 * step it is waiting at: the first step with no event (D-41). null = not waiting there (409).
 */
export async function decide(taskId: number, stepId: number, d: Decision, db: pg.Pool = pool): Promise<string | null> {
  return withTransaction(async (client) => {
    // The UPDATE row-locks the task: a second click waits, then finds it no longer WAITING.
    // Only rejecting a plan or a report fails the task; a rejected step is skipped (PHX-085), and
    // CHANGES (only for a plan) sends it back to be re-planned.
    const { rows } = await client.query<{ status: string }>(
      `UPDATE tasks SET status = CASE WHEN $3::text = 'REJECTED' AND coalesce(waiting_for->>'kind', 'report') <> 'step' THEN 'FAILED' ELSE 'PENDING' END,
              failure_reason = CASE WHEN $3::text = 'REJECTED' AND coalesce(waiting_for->>'kind', 'report') <> 'step'
                                    THEN 'rejected by ' || $4 || coalesce(': ' || $5, '') END,
              waiting_for = NULL, updated_at = now()
       WHERE task_id = $1 AND status = 'WAITING_APPROVAL'
         AND $2 = (SELECT coalesce(max(step_id), 0) + 1 FROM events WHERE task_id = $1)
         AND ($3::text <> 'CHANGES' OR waiting_for->>'kind' = 'plan')
       RETURNING status`,
      [taskId, stepId, d.decision, d.decidedBy, d.comment],
    );
    if (!rows[0]) return null;
    await client.query("INSERT INTO decisions (task_id, step_id, decision, decided_by, comment) VALUES ($1, $2, $3, $4, $5)", [
      taskId, stepId, d.decision, d.decidedBy, d.comment,
    ]);
    return rows[0].status;
  }, db);
}

/**
 * L5 (LLD §12): RUNNING tasks with no progress for `minutes`. Progress = tasks.updated_at: every
 * guarded save sets it (saveEvent), and so does the claim; a renew deliberately does not.
 */
export async function stuckTasks(minutes: number, db: Pick<pg.Pool, "query"> = pool) {
  const { rows } = await db.query(
    `SELECT task_id AS "taskId", owner, fencing_token AS "fencingToken",
            floor(extract(epoch FROM now() - updated_at) / 60)::int AS "minutesSinceProgress"
     FROM tasks WHERE status = 'RUNNING' AND updated_at < now() - $1 * interval '1 minute' ORDER BY task_id`,
    [minutes],
  );
  return rows;
}

/** L5 (LLD §12): side effects still PENDING `minutes` after they were queued. */
export async function stuckDeliveries(minutes: number, db: Pick<pg.Pool, "query"> = pool) {
  const { rows } = await db.query(
    `SELECT task_id AS "taskId", step_id AS "stepId", kind, recipient, attempts, last_error AS "lastError",
            floor(extract(epoch FROM now() - created_at) / 60)::int AS "minutesPending"
     FROM outbox WHERE status = 'PENDING' AND created_at < now() - $1 * interval '1 minute' ORDER BY task_id, step_id`,
    [minutes],
  );
  return rows;
}
