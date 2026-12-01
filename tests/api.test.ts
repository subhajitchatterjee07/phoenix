import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildApi } from "../src/api.js";
import { parkForApproval, saveEvent } from "../src/queries.js";
import { seedRunningTask } from "../testing/seed.js";
import { createTestDb } from "../testing/test-db.js";

let db: pg.Pool;
let drop: () => Promise<void>;
let api: ReturnType<typeof buildApi>;
const sources = { sources: ["text A", "text B"] };
const post = (payload: object) => api.inject({ method: "POST", url: "/tasks", payload });
const row = async (id: number) => (await db.query("SELECT status, input, max_steps, token_budget, workflow_version FROM tasks WHERE task_id = $1", [id])).rows[0];

beforeAll(async () => {
  ({ pool: db, drop } = await createTestDb("api"));
  api = buildApi(db);
});
afterAll(() => Promise.all([api.close(), drop()]));

it("POST /tasks: 201 { taskId }, a PENDING task on the current workflow (v2, the planner) with its input", async () => {
  const res = await post({ goal: "How do schools price lunch?", input: sources });
  expect(res.statusCode).toBe(201);
  expect(await row(res.json().taskId)).toEqual({ status: "PENDING", input: sources, max_steps: 200, token_budget: null, workflow_version: 2 });
});

it("POST /tasks stores maxSteps and tokenBudget", async () => {
  const res = await post({ goal: "g", input: sources, maxSteps: 10, tokenBudget: 5_000 });
  expect(await row(res.json().taskId)).toMatchObject({ max_steps: 10, token_budget: 5_000 });
});

