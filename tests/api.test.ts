import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildApi } from "../src/api.js";
import { saveEvent } from "../src/queries.js";
import { seedRunningTask } from "../testing/seed.js";
import { createTestDb } from "../testing/test-db.js";

let db: pg.Pool;
let drop: () => Promise<void>;
let api: ReturnType<typeof buildApi>;
const sources = { sources: ["text A", "text B"] };
const post = (payload: object) => api.inject({ method: "POST", url: "/tasks", payload });
const row = async (id: number) => (await db.query("SELECT status, input, max_steps, token_budget FROM tasks WHERE task_id = $1", [id])).rows[0];

beforeAll(async () => {
  ({ pool: db, drop } = await createTestDb("api"));
  api = buildApi(db);
});
afterAll(() => Promise.all([api.close(), drop()]));

it("POST /tasks: 201 { taskId }, a PENDING task with its input and the default limits", async () => {
  const res = await post({ goal: "How do schools price lunch?", input: sources });
  expect(res.statusCode).toBe(201);
  expect(await row(res.json().taskId)).toEqual({ status: "PENDING", input: sources, max_steps: 200, token_budget: null });
});

it("POST /tasks stores maxSteps and tokenBudget", async () => {
  const res = await post({ goal: "g", input: sources, maxSteps: 10, tokenBudget: 5_000 });
  expect(await row(res.json().taskId)).toMatchObject({ max_steps: 10, token_budget: 5_000 });
});

it.each([
  ["no goal", { input: sources }, /goal/],
  ["no input", { goal: "g" }, /input/],
  ["input the workflow can't run (no sources)", { goal: "g", input: { sources: [] } }, /sources/],
  ["a bad email", { goal: "g", input: { ...sources, email: { to: "nope", guarantee: "AT_LEAST_ONCE" } } }, /email/],
  ["maxSteps 0", { goal: "g", input: sources, maxSteps: 0 }, /maxSteps/],
])("POST /tasks with %s: 400 naming the field, and no task is created", async (_, body, field) => {
  const before = (await db.query("SELECT count(*)::int AS n FROM tasks")).rows[0].n;
  const res = await post(body);
  expect(res.statusCode).toBe(400);
  expect(res.json().error).toMatch(field);
  expect((await db.query("SELECT count(*)::int AS n FROM tasks")).rows[0].n).toBe(before);
});

it("GET /tasks/:id: status, failureReason, tokensUsed", async () => {
  const { taskId } = (await post({ goal: "g", input: sources })).json();
  await db.query("UPDATE tasks SET status = 'FAILED', failure_reason = 'TaskFailed: x', tokens_used = 42 WHERE task_id = $1", [taskId]);
  const res = await api.inject({ url: `/tasks/${taskId}` });
  expect(res.statusCode).toBe(200);
  expect(res.json()).toEqual({ taskId, goal: "g", status: "FAILED", failureReason: "TaskFailed: x", tokensUsed: 42 });
});

it("GET /tasks/:id: 404 for an unknown task, 400 for an id that isn't a number", async () => {
  expect((await api.inject({ url: "/tasks/999999" })).statusCode).toBe(404);
  expect((await api.inject({ url: "/tasks/abc" })).statusCode).toBe(400);
});

it("GET /tasks/:id/steps and /outbox: the task's events in step order, and its delivery status (no payload)", async () => {
  const id = await seedRunningTask(db, "g", sources);
  const base = { taskId: id, inputHash: "h", attempts: 1, tokens: 7, fencingToken: 0 };
  await saveEvent({ ...base, stepId: 2, stepType: "send_email", status: "OK", result: "the body", error: null,
    outbox: { kind: "email", guarantee: "AT_LEAST_ONCE", recipient: "boss@example.com", payload: { subject: "s", body: "secret" } } }, db);
  await saveEvent({ ...base, stepId: 1, stepType: "llm_summarize", status: "ERROR", result: undefined, error: "404", attempts: 5 }, db);

  const steps = (await api.inject({ url: `/tasks/${id}/steps` })).json();
  expect(steps).toMatchObject([
    { stepId: 1, stepType: "llm_summarize", status: "ERROR", result: null, error: "404", attempts: 5, tokens: 7 },
    { stepId: 2, stepType: "send_email", status: "OK", result: "the body", error: null, attempts: 1 },
  ]);
  const outbox = (await api.inject({ url: `/tasks/${id}/outbox` })).json();
  expect(outbox).toMatchObject([{ stepId: 2, kind: "email", guarantee: "AT_LEAST_ONCE", recipient: "boss@example.com", status: "PENDING", attempts: 0, sentAt: null }]);
  expect(outbox[0]).not.toHaveProperty("payload");
});

it.each(["steps", "outbox"])("GET /tasks/:id/%s: [] for a task with none yet, 404 for no such task, 400 for a bad id", async (path) => {
  const { taskId } = (await post({ goal: "g", input: sources })).json();
  expect((await api.inject({ url: `/tasks/${taskId}/${path}` })).json()).toEqual([]);
  expect((await api.inject({ url: `/tasks/999999/${path}` })).statusCode).toBe(404);
  expect((await api.inject({ url: `/tasks/abc/${path}` })).statusCode).toBe(400);
});
