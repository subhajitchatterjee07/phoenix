import type pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { makePlan, PLANNER_MARKER, plannerPrompt } from "../src/planner.js";
import { loadEvent } from "../src/queries.js";
import { STEP_TYPES } from "../src/registry.js";
import type { StepContext } from "../src/step.js";
import { createLlm } from "../src/tools/llm.js";
import { buildFakeLlm, DEFAULT_PLAN, PLANNER_MARKER as FAKE_MARKER } from "../testing/fake-llm.js";
import { seedRunningTask } from "../testing/seed.js";
import { createTestDb } from "../testing/test-db.js";

const fake = buildFakeLlm();
let db: pg.Pool;
let drop: () => Promise<void>;
let llm: ReturnType<typeof createLlm>;
let taskId: number;
const task = { goal: "grade the schools", input: { sources: ["a", "b"] } };
const ctx = (): StepContext => ({ taskId, token: 0, nextStepId: 1, signal: new AbortController().signal, maxSteps: 200, db });
const calls = async () => Object.values((await fake.inject({ url: "/stats" })).json() as Record<string, number>).reduce((a, b) => a + b, 0);

beforeAll(async () => {
  ({ pool: db, drop } = await createTestDb("planner"));
  llm = createLlm({ baseURL: `${await fake.listen({ port: 0 })}/v1`, apiKey: "k", model: "m", timeoutMs: 5_000 });
});
afterAll(() => Promise.all([fake.close(), drop()]));
beforeEach(async () => {
  taskId = await seedRunningTask(db, task.goal, task.input);
  await fake.inject({ method: "POST", url: "/reset" });
});

it("the prompt starts with the marker the fake LLM looks for, and lists every registry type", () => {
  expect(PLANNER_MARKER).toBe(FAKE_MARKER);
  expect(plannerPrompt().startsWith(PLANNER_MARKER)).toBe(true);
  for (const type of STEP_TYPES) expect(plannerPrompt()).toContain(`- ${type}: args `);
});

it("make_plan saves the LLM's plan as step 1 and returns it", async () => {
  expect(await makePlan(ctx(), task, llm)).toEqual(DEFAULT_PLAN);
  expect(await loadEvent(taskId, 1, db)).toMatchObject({ stepType: "make_plan", status: "OK", result: DEFAULT_PLAN, attempts: 1 });
});

it("a replay keeps the first plan, even if the LLM would now plan differently (Chaos 7 in small)", async () => {
  await makePlan(ctx(), task, llm);
  await fake.inject({ method: "POST", url: "/plan", payload: [{ id: "other", type: "write_report", args: { from: ["x"] } }] });
  expect(await makePlan(ctx(), task, llm)).toEqual(DEFAULT_PLAN);
  expect(await calls()).toBe(1); // asked once, ever
});

it("a reply that isn't JSON is asked again (D-46); the saved step records both attempts", async () => {
  let first = true;
  const sloppy: typeof llm = { chat: async (m, c) => (first ? ((first = false), { content: "Sure! Here is the plan:", tokens: 5 }) : llm.chat(m, c)) };
  expect(await makePlan(ctx(), task, sloppy)).toEqual(DEFAULT_PLAN);
  expect(await loadEvent(taskId, 1, db)).toMatchObject({ status: "OK", attempts: 2 });
});
