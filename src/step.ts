import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import { config } from "./config.js";
import { log } from "./log.js";
import { cooldownRemainingMs, extendCooldown, loadDecision, loadEvent, parkForApproval, saveEvent, type Decision, type OutboxRow } from "./queries.js";

/**
 * JSON text that is identical for equal values: object keys sorted at every level,
 * array order kept. Throws instead of silently dropping or changing what JSON.stringify
 * would lose (undefined, NaN, Infinity, functions, BigInt, Dates, class instances),
 * because a lossy fingerprint could make two different calls look the same on replay.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`canonicalJson: ${value} has no JSON form`);
    return JSON.stringify(value);
  }
  // Array.from turns holes in sparse arrays into undefined, which then throws below.
  if (Array.isArray(value)) return `[${Array.from(value, canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError(`canonicalJson: ${proto?.constructor?.name ?? "object"} is not a plain object`);
    }
    const record = value as Record<string, unknown>;
    const fields = Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${fields.join(",")}}`;
  }
  throw new TypeError(`canonicalJson: ${typeof value} has no JSON form`); // undefined, function, bigint, symbol
}

/** Fingerprint of a step call (LLD §4.2); replay compares it with events.input_hash. */
export function inputHash(type: string, args: unknown): string {
  return createHash("sha256").update(canonicalJson({ type, args })).digest("hex");
}

// ---- Types and errors (LLD §4.1) ----

export interface StepContext {
  taskId: number;
  token: number; // fencing token from my claim
  nextStepId: number; // starts at 1; +1 on every step() call, in call order
  signal: AbortSignal; // aborted by the heartbeat if a renew returns 0 rows
  maxSteps: number;
  tokenBudget?: number | null; // from the claim; null or absent = unlimited (HLD P7)
  tokensUsed?: number; // from the claim, then + each newly saved step's tokens
  db?: pg.Pool; // tests only: a throwaway database; defaults to the process pool
}

/** Recorded errors are values, not exceptions: replay must return the same outcome. */
export type StepResult<T> = { ok: true; value: T } | { ok: false; error: string };

export class Suspend extends Error { override name = "Suspend"; } // task paused (approval): stop executing
export class Fenced extends Error { override name = "Fenced"; } // my write was rejected: drop the task
export class NonDeterminism extends Error { override name = "NonDeterminism"; } // saved step replayed with other args
export class TaskFailed extends Error { override name = "TaskFailed"; } // the workflow's final verdict: the worker FAILs the task
export class LimitExceeded extends TaskFailed { override name = "LimitExceeded"; } // step limit / token budget (HLD P7)
export class PermanentError extends Error {
  override name = "PermanentError";
  attempts = 1; // set by runWithRetries, saved as events.attempts
}
export class TransientError extends Error {
  override name = "TransientError";
  constructor(message: string, public readonly retryAfterMs?: number, public readonly status?: number) {
    super(message);
  }
}

/** LLD §4.3 for any HTTP status: 429, 408 and 5xx are worth retrying; any other 4xx is not. */
export function classifyHttp(status: number, message: string, retryAfter?: string | null): TransientError | PermanentError {
  if (status === 429 || status === 408 || status >= 500) return new TransientError(message, retryAfterMs(retryAfter), status);
  return new PermanentError(message);
}

/** Retry-After is either seconds ("7") or an HTTP date; anything else means "no hint". */
function retryAfterMs(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now()); // timing only, never a result
}

// ---- Retries inside a step (LLD §4.3) ----
export type RetryPolicy = { maxAttempts: number; baseMs: number; capMs: number; overloadMaxWaitMs?: number };
/** H5: a provider whose limit is shared by every worker (LLD §4.3), and where its cool-down lives. */
export type Cooldown = { provider: string; db?: Pick<pg.Pool, "query"> | undefined };
const policyFromConfig = (): RetryPolicy =>
  ({ maxAttempts: config.STEP_MAX_ATTEMPTS, baseMs: config.BACKOFF_BASE_MS, capMs: config.BACKOFF_CAP_MS,
     overloadMaxWaitMs: config.OVERLOAD_MAX_WAIT_MS });

