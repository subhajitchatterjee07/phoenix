import type pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { loadEvent } from "../src/queries.js";
import { TaskFailed, type StepContext } from "../src/step.js";
import { RUNNERS, type Llm } from "../src/steps.js";
import { createLlm } from "../src/tools/llm.js";
import { buildFakeLlm } from "../testing/fake-llm.js";
import { seedRunningTask } from "../testing/seed.js";
import { createTestDb } from "../testing/test-db.js";

const fake = buildFakeLlm();
let db: pg.Pool;
let drop: () => Promise<void>;
let deps: { llm: Llm; goal: string };
let ctx: StepContext;

beforeAll(async () => {
  ({ pool: db, drop } = await createTestDb("steps"));
  deps = { goal: "compare fees", llm: createLlm({ baseURL: `${await fake.listen({ port: 0 })}/v1`, apiKey: "k", model: "m", timeoutMs: 5_000 }) };
});
afterAll(() => Promise.all([fake.close(), drop()]));
beforeEach(async () => {
  ctx = { taskId: await seedRunningTask(db, "g"), token: 0, nextStepId: 1, signal: new AbortController().signal, maxSteps: 200, db };
});

it("each LLM runner is a saved step of its own type, with the args it was given", async () => {
  expect(await RUNNERS.llm_summarize(ctx, { text: "page", focus: "fees" }, deps)).toMatchObject({ ok: true, value: expect.stringMatching(/^fake answer /) });
  await RUNNERS.write_report(ctx, { from: ["s1", "s2"] }, deps);
  expect(await loadEvent(ctx.taskId, 1, db)).toMatchObject({ stepType: "llm_summarize", status: "OK" });
  expect(await loadEvent(ctx.taskId, 2, db)).toMatchObject({ stepType: "write_report", status: "OK" });
});

it("send_email queues its outbox row with the event (§5.5): recipient, guarantee, subject = goal", async () => {
  const sent = await RUNNERS.send_email(ctx, { to: "boss@example.com", brief: "the report", guarantee: "AT_MOST_ONCE" }, deps);
  const { rows } = await db.query("SELECT recipient, guarantee, payload FROM outbox WHERE task_id = $1", [ctx.taskId]);
  expect(rows).toEqual([{ recipient: "boss@example.com", guarantee: "AT_MOST_ONCE", payload: { subject: "compare fees", body: sent.ok && sent.value } }]);
});

it("request_approval: APPROVED returns the decision; REJECTED fails the task", async () => {
  const decide = (decision: string) =>
    db.query("INSERT INTO decisions (task_id, step_id, decision, decided_by, comment) VALUES ($1, 1, $2, 'alice', 'no')", [ctx.taskId, decision]);
  await decide("APPROVED");
  expect(await RUNNERS.request_approval(ctx, { report: "r" }, deps)).toMatchObject({ ok: true, value: { decision: "APPROVED" } });
  ctx = { ...ctx, nextStepId: 1, taskId: await seedRunningTask(db, "g") };
  await decide("REJECTED");
  await expect(RUNNERS.request_approval(ctx, { report: "r" }, deps)).rejects.toThrow(new TaskFailed("rejected by alice: no"));
});
