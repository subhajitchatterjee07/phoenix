import type pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { loadEvent } from "../src/queries.js";
import { TaskFailed, type StepContext } from "../src/step.js";
import { createLlm } from "../src/tools/llm.js";
import { runTaskV2 } from "../src/workflow-v2.js";
import { CURRENT_WORKFLOW_VERSION, WORKFLOWS } from "../src/workflows.js";
import { buildFakeLlm } from "../testing/fake-llm.js";
import { seedRunningTask } from "../testing/seed.js";
import { createTestDb } from "../testing/test-db.js";

const fake = buildFakeLlm();
let db: pg.Pool;
let drop: () => Promise<void>;
let llm: ReturnType<typeof createLlm>;
const input = { sources: ["text A", "text B", "text C"] };
let task: { taskId: number; goal: string; input: unknown };
const ctx = (): StepContext => ({ taskId: task.taskId, token: 0, nextStepId: 1, signal: new AbortController().signal, maxSteps: 200, db });
const types = async () => (await db.query("SELECT step_type FROM events WHERE task_id = $1 ORDER BY step_id", [task.taskId])).rows.map((r) => r.step_type);

beforeAll(async () => {
  ({ pool: db, drop } = await createTestDb("workflowv2"));
  llm = createLlm({ baseURL: `${await fake.listen({ port: 0 })}/v1`, apiKey: "k", model: "m", timeoutMs: 5_000 });
});
afterAll(() => Promise.all([fake.close(), drop()]));
beforeEach(async () => {
  task = { taskId: await seedRunningTask(db, "compare fees", input), goal: "compare fees", input };
  await fake.inject({ method: "POST", url: "/reset" });
});

it("v2 is the current workflow: new tasks are planned by the LLM", () => {
  expect(WORKFLOWS[CURRENT_WORKFLOW_VERSION]).toBe(runTaskV2);
});

it("plans (step 1), then runs the plan: one summary per source, then the report, which it returns", async () => {
  const report = await runTaskV2(ctx(), task, llm);
  expect(await types()).toEqual(["make_plan", "llm_summarize", "llm_summarize", "llm_summarize", "write_report"]);
  expect((await loadEvent(task.taskId, 5, db))?.result).toBe(report);
});

it("an invalid plan (an unknown step type) fails the task naming the problem; only the planner call was paid", async () => {
  await fake.inject({ method: "POST", url: "/plan", payload: [{ id: "s", type: "teleport", args: { to: "Pune" } }] });
  const run = runTaskV2(ctx(), task, llm);
  await expect(run).rejects.toBeInstanceOf(TaskFailed); // the worker ends the task FAILED with this reason
  await expect(run).rejects.toThrow(/unknown step type "teleport"/);
  expect(await types()).toEqual(["make_plan"]);
});

it("a plan that loops over a list the input doesn't have fails at validation, before any step runs", async () => {
  task = { ...task, taskId: await seedRunningTask(db, "g", { schools: [] }), input: { schools: [] } };
  await expect(runTaskV2(ctx(), task, llm)).rejects.toThrow(/\$input\.<a list in the task input>/);
  expect(await types()).toEqual(["make_plan"]);
});