/**
 * Calls `attempt` until it succeeds. Only TransientError is retried (on the last attempt it becomes
 * PermanentError); anything else passes through. Returns the result and the attempt count.
 * A 429 doesn't use an attempt (H5: the provider did no work), but 429s for longer than
 * overloadMaxWaitMs since the first one end the step as PermanentError ("provider overloaded").
 */
export async function runWithRetries<T>(
  attempt: () => Promise<T>,
  signal: AbortSignal,
  policy: RetryPolicy = policyFromConfig(),
  cooldown?: Cooldown,
): Promise<{ result: T; attempts: number }> {
  let n = 1; // attempts that count: a 429 doesn't
  let failures = 0; // every failure, 429s too: the backoff keeps growing through a streak of 429s
  let firstRateLimitAt: number | undefined;
  for (;;) {
    // H5: wait out the provider's shared cool-down first. Waiting never counts as an attempt.
    if (cooldown) await sleep(await cooldownRemainingMs(cooldown.provider, cooldown.db), signal);
    try {
      return { result: await attempt(), attempts: n };
    } catch (err) {
      if (err instanceof PermanentError) err.attempts = n;
      if (!(err instanceof TransientError)) throw err;
      failures++;
      if (err.status === 429) {
        firstRateLimitAt ??= Date.now();
        const overloadMs = Date.now() - firstRateLimitAt;
        if (overloadMs >= (policy.overloadMaxWaitMs ?? Infinity)) {
          const min = (overloadMs / 60_000).toFixed(1);
          throw Object.assign(new PermanentError(`provider overloaded for ${min} min: ${err.message}`, { cause: err }), { attempts: n });
        }
      } else {
        if (n >= policy.maxAttempts) {
          throw Object.assign(new PermanentError(`gave up after ${n} attempts: ${err.message}`, { cause: err }), { attempts: n });
        }
        n++;
      }
      const waitMs = backoffMs(failures, err.retryAfterMs, policy);
      // The provider is overloaded (429 / 5xx): make EVERY worker wait, not just me. The next
      // pass waits it out at the top of the loop; GREATEST keeps it at least waitMs.
      const overloaded = err.status === 429 || (err.status ?? 0) >= 500;
      if (cooldown && overloaded) await extendCooldown(cooldown.provider, waitMs, cooldown.db);
      else await sleep(waitMs, signal);
    }
  }
}

/** How long to wait after failed attempt n (LLD §4.3); the dispatcher uses it too (LLD §7). */
export function backoffMs(n: number, retryAfterMs?: number, policy: RetryPolicy = policyFromConfig()): number {
  // Full jitter: Math.random() only shifts WHEN we retry, never a result or a branch.
  const backoff = Math.random() * Math.min(policy.capMs, policy.baseMs * 2 ** (n - 1));
  // A 429's Retry-After wins over backoff, capped so one wait never stalls things for long.
  return Math.min(retryAfterMs ?? backoff, policy.capMs);
}

/** A wait the heartbeat can cut short: aborting the signal ends it at once with Fenced. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Fenced("lease lost before a retry"));
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Fenced("lease lost while waiting to retry"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

// ---- step() (LLD §4.2) ----

/** What a step function returns: its value, and the LLM tokens it spent (omit for 0). */
export type StepOutput<T> = { value: T; tokens?: number };
/** What a step function is told: its id (e.g. for the X-Phoenix-Step header) and the abort signal. */
export type StepMeta = { stepId: number; signal: AbortSignal };
/** A side-effect step names the outbox row its value produces; saved in the events transaction (§5.5). */
export type StepOptions<T> = {
  outbox?: (value: T) => OutboxRow;
  provider?: string; // H5: share this provider's cool-down with every worker (e.g. "llm")
};