it.each([
  ["no goal", { input: sources }, /goal/],
  ["no input", { goal: "g" }, /input/],
  ["an input that's a list, not an object", { goal: "g", input: ["a", "b"] }, /input/],
  ["an input that's text", { goal: "g", input: "summarise this" }, /input/],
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
  expect(res.json()).toEqual({ taskId, goal: "g", status: "FAILED", failureReason: "TaskFailed: x", tokensUsed: 42, mode: "auto", waitingFor: null });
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

// A task parked for approval at step 2 (step 1 saved), as requestApproval leaves it.
const waiting = async () => {
  const id = await seedRunningTask(db, "g", sources);
  await saveEvent({ taskId: id, stepId: 1, stepType: "t", inputHash: "h", status: "OK", result: "r", error: null, attempts: 1, tokens: 0, fencingToken: 0 }, db);
  await parkForApproval(id, 0, db);
  return id;
};
const act = (id: number, action: string, step = 2, payload: object = { decidedBy: "alice" }) =>
  api.inject({ method: "POST", url: `/tasks/${id}/steps/${step}/${action}`, payload });
const state = async (id: number) => (await db.query(`SELECT status, failure_reason,
  (SELECT json_agg(decision) FROM decisions d WHERE d.task_id = t.task_id) AS decisions FROM tasks t WHERE task_id = $1`, [id])).rows[0];

it("approve: 200, the task goes back to PENDING for a worker, the decision is recorded", async () => {
  const id = await waiting();
  const res = await act(id, "approve");
  expect(res.statusCode).toBe(200);
  expect(res.json()).toEqual({ taskId: id, status: "PENDING" });
  expect(await state(id)).toEqual({ status: "PENDING", failure_reason: null, decisions: ["APPROVED"] });
});

it("reject: 200, the task is FAILED with who and why", async () => {
  const id = await waiting();
  expect((await act(id, "reject", 2, { decidedBy: "bob", comment: "too long" })).json()).toEqual({ taskId: id, status: "FAILED" });
  expect(await state(id)).toEqual({ status: "FAILED", failure_reason: "rejected by bob: too long", decisions: ["REJECTED"] });
});

it("a double approve at the same moment: one 200, one 409, one decision", async () => {
  const id = await waiting();
  const codes = (await Promise.all([act(id, "approve"), act(id, "approve")])).map((r) => r.statusCode).sort();
  expect(codes).toEqual([200, 409]);
  expect((await state(id)).decisions).toEqual(["APPROVED"]);
});

it("the wrong step, or a task that isn't waiting: 409 and nothing changes; no task 404; no decidedBy 400", async () => {
  const id = await waiting();
  expect((await act(id, "approve", 7)).statusCode).toBe(409); // it waits at step 2
  expect(await state(id)).toEqual({ status: "WAITING_APPROVAL", failure_reason: null, decisions: null });
  const running = await seedRunningTask(db, "g", sources);
  expect((await act(running, "approve", 1)).statusCode).toBe(409);
  expect((await act(999999, "approve")).statusCode).toBe(404);
  expect((await act(id, "approve", 2, {})).statusCode).toBe(400);
});

it("GET /alerts: RUNNING with no progress for 20 min and PENDING outbox older than 10 min; healthy rows ignored", async () => {
  const at = (id: number, status: string, minutesAgo: number) =>
    db.query(`UPDATE tasks SET status = $2, updated_at = now() - $3 * interval '1 minute' WHERE task_id = $1`, [id, status, minutesAgo]);
  const stuck = await seedRunningTask(db, "stuck");
  const busy = await seedRunningTask(db, "waiting out a 15 min outage");
  const parked = await seedRunningTask(db, "waiting days for approval");
  await at(stuck, "RUNNING", 25);
  await at(busy, "RUNNING", 15);
  await at(parked, "WAITING_APPROVAL", 3_000);
  const queue = (stepId: number, minutesAgo: number, status = "PENDING") =>
    db.query(`INSERT INTO outbox (idem_key, task_id, step_id, kind, guarantee, recipient, payload, status, created_at)
      VALUES (md5(random()::text), $1, $2, 'email', 'AT_LEAST_ONCE', 'a@example.com', '{}', $3, now() - $4 * interval '1 minute')`,
      [stuck, stepId, status, minutesAgo]);
  await queue(1, 15);
  await queue(2, 5);
  await queue(3, 60, "SENT");

  const { stuckTasks, stuckDeliveries } = (await api.inject({ url: "/alerts" })).json();
  const mine = [stuck, busy, parked];
  expect(stuckTasks.filter((t: { taskId: number }) => mine.includes(t.taskId))).toMatchObject([{ taskId: stuck, minutesSinceProgress: 25 }]);
  expect(stuckDeliveries.filter((d: { taskId: number }) => d.taskId === stuck)).toMatchObject([{ stepId: 1, minutesPending: 15 }]);
});

it("GET /alerts: a saved step is progress (saveEvent sets updated_at), so the task stops being stuck", async () => {
  const id = await seedRunningTask(db, "slow but alive");
  await db.query("UPDATE tasks SET updated_at = now() - interval '25 minutes' WHERE task_id = $1", [id]);
  const stuckIds = async () => (await api.inject({ url: "/alerts" })).json().stuckTasks.map((t: { taskId: number }) => t.taskId);
  expect(await stuckIds()).toContain(id);
  await saveEvent({ taskId: id, stepId: 1, stepType: "t", inputHash: "h", status: "OK", result: "r", error: null, attempts: 1, tokens: 0, fencingToken: 0 }, db);
  expect(await stuckIds()).not.toContain(id);
});

it("revise (PHX-085): only a plan can be revised; a task waiting on a step says so (409), and a comment is required (400)", async () => {
  const id = await seedRunningTask(db, "g", sources);
  await parkForApproval(id, 0, db, { kind: "step", stepType: "web_search", args: { query: "q" } });
  const revise = (payload: object) => api.inject({ method: "POST", url: `/tasks/${id}/steps/1/revise`, payload });
  expect((await revise({ decidedBy: "me" })).statusCode).toBe(400);
  const res = await revise({ decidedBy: "me", comment: "search something else" });
  expect(res.statusCode).toBe(409);
  expect(res.json().error).toBe(`task ${id} is waiting on a step, not a plan: approve or reject it`);
});
