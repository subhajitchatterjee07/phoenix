import type pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

// The naive baseline must be on before any module reads the config.
vi.hoisted(() => {
  process.env.NAIVE_BASELINE = "1";
  process.env.EMAIL_BASE_URL = "http://127.0.0.1:9902"; // this file's own fake email server
});

const { createLlm } = await import("../src/tools/llm.js");
const { runTask } = await import("../src/workflows.js");
const { runTaskV2 } = await import("../src/workflow-v2.js");
const { buildFakeLlm } = await import("../testing/fake-llm.js");
const { buildFakeEmail } = await import("../testing/fake-email.js");
const { seedRunningTask } = await import("../testing/seed.js");
const { createTestDb } = await import("../testing/test-db.js");
type Ctx = import("../src/step.js").StepContext;

const fakeLlm = buildFakeLlm();
const fakeEmail = buildFakeEmail();
let db: pg.Pool;
let drop: () => Promise<void>;
let llm: ReturnType<typeof createLlm>;
const input = { sources: ["text A", "text B", "text C"], email: { to: "boss@example.com", guarantee: "AT_LEAST_ONCE" } };
let task: { taskId: number; goal: string; input: unknown };
// A crash, then a restart from scratch: a new worker, step ids from 1 again.
const attempt = (): Ctx => ({ taskId: task.taskId, token: 0, nextStepId: 1, signal: new AbortController().signal, maxSteps: 200, db });
const llmCalls = async () => (await fakeLlm.inject({ url: "/stats" })).json() as Record<string, number>;

beforeAll(async () => {
  await fakeEmail.listen({ host: "127.0.0.1", port: 9902 });
  ({ pool: db, drop } = await createTestDb("naive"));
  llm = createLlm({ baseURL: `${await fakeLlm.listen({ port: 0 })}/v1`, apiKey: "k", model: "m", timeoutMs: 5_000 });
});
afterAll(() => Promise.all([fakeLlm.close(), fakeEmail.close(), drop()]));
beforeEach(async () => {
  task = { taskId: await seedRunningTask(db, "compare fees", input), goal: "compare fees", input };
  await Promise.all([fakeLlm.inject({ method: "POST", url: "/reset" }), fakeEmail.inject({ method: "POST", url: "/reset" })]);
});

it("without Phoenix, a restart after a crash pays every LLM call again and sends the email twice", async () => {
  await runTask(attempt(), task, llm);
  await runTask(attempt(), task, llm); // the "retry": the whole task again
  expect(await llmCalls()).toEqual(Object.fromEntries([1, 2, 3, 4, 5].map((s) => [`${task.taskId}:${s}`, 2])));
  const deliveries = Object.values((await fakeEmail.inject({ url: "/stats" })).json() as Record<string, { deliveries: number }>);
  expect(deliveries).toHaveLength(2); // two different keys: the provider can't tell it's a duplicate
  expect((await db.query("SELECT count(*)::int AS n FROM events WHERE task_id = $1", [task.taskId])).rows[0].n).toBe(0);
});

it("without Phoenix, the planner is asked again on every restart (and may plan differently)", async () => {
  const sources = { sources: ["text A", "text B"] };
  task = { ...task, input: sources };
  await runTaskV2(attempt(), task, llm);
  await runTaskV2(attempt(), task, llm);
  expect((await llmCalls())[`${task.taskId}:1`]).toBe(2); // make_plan, paid twice
});
