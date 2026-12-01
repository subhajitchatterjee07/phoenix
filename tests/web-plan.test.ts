import type pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { runSteps } from "../src/interpreter.js";
import { validatePlan } from "../src/plan.js";
import { type StepContext } from "../src/step.js";
import { createLlm } from "../src/tools/llm.js";
import { createWeb } from "../src/tools/web.js";
import { buildFakeLlm } from "../testing/fake-llm.js";
import { buildFakeWeb } from "../testing/fake-web.js";
import { seedRunningTask } from "../testing/seed.js";
import { createTestDb } from "../testing/test-db.js";

// PHX-077, the board's "done when": PLAN_FORMAT.md's own example (search → fetch the top result →
// summarise, for each school; then a report) runs end to end on the fakes, over real HTTP.
const fakeLlm = buildFakeLlm();
const fakeWeb = buildFakeWeb();
let db: pg.Pool;
let drop: () => Promise<void>;
let deps: Parameters<typeof runSteps>[3];
let ctx: StepContext;
const input = { schools: [{ name: "St. Mary's", city: "Pune" }, { name: "Greenwood High", city: "Bengaluru" }] };
const PLAN = [
  { forEach: "$input.schools", as: "school", do: [
    { id: "search", type: "web_search", args: { query: "{{school.name}} {{school.city}} school fees" } },
    { id: "page", type: "fetch_page", args: { url: "$search.topUrl" } },
    { id: "fees", type: "llm_summarize", args: { text: "$page", focus: "annual fees in INR" } },
  ] },
  { id: "report", type: "write_report", args: { from: "$fees[*]" } },
];
const run = () => runSteps({ ...ctx, nextStepId: 1 }, validatePlan(PLAN, input, 200), { input, results: {} }, deps);
const rows = async () => (await db.query("SELECT step_type, status, result_inline AS result FROM events WHERE task_id = $1 ORDER BY step_id", [ctx.taskId])).rows;

beforeAll(async () => {
  ({ pool: db, drop } = await createTestDb("webplan"));
  const webBase = await fakeWeb.listen({ host: "127.0.0.1", port: 0 });
  deps = {
    goal: "compare school fees",
    llm: createLlm({ baseURL: `${await fakeLlm.listen({ port: 0 })}/v1`, apiKey: "k", model: "m", timeoutMs: 5_000 }),
    web: createWeb({ allowedHosts: [new URL(webBase).host], timeoutMs: 2_000, searchUrl: `${webBase}/search` }),
  };
});
afterAll(() => Promise.all([fakeLlm.close(), fakeWeb.close(), drop()]));
beforeEach(async () => {
  ctx = { taskId: await seedRunningTask(db, "compare school fees", input), token: 0, nextStepId: 1, signal: new AbortController().signal, maxSteps: 200, db };
  await fakeWeb.inject({ method: "POST", url: "/reset" });
});

it("runs PLAN_FORMAT's example: per school search → fetch the top result → summarise; then one report", async () => {
  await run();
  const steps = await rows();
  expect(steps.map((s) => s.step_type)).toEqual(["web_search", "fetch_page", "llm_summarize", "web_search", "fetch_page", "llm_summarize", "write_report"]);
  expect(steps[0].result.query).toBe("St. Mary's Pune school fees"); // {{school.name}} {{school.city}}, resolved
  expect(steps[1].result).toMatch(/st-mary-s-pune-school-fees\/1/); // the fetched page is the search's top URL
  expect(steps.every((s) => s.status === "OK")).toBe(true);
});

it("search results change, but a replay returns the SAVED results and never searches or fetches again", async () => {
  await run();
  const first = await rows();
  await fakeWeb.inject({ method: "POST", url: "/search", payload: { "St. Mary's Pune school fees": [{ title: "new", url: "http://elsewhere/x" }] } });
  const hitsBefore = (await fakeWeb.inject({ url: "/stats" })).json();
  await run(); // a new worker after a crash replays from step 1
  expect(await rows()).toEqual(first);
  expect((await fakeWeb.inject({ url: "/stats" })).json()).toEqual(hitsBefore); // 0 new searches, 0 new fetches
});