export async function step<A, T>(
  ctx: StepContext,
  type: string,
  args: A,
  fn: (args: A, meta: StepMeta) => Promise<StepOutput<T>>,
  options: StepOptions<T> = {},
): Promise<StepResult<T>> {
  const stepId = ctx.nextStepId++; // assigned in call order, so replay sees the same ids
  if (config.NAIVE_BASELINE === "1") return naiveStep(ctx, stepId, args, fn, options);
  const hash = inputHash(type, args);

  // 1. Replay: a finished step returns its saved outcome and runs nothing.
  const saved = await loadEvent(ctx.taskId, stepId, ctx.db);
  if (saved) {
    if (saved.inputHash !== hash) {
      throw new NonDeterminism(
        `task ${ctx.taskId} step ${stepId} (${type}) was saved with input_hash ${saved.inputHash.slice(0, 12)}… ` +
          `but is now called with ${hash.slice(0, 12)}…: the workflow code or its inputs changed`,
      );
    }
    return saved.status === "OK" ? { ok: true, value: saved.result as T } : { ok: false, error: saved.error ?? "" };
  }

  // 2. A fenced worker starts no new work, and no task runs past its limits (HLD P7). A step's
  //    cost is only known after it runs, so the budget can be overshot by one step at most.
  if (ctx.signal.aborted) throw new Fenced(`task ${ctx.taskId} step ${stepId}: lease lost, not running ${type}`);
  if (stepId > ctx.maxSteps) throw new LimitExceeded(`step limit ${ctx.maxSteps} reached (next: ${type})`);
  const used = ctx.tokensUsed ?? 0;
  if (ctx.tokenBudget != null && used >= ctx.tokenBudget) {
    throw new LimitExceeded(`token budget ${ctx.tokenBudget} used up (${used} tokens) before step ${stepId}`);
  }

  // 3. Run, retrying transient failures (LLD §4.3). A permanent failure is an OUTCOME: it is
  //    saved as an ERROR row below and replayed as-is. Anything else (Fenced, a bug) propagates
  //    and nothing is saved: the step never happened, as after a crash.
  let outcome: StepResult<T>;
  let attempts: number;
  let tokens = 0;
  try {
    const cooldown = options.provider ? { provider: options.provider, db: ctx.db } : undefined;
    const run = await runWithRetries(() => fn(args, { stepId, signal: ctx.signal }), ctx.signal, undefined, cooldown);
    // Return exactly what a replay will return (JSON), and reject values JSON would change.
    outcome = { ok: true, value: JSON.parse(canonicalJson(run.result.value)) as T };
    ({ attempts } = run);
    tokens = run.result.tokens ?? 0;
  } catch (err) {
    if (!(err instanceof PermanentError)) throw err;
    outcome = { ok: false, error: err.message };
    attempts = err.attempts;
  }

  // 4. Save, guarded (§5.4), with the outbox row if this step has a side effect and succeeded.
  //    The task is no longer mine (stale token, lease gone): nothing was written, so drop the
  //    task (design rule 5). A duplicate key is the same verdict: someone saved this step first.
  let written: boolean;
  try {
    written = await saveEvent(
      { taskId: ctx.taskId, stepId, stepType: type, inputHash: hash, status: outcome.ok ? "OK" : "ERROR", result: outcome.ok ? outcome.value : undefined, error: outcome.ok ? null : outcome.error, attempts, tokens, fencingToken: ctx.token,
        outbox: outcome.ok && options.outbox ? options.outbox(outcome.value) : undefined },
      ctx.db,
    );
  } catch (err) {
    if ((err as { code?: string }).code !== "23505") throw err;
    throw new Fenced(`task ${ctx.taskId} step ${stepId}: another worker already saved it`, { cause: err });
  }
  if (!written) throw new Fenced(`task ${ctx.taskId} step ${stepId}: not mine any more (token ${ctx.token}), nothing saved`);
  ctx.tokensUsed = used + tokens;
  log.info({ taskId: ctx.taskId, fencingToken: ctx.token, stepId, stepType: type, status: outcome.ok ? "OK" : "ERROR", attempts }, `step ${stepId} saved`);
  return outcome;
}

