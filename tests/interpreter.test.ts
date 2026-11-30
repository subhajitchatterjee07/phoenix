import type pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { runSteps } from "../src/interpreter.js";
import type { PlanItem } from "../src/plan.js";
import { inputHash, PermanentError, TaskFailed, type StepContext } from "../src/step.js";
import type { Llm } from "../src/steps.js";
import { createLlm } from "../src/tools/llm.js";
import { buildFakeLlm } from "../testing/fake-llm.js";
import { seedRunningTask } from "../testing/seed.js";
import { createTestDb } from "../testing/test-db.js";

const fake = buildFakeLlm();
let db: pg.Pool;
let drop: () => Promise<void>;
let llm: Llm;
let ctx: StepContext;
const input = { a: "text A", b: "text B", boss: "boss@example.com" };
const sum = (id: string, from: string) => ({ id, type: "llm_summarize", args: { text: from, focus: "fees" } }) as PlanItem;
const plan: PlanItem[] = [sum("s1", "$input.a"), sum("s2", "$input.b"), { id: "report", type: "write_report", args: { from: ["$s1", "$s2"] } },
  { id: "mail", type: "send_email", args: { to: "$input.boss", brief: "$report", guarantee: "AT_LEAST_ONCE" } }];
const run = (p: PlanItem[], deps: Partial<{ llm: Llm }> = {}) => runSteps(ctx, p, { input, results: {} }, { llm, goal: "compare fees", ...deps });
const events = async () => (await db.query("SELECT step_id, step_type, status, input_hash, result_inline FROM events WHERE task_id = $1 ORDER BY step_id", [ctx.taskId])).rows;
const failingOn = (text: string): Llm => ({ chat: (m, c) => (m[1]?.content === text ? Promise.reject(new PermanentError("HTTP 404")) : llm.chat(m, c)) });

beforeAll(async () => {
  ({ pool: db, drop } = await createTestDb("interpreter"));
  llm = createLlm({ baseURL: `${await fake.listen({ port: 0 })}/v1`, apiKey: "k", model: "m", timeoutMs: 5_000 });
});
afterAll(() => Promise.all([fake.close(), drop()]));
beforeEach(async () => {
  ctx = { taskId: await seedRunningTask(db, "compare fees", input), token: 0, nextStepId: 1, signal: new AbortController().signal, maxSteps: 200, db };
});

it("runs each step with its args resolved from the input and earlier results; the email is queued", async () => {
  await run(plan);
  const rows = await events();
  expect(rows.map((r) => r.step_type)).toEqual(["llm_summarize", "llm_summarize", "write_report", "send_email"]);
  // The report's saved fingerprint is of the RESOLVED args: the two summaries' actual text.
  expect(rows[2].input_hash).toBe(inputHash("write_report", { from: [rows[0].result_inline, rows[1].result_inline] }));
  const outbox = (await db.query("SELECT recipient, payload FROM outbox WHERE task_id = $1", [ctx.taskId])).rows;
  expect(outbox).toEqual([{ recipient: "boss@example.com", payload: { subject: "compare fees", body: rows[3].result_inline } }]);
});

it("a summary that fails for good becomes 'not available (reason)' and the plan goes on (D-48)", async () => {
  await run(plan.slice(0, 3), { llm: failingOn("text A") });
  const rows = await events();
  expect(rows.map((r) => r.status)).toEqual(["ERROR", "OK", "OK"]);
  expect(rows[2].input_hash).toBe(inputHash("write_report", { from: ["not available (HTTP 404)", rows[1].result_inline] }));
});

it("fails the task when every report input failed, or a deliverable step fails", async () => {
  const dead: Llm = { chat: () => Promise.reject(new PermanentError("HTTP 404")) };
  await expect(run(plan.slice(0, 3), { llm: dead })).rejects.toThrow(/plan step "report": every input failed/);
  ctx = { ...ctx, nextStepId: 1, taskId: await seedRunningTask(db, "g", input) };
  await expect(run([{ id: "report", type: "write_report", args: { from: ["x"] } }], { llm: dead })).rejects.toThrow(TaskFailed);
});

it("resolved args are checked against the registry: a reference to a missing field fails the task, naming the step", async () => {
  const bad: PlanItem[] = [{ id: "mail", type: "send_email", args: { to: "$input.nobody", brief: "hi", guarantee: "AT_LEAST_ONCE" } }];
  await expect(run(bad)).rejects.toThrow(/plan step "mail" \(send_email\)/);
  expect(await events()).toEqual([]); // nothing ran, nothing paid
});
