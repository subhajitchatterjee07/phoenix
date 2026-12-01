import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { seedTask } from "../testing/seed.js";
import { createTestDb } from "../testing/test-db.js";

// A throwaway database (PHX-081): this test used the main one inside a rolled-back transaction,
// which still burned one task id per test run (Postgres never gives sequence values back).
let db: pg.Pool;
let drop: () => Promise<void>;
beforeAll(async () => {
  ({ pool: db, drop } = await createTestDb("seed"));
});
afterAll(() => drop());

it("inserts one PENDING task with goal, input and max_steps, and returns its numeric id", async () => {
  const id = await seedTask(db, "Summarise pricing", { schools: ["A", "B"] });
  const { rows } = await db.query("SELECT * FROM tasks WHERE task_id = $1", [id]);
  expect(typeof id).toBe("number");
  expect(rows[0]).toMatchObject({
    goal: "Summarise pricing", input: { schools: ["A", "B"] }, status: "PENDING",
    max_steps: 200, owner: null, fencing_token: 0,
  });
});