/**
 * PHX-060, the measurement baseline (NAIVE_BASELINE=1): what a system without Phoenix does. The
 * step runs (with the same retries) but is never looked up or saved, so after a crash the task
 * starts over and pays again; a side effect goes straight to the provider with a fresh key, so a
 * repeat is a duplicate. Same workflows, same fakes: the only difference is the durability.
 */
async function naiveStep<A, T>(
  ctx: StepContext,
  stepId: number,
  args: A,
  fn: (args: A, meta: StepMeta) => Promise<StepOutput<T>>,
  options: StepOptions<T>,
): Promise<StepResult<T>> {
  if (ctx.signal.aborted) throw new Fenced(`task ${ctx.taskId} step ${stepId}: lease lost`);
  try {
    const cooldown = options.provider ? { provider: options.provider, db: ctx.db } : undefined;
    const run = await runWithRetries(() => fn(args, { stepId, signal: ctx.signal }), ctx.signal, undefined, cooldown);
    const value = JSON.parse(canonicalJson(run.result.value)) as T;
    if (options.outbox) {
      const row = options.outbox(value);
      const { email } = await import("./tools/email.js"); // lazy: tools/email.ts imports this file
      await email.send(row.recipient, row.payload as object, { idempotencyKey: randomUUID() }); // no dedupe
    }
    return { ok: true, value };
  } catch (err) {
    if (!(err instanceof PermanentError)) throw err;
    return { ok: false, error: err.message };
  }
}

// ---- Built-in steps for the two everyday sources of non-determinism (LLD §4.5) ----
// Workflow code must never call Date.now() or Math.random() directly (ESLint enforces it in
// src/workflows.ts): a replay would see a different value and could take a different branch.

/** The current time in epoch milliseconds, read once and replayed forever after. */
export async function now(ctx: StepContext): Promise<number> {
  return expectOk(await step(ctx, "now", {}, async () => ({ value: Date.now() })));
}

/** A random number in [0, 1), drawn once and replayed forever after. */
export async function random(ctx: StepContext): Promise<number> {
  return expectOk(await step(ctx, "random", {}, async () => ({ value: Math.random() })));
}

/** LLD §4.6: a person's decision on `args`. None yet: park the task (guarded) and Suspend, saving
 *  nothing, so the step "never happened". After the API records a decision and a worker claims the
 *  task again, the replay gets here, finds it, and step() saves it. */
export async function requestApproval<A>(ctx: StepContext, args: A): Promise<Decision> {
  // PHX-085: a plan review or a step gate says what it's about ({ kind, ... }); it's kept on the
  // parked task (waiting_for) and, for a step, in the saved decision, so "skipped: search …" shows.
  const kind = (args as { kind?: string }).kind;
  return expectOk(await step(ctx, "request_approval", args, async (a, { stepId }) => {
    const decision = await loadDecision(ctx.taskId, stepId, ctx.db);
    if (decision) return { value: kind === "step" ? { ...decision, about: a } : kind === "plan" ? { ...decision, about: { kind } } : decision };
    if (!(await parkForApproval(ctx.taskId, ctx.token, ctx.db, kind ? a : { kind: "report" }))) throw new Fenced(`task ${ctx.taskId}: not mine any more, can't park`);
    throw new Suspend(`task ${ctx.taskId} step ${stepId}: waiting for approval`);
  }));
}

function expectOk<T>(result: StepResult<T>): T {
  if (!result.ok) throw new Error(`built-in step failed: ${result.error}`); // cannot happen: never saved as ERROR
  return result.value;
}
