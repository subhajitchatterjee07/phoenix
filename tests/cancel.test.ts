import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildApi } from "../src/api.js";
import { claim, renew, saveEvent } from "../src/queries.js";
import { seedRunningTask } from "../testing/seed.js";
import { createTestDb } from "../testing/test-db.js";

// PHX-081: cancel and resume, through the API, against a worker's view of the task.
let db: pg.Pool;
let drop: () => Promise<void>;
let api: ReturnType<typeof buildApi>;
const post = (url: string, payload: object = {}) => api.inject({ method: "POST", url, payload });
const task = async (id: number) => (await db.query("SELECT status, owner, failure_reason, fencing_token FROM tasks WHERE task_id = $1", [id])).rows[0];
const save = (taskId: number, stepId: number, fencingToken: number) =>
  saveEvent({ taskId, stepId, stepType: "llm_summarize", inputHash: "h", status: "OK", result: `step ${stepId}`, error: null, attempts: 1, tokens: 10, fencingToken }, db);

beforeAll(async () => {
  ({ pool: db, drop } = await createTestDb("cancel"));
  api = buildApi(db);
});
afterAll(() => Promise.all([api.close(), drop()]));

it("cancel stops a RUNNING task's worker: its next renew and its next save are refused", async () => {
  const id = await seedRunningTask(db, "a long task");
  expect(await save(id, 1, 0)).toBe(true);
  expect((await post(`/tasks/${id}/cancel`, { by: "me" })).json()).toEqual({ taskId: id, status: "CANCELLED" });
  expect(await task(id)).toMatchObject({ status: "CANCELLED", owner: null, failure_reason: "cancelled by me" });
  expect(await renew(id, 0, db)).toBe(false); // the heartbeat fails: the worker aborts its step
  expect(await save(id, 2, 0)).toBe(false); // a save already on its way is refused: 0 rows (the worker treats it as Fenced)
  expect(await claim("w2", db, [1])).toBeNull(); // and no worker claims a CANCELLED task
});

it("resume puts it back to PENDING: a worker claims it with a new token, and the saved steps are still there to replay", async () => {
  const id = await seedRunningTask(db, "resume me");
  await save(id, 1, 0);
  await post(`/tasks/${id}/cancel`, { by: "me" });
  expect((await post(`/tasks/${id}/resume`)).json()).toEqual({ taskId: id, status: "PENDING" });
  expect(await task(id)).toMatchObject({ status: "PENDING", failure_reason: null });
  const claimed = await claim("w3", db, [1]);
  expect(claimed).toMatchObject({ taskId: id, token: 1 }); // the old worker's token 0 is now stale
  expect((await db.query("SELECT step_id, result_inline FROM events WHERE task_id = $1", [id])).rows).toEqual([{ step_id: 1, result_inline: "step 1" }]);
  await db.query("UPDATE tasks SET status = 'DONE' WHERE task_id = $1", [id]);
});

it("a FAILED task resumes too; the status rules answer 409, and an unknown task 404", async () => {
  const id = await seedRunningTask(db, "fails");
  await db.query("UPDATE tasks SET status = 'FAILED', failure_reason = 'TaskFailed: x' WHERE task_id = $1", [id]);
  expect((await post(`/tasks/${id}/cancel`)).statusCode).toBe(409); // nothing to cancel
  expect((await post(`/tasks/${id}/resume`)).json().status).toBe("PENDING");
  expect((await post(`/tasks/${id}/resume`)).statusCode).toBe(409); // PENDING: only CANCELLED / FAILED resume
  await db.query("UPDATE tasks SET status = 'DONE' WHERE task_id = $1", [id]);
  expect((await post(`/tasks/${id}/cancel`)).statusCode).toBe(409);
  expect((await post(`/tasks/${id}/resume`)).statusCode).toBe(409);
  expect((await post("/tasks/999999/cancel")).statusCode).toBe(404);
});

// PHX-084: run a finished task again as a new task.
it("replan: a finished task runs again as a NEW PENDING task with the same goal, input and limits; the old one is untouched", async () => {
  const { taskId: old } = (await post("/tasks", { goal: "top 10 in India", input: { sources: ["a"] }, maxSteps: 20, tokenBudget: 5000 })).json();
  await db.query("UPDATE tasks SET status = 'FAILED', failure_reason = 'TaskFailed: invalid plan: x' WHERE task_id = $1", [old]);
  const res = await post(`/tasks/${old}/replan`);
  expect(res.statusCode).toBe(201);
  const fresh = res.json().taskId;
  const row = async (id: number) => (await db.query("SELECT goal, input, max_steps, token_budget, status, failure_reason, workflow_version FROM tasks WHERE task_id = $1", [id])).rows[0];
  expect(await row(fresh)).toEqual({ goal: "top 10 in India", input: { sources: ["a"] }, max_steps: 20, token_budget: 5000, status: "PENDING", failure_reason: null, workflow_version: 2 });
  expect(await row(old)).toMatchObject({ status: "FAILED", failure_reason: "TaskFailed: invalid plan: x" });
  await db.query("UPDATE tasks SET status = 'DONE' WHERE task_id = $1", [fresh]);
});

it("replan: 409 for a task that isn't finished, 404 for none", async () => {
  const id = await seedRunningTask(db, "still running");
  expect((await post(`/tasks/${id}/replan`)).statusCode).toBe(409);
  expect((await post("/tasks/999999/replan")).statusCode).toBe(404);
  await db.query("UPDATE tasks SET status = 'DONE' WHERE task_id = $1", [id]);
});
