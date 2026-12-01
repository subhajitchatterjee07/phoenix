import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTask, decide } from "../src/queries.js";
import { NonDeterminism, now, type StepContext } from "../src/step.js";
import { createLlm } from "../src/tools/llm.js";
import { workOnce } from "../src/worker.js";
import { runTask, type Task } from "../src/workflows.js";
import { buildFakeLlm } from "../testing/fake-llm.js";
import { createTestDb } from "../testing/test-db.js";

// Chaos L5 (PHX-072, LLD §12), in-process: a rolling deploy with an "old pod" (v1 only) and a
// "new pod" (v1 + v2). v2 is test-only: it adds a step at the START, so every step id moves.
const fake = buildFakeLlm();
let db: pg.Pool;
let drop: () => Promise<void>;
let llm: ReturnType<typeof createLlm>;
const v1 = (ctx: StepContext, t: Task) => runTask({ ...ctx, db }, t, llm);
const v2 = async (ctx: StepContext, t: Task) => {
  const c = { ...ctx, db };
  await now(c); // the new first step
  return runTask(c, t, llm);
};
const pod = (workflows: Record<number, typeof v1>) =>
  () => workOnce(db, (ctx, t) => workflows[t.workflowVersion]!(ctx, t), Object.keys(workflows).map(Number));
const steps = async (id: number) => (await db.query("SELECT step_id, step_type FROM events WHERE task_id = $1 ORDER BY step_id", [id])).rows;
const status = async (id: number) => (await db.query("SELECT status FROM tasks WHERE task_id = $1", [id])).rows[0].status;

beforeAll(async () => {
  ({ pool: db, drop } = await createTestDb("versioning"));
  llm = createLlm({ baseURL: `${await fake.listen({ port: 0 })}/v1`, apiKey: "k", model: "m", timeoutMs: 5_000 });
});
afterAll(() => Promise.all([fake.close(), drop()]));

it("a v1 task in flight survives a v2 deploy: it finishes on v1, new tasks run v2, old pods never take v2", async () => {
  const oldPod = pod({ 1: v1 });
  const newPod = pod({ 1: v1, 2: v2 });
  const sources = { sources: ["a", "b", "c"] };
  const t1 = await createTask({ goal: "started on v1", input: { ...sources, approval: true }, workflowVersion: 1 }, db);
  await oldPod(); // runs steps 1-4, then parks at step 5 for approval
  expect(await status(t1)).toBe("WAITING_APPROVAL");

  // Control: replaying the v1 task with v2's code would break it (the board's L5 question).
  const replay = v2({ taskId: t1, token: 1, nextStepId: 1, signal: new AbortController().signal, maxSteps: 200 }, { taskId: t1, goal: "started on v1", input: { ...sources, approval: true } });
  await expect(replay).rejects.toThrow(NonDeterminism);

  // The deploy: new tasks are v2. The old pod is still running and must not take one.
  const t2 = await createTask({ goal: "started on v2", input: sources, workflowVersion: 2 }, db);
  expect(await oldPod()).toBeNull();

  await decide(t1, 5, { decision: "APPROVED", decidedBy: "alice", comment: null }, db);
  await fake.inject({ method: "POST", url: "/reset" });
  expect(await newPod()).toBe(t1); // the v1 task, resumed with v1 code
  expect(await newPod()).toBe(t2); // the v2 task, run with v2 code
  expect([await status(t1), await status(t2)]).toEqual(["DONE", "DONE"]);
  expect((await steps(t1)).map((s) => s.step_type)).toEqual(["llm_summarize", "llm_summarize", "llm_summarize", "write_report", "request_approval"]);
  expect((await steps(t2))[0].step_type).toBe("now"); // v2's extra first step
  const calls = (await fake.inject({ url: "/stats" })).json() as Record<string, number>;
  expect(Object.keys(calls).filter((k) => k.startsWith(`${t1}:`))).toEqual([]); // the v1 task re-paid nothing
});
