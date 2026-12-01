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

// PHX-084 (D-60): self-correction inside make_plan, with a scripted LLM.
const GOOD = [{ id: "s", type: "llm_summarize", args: { text: "hi", focus: "f" } }];
const BAD = [{ forEach: "$input.nope", as: "x", do: [{ id: "s", type: "llm_summarize", args: { text: "{{x}}", focus: "f" } }] }];
function scripted(...plans: unknown[]) {
  const seen: { role: string; content: string }[][] = [];
  return { seen, chat: async (messages: { role: string; content: string }[]) => {
    seen.push(messages.map((m) => ({ ...m })));
    return { content: JSON.stringify(plans[seen.length - 1]), tokens: 100 };
  } };
}

it("an invalid plan is sent back with the validator's reason; the corrected one is the only plan saved", async () => {
  const llm2 = scripted(BAD, GOOD);
  expect(await makePlan(ctx(), task, llm2 as never)).toEqual(GOOD);
  expect(llm2.seen).toHaveLength(2);
  const correction = llm2.seen[1]!.at(-1)!.content;
  expect(correction).toMatch(/^That plan was rejected: invalid plan: plan\[0\]\.forEach: must be "\$input\.<a list in the task input>", got "\$input\.nope"/);
  expect(llm2.seen[1]!.at(-2)).toEqual({ role: "assistant", content: JSON.stringify(BAD) }); // it sees its own plan
  expect(await loadEvent(taskId, 1, db)).toMatchObject({ result: GOOD, tokens: 200, attempts: 1 }); // both calls paid, one step
});

it("still invalid after 2 corrections: 3 calls, and the last plan is saved for the task to fail on", async () => {
  const llm3 = scripted(BAD, BAD, BAD, GOOD);
  expect(await makePlan(ctx(), task, llm3 as never)).toEqual(BAD);
  expect(llm3.seen).toHaveLength(3);
  expect(await loadEvent(taskId, 1, db)).toMatchObject({ result: BAD, tokens: 300 });
});
