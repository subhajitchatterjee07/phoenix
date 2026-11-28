import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadEvent } from "../src/queries.js";
import { Fenced, requestApproval, Suspend, type StepContext } from "../src/step.js";
import { seedRunningTask } from "../testing/seed.js";
import { createTestDb } from "../testing/test-db.js";

let db: pg.Pool;
let drop: () => Promise<void>;
const ctx = (taskId: number): StepContext => ({ taskId, token: 0, nextStepId: 1, signal: new AbortController().signal, maxSteps: 200, db });
const task = async (id: number) => (await db.query("SELECT status, owner, lease_expires_at FROM tasks WHERE task_id = $1", [id])).rows[0];
const decide = (id: number, decision: string) =>
  db.query("INSERT INTO decisions (task_id, step_id, decision, decided_by, comment) VALUES ($1, 1, $2, 'alice', 'looks good')", [id, decision]);

beforeAll(async () => ({ pool: db, drop } = await createTestDb("approval")));
afterAll(() => drop());

it("no decision yet: the task is parked (WAITING_APPROVAL, no owner, no lease), Suspend, nothing saved", async () => {
  const id = await seedRunningTask(db, "g");
  await expect(requestApproval(ctx(id), { report: "r" })).rejects.toThrow(Suspend);
  expect(await task(id)).toEqual({ status: "WAITING_APPROVAL", owner: null, lease_expires_at: null });
  expect(await loadEvent(id, 1, db)).toBeNull(); // the step "never happened": the next run asks again
});

it("a recorded decision is returned and saved as the step's result; a replay reads it from events", async () => {
  const id = await seedRunningTask(db, "g");
  await decide(id, "APPROVED");
  const expected = { decision: "APPROVED", decidedBy: "alice", comment: "looks good" };
  expect(await requestApproval(ctx(id), { report: "r" })).toEqual(expected);
  await db.query("DELETE FROM decisions WHERE task_id = $1", [id]);
  expect(await requestApproval(ctx(id), { report: "r" })).toEqual(expected); // from events, not decisions
});

it("a stale worker (token moved on) can't park the task: Fenced, task untouched", async () => {
  const id = await seedRunningTask(db, "g");
  await db.query("UPDATE tasks SET fencing_token = 1 WHERE task_id = $1", [id]);
  await expect(requestApproval(ctx(id), { report: "r" })).rejects.toThrow(Fenced);
  expect(await task(id)).toMatchObject({ status: "RUNNING", owner: "test" });
});
