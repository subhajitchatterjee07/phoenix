import type pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { classifyHttp, inputHash, PermanentError, Suspend, type StepContext } from "../src/step.js";
import { createLlm } from "../src/tools/llm.js";
import { runTask } from "../src/workflows.js";
import { buildFakeLlm } from "../testing/fake-llm.js";
import { seedRunningTask } from "../testing/seed.js";
import { createTestDb } from "../testing/test-db.js";

const fake = buildFakeLlm();
let llm: ReturnType<typeof createLlm>;
const task = { taskId: 7, goal: "How do the schools price lunch?", input: { sources: ["text A", "text B", "text C"] } };
const stats = async () => (await fake.inject({ url: "/stats" })).json();
let db: pg.Pool;
let drop: () => Promise<void>;
let t: typeof task; // the test's task, saved in a throwaway DB so its steps can be saved too
const ctx = (): StepContext => // what a (new) worker builds: step ids from 1
  ({ taskId: t.taskId, token: 0, nextStepId: 1, signal: new AbortController().signal, maxSteps: 200, db });
const perStep = (counts: number[]) => Object.fromEntries(counts.map((n, i) => [`${t.taskId}:${i + 1}`, n]));

beforeAll(async () => {
  const baseURL = `${await fake.listen({ host: "127.0.0.1", port: 0 })}/v1`;
  llm = createLlm({ baseURL, apiKey: "k", model: "m", timeoutMs: 5_000 });
  ({ pool: db, drop } = await createTestDb("workflows"));
});
afterAll(() => Promise.all([fake.close(), drop()]));
beforeEach(async () => {
  t = { ...task, taskId: await seedRunningTask(db, task.goal, task.input) };
  await fake.inject({ method: "POST", url: "/reset" });
});

it("summarises 3 sources, writes a report: one LLM call per step 1..4", async () => {
  expect(await runTask(ctx(), t, llm)).toMatch(/^fake answer /);
  expect(await stats()).toEqual(perStep([1, 1, 1, 1]));
  expect((await db.query("SELECT count(*)::int AS n FROM outbox WHERE task_id = $1", [t.taskId])).rows[0].n).toBe(0); // no email asked
});

it("FIXED (phase 1 BASELINE PROBLEM): a re-run after a crash pays for nothing, same report", async () => {
  const report = await runTask(ctx(), t, llm);
  expect(await runTask(ctx(), t, llm)).toBe(report); // the restart replays every step
  expect(await stats()).toEqual(perStep([1, 1, 1, 1])); // phase 1: 2, 2, 2, 2
});

it("rejects a task whose input has no sources", async () => {
  await expect(runTask(ctx(), { ...t, input: {} }, llm)).rejects.toThrow(/sources/);
});

// An LLM that fails for good on the given source texts (like a 404 on a fetched page).
const failingOn = (...texts: string[]): typeof llm => ({
  chat: (messages, call) =>
    texts.includes(String(messages[1]?.content)) ? Promise.reject(new PermanentError("HTTP 404 Not Found")) : llm.chat(messages, call),
});

it("a source that fails for good is reported as missing; the task still produces a report", async () => {
  expect(await runTask(ctx(), t, failingOn("text B"))).toMatch(/^fake answer /);
  const { rows } = await db.query("SELECT status, result_inline, input_hash FROM events WHERE task_id = $1 ORDER BY step_id", [t.taskId]);
  expect(rows.map((r) => r.status)).toEqual(["OK", "ERROR", "OK", "OK"]);
  // The report step was called with exactly these summaries: proof the gap was passed on.
  const summaries = [rows[0].result_inline, "not available (HTTP 404 Not Found)", rows[2].result_inline];
  expect(rows[3].input_hash).toBe(inputHash("write_report", { goal: t.goal, summaries }));
});

it("fails the task when no source could be summarised", async () => {
  await expect(runTask(ctx(), t, failingOn("text A", "text B", "text C"))).rejects.toThrow(/no source could be summarised/);
});

it("with input.email, step 5 writes the email and queues ONE outbox row; a re-run queues nothing new", async () => {
  const input = { ...task.input, email: { to: "boss@example.com", guarantee: "AT_LEAST_ONCE" } };
  t = { ...task, input, taskId: await seedRunningTask(db, task.goal, input) };
  const report = await runTask(ctx(), t, llm);
  expect(await runTask(ctx(), t, llm)).toBe(report); // the restart replays all 5 steps
  expect(await stats()).toEqual(perStep([1, 1, 1, 1, 1]));
  const { rows: [body] } = await db.query("SELECT result_inline FROM events WHERE task_id = $1 AND step_id = 5", [t.taskId]);
  const { rows } = await db.query("SELECT step_id, recipient, guarantee, payload, status FROM outbox WHERE task_id = $1", [t.taskId]);
  expect(rows).toEqual([{ step_id: 5, recipient: "boss@example.com", guarantee: "AT_LEAST_ONCE",
    payload: { subject: task.goal, body: body.result_inline }, status: "PENDING" }]);
});

it("every LLM step shares the provider cool-down: one 429 makes a provider_cooldown row", async () => {
  let first = true;
  const rateLimitedOnce: typeof llm = { chat: (m, c) => (first ? ((first = false), Promise.reject(classifyHttp(429, "slow down", "0.05"))) : llm.chat(m, c)) };
  await runTask(ctx(), t, rateLimitedOnce);
  expect((await db.query("SELECT provider FROM provider_cooldown")).rows).toEqual([{ provider: "llm" }]);
});

it("approval: true parks the task after the report; once APPROVED, the re-run finishes and re-pays nothing", async () => {
  const input = { ...task.input, approval: true };
  t = { ...task, input, taskId: await seedRunningTask(db, task.goal, input) };
  await expect(runTask(ctx(), t, llm)).rejects.toThrow(Suspend);
  expect((await db.query("SELECT status FROM tasks WHERE task_id = $1", [t.taskId])).rows[0].status).toBe("WAITING_APPROVAL");
  await db.query("INSERT INTO decisions (task_id, step_id, decision, decided_by) VALUES ($1, 5, 'APPROVED', 'alice')", [t.taskId]);
  await db.query("UPDATE tasks SET status = 'RUNNING', lease_expires_at = now() + interval '1 hour' WHERE task_id = $1", [t.taskId]); // as a claim would
  expect(await runTask(ctx(), t, llm)).toMatch(/^fake answer /);
  expect(await stats()).toEqual(perStep([1, 1, 1, 1])); // the approval step calls no LLM; nothing re-paid
});
