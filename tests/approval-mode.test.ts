import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runSteps } from "../src/interpreter.js";
import type { PlanItem } from "../src/plan.js";
import { PLANNER_MARKER } from "../src/planner.js";
import { decide, type Decision } from "../src/queries.js";
import { Suspend, type StepContext } from "../src/step.js";
import { GATED, runTaskV2 } from "../src/workflow-v2.js";
import { seedRunningTask } from "../testing/seed.js";
import { createTestDb } from "../testing/test-db.js";

// PHX-085: approval mode, driven the way a worker and a person would: run until it parks, decide
// with the real decide() query, run again (a replay: saved steps return, nothing is re-asked).
let db: pg.Pool;
let drop: () => Promise<void>;
beforeAll(async () => ({ pool: db, drop } = await createTestDb("approvalmode")));
afterAll(() => drop());

const ctx = (taskId: number): StepContext => ({ taskId, token: 0, nextStepId: 1, signal: new AbortController().signal, maxSteps: 200, db });
const row = async (id: number) => (await db.query("SELECT status, failure_reason, waiting_for FROM tasks WHERE task_id = $1", [id])).rows[0];
const events = async (id: number) => (await db.query("SELECT step_type, result_inline AS result FROM events WHERE task_id = $1 ORDER BY step_id", [id])).rows;
/** A person decides on the step the task waits at (max step + 1), then a worker claims it again. */
async function answer(id: number, decision: Decision["decision"], comment: string | null = null) {
  const step = (await db.query("SELECT coalesce(max(step_id), 0) + 1 AS n FROM events WHERE task_id = $1", [id])).rows[0].n;
  const status = await decide(id, step, { decision, decidedBy: "bob", comment }, db);
  if (status === "PENDING") await db.query("UPDATE tasks SET status = 'RUNNING', owner = 'w', lease_expires_at = now() + interval '1 hour' WHERE task_id = $1", [id]);
  return status;
}
const parks = (run: Promise<unknown>) => expect(run).rejects.toBeInstanceOf(Suspend);

/** Plans in order for planner calls; every other call (a summary, a report) gets "text". */
function scriptedLlm(...plans: PlanItem[][]) {
  const planner: { role: string; content: string }[][] = [];
  return {
    planner,
    chat: async (messages: { role: string; content: string }[]) => {
      if (!messages[0]!.content.startsWith(PLANNER_MARKER)) return { content: "text", tokens: 1 };
      planner.push(messages);
      return { content: JSON.stringify(plans[planner.length - 1]), tokens: 10 };
    },
  };
}
const summarise = (id: string, text: string): PlanItem => ({ id, type: "llm_summarize", args: { text, focus: "f" } });

it("plan review: changes are re-planned from the feedback, then approved, and the task runs; the planner is asked twice in all", async () => {
  const id = await seedRunningTask(db, "compare A and B");
  const llm = scriptedLlm([summarise("a", "A only")], [summarise("a", "A"), summarise("b", "B")]);
  const run = () => runTaskV2(ctx(id), { taskId: id, goal: "compare A and B", input: {}, mode: "approve" }, llm as never);

  await parks(run());
  expect(await row(id)).toMatchObject({ status: "WAITING_APPROVAL", waiting_for: { kind: "plan", plan: [summarise("a", "A only")] } });
  expect(await answer(id, "CHANGES", "add B")).toBe("PENDING");

  await parks(run()); // replay: plan 1 and the CHANGES come from events; plan 2 is new
  const [mine, theirs] = llm.planner[1]!.slice(-2);
  // The old plan is shown to the model as its own previous answer (as data: read back from jsonb,
  // its keys come in Postgres's order; fingerprints use canonical JSON, so that doesn't matter).
  expect(mine!.role).toBe("assistant");
  expect(JSON.parse(mine!.content)).toEqual([summarise("a", "A only")]);
  expect(theirs).toEqual({ role: "user", content: "The reviewer wants changes: add B. Return the revised plan, JSON only." });
  expect((await row(id)).waiting_for).toEqual({ kind: "plan", plan: [summarise("a", "A"), summarise("b", "B")] });
  await answer(id, "APPROVED");

  expect(await run()).toBe("text");
  expect((await events(id)).map((e) => e.step_type)).toEqual(["make_plan", "request_approval", "make_plan", "request_approval", "llm_summarize", "llm_summarize"]);
  expect((await events(id))[1].result).toMatchObject({ decision: "CHANGES", comment: "add B", about: { kind: "plan" } });
  expect(llm.planner).toHaveLength(2); // never re-asked on replay
});

it("plan review: a rejected plan fails the task, naming who rejected it", async () => {
  const id = await seedRunningTask(db, "g");
  await parks(runTaskV2(ctx(id), { taskId: id, goal: "g", input: {}, mode: "approve" }, scriptedLlm([summarise("a", "x")]) as never));
  expect(await answer(id, "REJECTED", "not this")).toBe("FAILED");
  expect(await row(id)).toMatchObject({ status: "FAILED", failure_reason: "rejected by bob: not this", waiting_for: null });
});

it("step gates: a denied search is SKIPPED and the task goes on (not FAILED); an approved one runs; CHANGES isn't accepted on a step", async () => {
  const id = await seedRunningTask(db, "g");
  const searched: string[] = [];
  const web = { search: async (query: string) => (searched.push(query), { query, results: [], topUrl: "https://x" }), fetchPage: async () => "" };
  const plan: PlanItem[] = [
    { id: "a", type: "web_search", args: { query: "A" } },
    { id: "b", type: "web_search", args: { query: "B" } },
    { id: "report", type: "write_report", args: { from: ["$a", "$b"] } },
  ];
  const results: Record<string, unknown> = {};
  const run = () => runSteps(ctx(id), plan, { input: {}, results }, { llm: scriptedLlm() as never, goal: "g", web, gate: GATED });

  await parks(run());
  expect((await row(id)).waiting_for).toEqual({ kind: "step", stepType: "web_search", args: { query: "A" } });
  expect(await answer(id, "CHANGES", "search C")).toBeNull(); // only a plan can be revised: 409 at the API
  expect(await answer(id, "REJECTED")).toBe("PENDING"); // a denied step doesn't fail the task
  expect((await row(id)).failure_reason).toBeNull();

  await parks(run());
  await answer(id, "APPROVED");
  await run();
  expect(searched).toEqual(["B"]); // A never ran
  expect(results.a).toBe("not available (skipped by bob)");
  const saved = await events(id);
  expect(saved.map((e) => e.step_type)).toEqual(["request_approval", "request_approval", "web_search", "write_report"]);
  expect(saved[0].result).toMatchObject({ decision: "REJECTED", about: { kind: "step", stepType: "web_search", args: { query: "A" } } });
});

it("auto mode (the API's default) asks nothing: no plan review, and even an email (a gated step) just runs", async () => {
  const id = await seedRunningTask(db, "g");
  const plan: PlanItem[] = [summarise("a", "x"), { id: "mail", type: "send_email", args: { to: "boss@example.com", brief: "$a", guarantee: "AT_MOST_ONCE" } }];
  await runTaskV2(ctx(id), { taskId: id, goal: "g", input: {}, mode: "auto" }, scriptedLlm(plan) as never);
  expect((await events(id)).map((e) => e.step_type)).toEqual(["make_plan", "llm_summarize", "send_email"]);
});
