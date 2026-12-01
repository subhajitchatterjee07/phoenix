import type pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { runSteps } from "../src/interpreter.js";
import type { PlanItem } from "../src/plan.js";
import { inputHash, PermanentError, TaskFailed, type StepContext } from "../src/step.js";
import type { Llm } from "../src/steps.js";
import { createLlm } from "../src/tools/llm.js";
import { buildFakeLlm, DEFAULT_PLAN } from "../testing/fake-llm.js";
import { seedRunningTask } from "../testing/seed.js";
import { createTestDb } from "../testing/test-db.js";

const fake = buildFakeLlm();
let db: pg.Pool;
let drop: () => Promise<void>;
let llm: Llm;
let ctx: StepContext;
const input = { a: "text A", b: "text B", boss: "boss@example.com" };
const sum = (id: string, from: string) => ({ id, type: "llm_summarize", args: { text: from, focus: "fees" } }) as PlanItem;
const plan: PlanItem[] = [sum("s1", "$input.a"), sum("s2", "$input.b"), { id: "report", type: "write_report", args: { from: ["$s1", "$s2"] } },
  { id: "mail", type: "send_email", args: { to: "$input.boss", brief: "$report", guarantee: "AT_LEAST_ONCE" } }];
const run = (p: PlanItem[], deps: Partial<{ llm: Llm }> = {}) => runSteps(ctx, p, { input, results: {} }, { llm, goal: "compare fees", ...deps });
const events = async () => (await db.query("SELECT step_id, step_type, status, input_hash, result_inline FROM events WHERE task_id = $1 ORDER BY step_id", [ctx.taskId])).rows;
const failingOn = (text: string): Llm => ({ chat: (m, c) => (m[1]?.content === text ? Promise.reject(new PermanentError("HTTP 404")) : llm.chat(m, c)) });

beforeAll(async () => {
  ({ pool: db, drop } = await createTestDb("interpreter"));
  llm = createLlm({ baseURL: `${await fake.listen({ port: 0 })}/v1`, apiKey: "k", model: "m", timeoutMs: 5_000 });
});
afterAll(() => Promise.all([fake.close(), drop()]));
beforeEach(async () => {
  ctx = { taskId: await seedRunningTask(db, "compare fees", input), token: 0, nextStepId: 1, signal: new AbortController().signal, maxSteps: 200, db };
});

it("runs each step with its args resolved from the input and earlier results; the email is queued", async () => {
  await run(plan);
  const rows = await events();
  expect(rows.map((r) => r.step_type)).toEqual(["llm_summarize", "llm_summarize", "write_report", "send_email"]);
  // The report's saved fingerprint is of the RESOLVED args: the two summaries' actual text.
  expect(rows[2].input_hash).toBe(inputHash("write_report", { from: [rows[0].result_inline, rows[1].result_inline] }));
  const outbox = (await db.query("SELECT recipient, payload FROM outbox WHERE task_id = $1", [ctx.taskId])).rows;
  expect(outbox).toEqual([{ recipient: "boss@example.com", payload: { subject: "compare fees", body: rows[3].result_inline } }]);
});

it("a summary that fails for good becomes 'not available (reason)' and the plan goes on (D-48)", async () => {
  await run(plan.slice(0, 3), { llm: failingOn("text A") });
  const rows = await events();
  expect(rows.map((r) => r.status)).toEqual(["ERROR", "OK", "OK"]);
  expect(rows[2].input_hash).toBe(inputHash("write_report", { from: ["not available (HTTP 404)", rows[1].result_inline] }));
});

it("fails the task when every report input failed, or a deliverable step fails", async () => {
  const dead: Llm = { chat: () => Promise.reject(new PermanentError("HTTP 404")) };
  await expect(run(plan.slice(0, 3), { llm: dead })).rejects.toThrow(/plan step "report": every input failed/);
  ctx = { ...ctx, nextStepId: 1, taskId: await seedRunningTask(db, "g", input) };
  await expect(run([{ id: "report", type: "write_report", args: { from: ["x"] } }], { llm: dead })).rejects.toThrow(TaskFailed);
});

it("resolved args are checked against the registry: a reference to a missing field fails the task, naming the step", async () => {
  const bad: PlanItem[] = [{ id: "mail", type: "send_email", args: { to: "$input.nobody", brief: "hi", guarantee: "AT_LEAST_ONCE" } }];
  await expect(run(bad)).rejects.toThrow(/plan step "mail" \(send_email\)/);
  expect(await events()).toEqual([]); // nothing ran, nothing paid
});

// PHX-053: loops (the fake planner's default plan: summarise each source, then one report).
const looped = DEFAULT_PLAN as unknown as PlanItem[];
const sources = { sources: ["text A", "text B", "text C"] };
const runLooped = (deps: Partial<{ llm: Llm }> = {}) => runSteps(ctx, looped, { input: sources, results: {} }, { llm, goal: "g", ...deps });
const calls = async () => Object.values((await fake.inject({ url: "/stats" })).json() as Record<string, number>).reduce((a, b) => a + b, 0);

it("a loop runs its body once per element in input order; $summary[*] hands every result to the report", async () => {
  await runLooped();
  const rows = await events();
  expect(rows.map((r) => r.step_type)).toEqual(["llm_summarize", "llm_summarize", "llm_summarize", "write_report"]);
  sources.sources.forEach((text, i) => expect(rows[i].input_hash).toBe(inputHash("llm_summarize", { text, focus: "key facts" })));
  expect(rows[3].input_hash).toBe(inputHash("write_report", { from: rows.slice(0, 3).map((r) => r.result_inline) }));
});

it("a replay of a looped plan (a new worker after a crash) re-pays nothing: the same step ids, saved results", async () => {
  await runLooped();
  await fake.inject({ method: "POST", url: "/reset" });
  ctx = { ...ctx, nextStepId: 1 }; // a new worker replays from the top
  await runLooped();
  expect(await calls()).toBe(0);
  expect(await events()).toHaveLength(4);
});

it("a summary that fails inside the loop degrades in place; the report still gets one entry per source", async () => {
  await runLooped({ llm: failingOn("text B") });
  const rows = await events();
  expect(rows.map((r) => r.status)).toEqual(["OK", "ERROR", "OK", "OK"]);
  expect(rows[3].input_hash).toBe(inputHash("write_report", { from: [rows[0].result_inline, "not available (HTTP 404)", rows[2].result_inline] }));
});

// PHX-076: fetch_page in a plan (the board's "done when").
it("a fetched page's text feeds the next step; a 404 is a permanent failure that degrades (D-52)", async () => {
  const pages = { search: async () => { throw new Error("unused"); }, fetchPage: async (url: string) => {
    if (url.endsWith("/missing")) throw new PermanentError(`fetch_page ${url}: HTTP 404`);
    return "St. Mary's: lunch 40 INR";
  } };
  const plan: PlanItem[] = [
    { id: "page", type: "fetch_page", args: { url: "http://fake-web:9003/st-marys" } },
    { id: "gone", type: "fetch_page", args: { url: "http://fake-web:9003/missing" } },
    { id: "s", type: "llm_summarize", args: { text: "$page", focus: "lunch" } },
    { id: "report", type: "write_report", args: { from: ["$s", "$gone"] } },
  ];
  await runSteps(ctx, plan, { input, results: {} }, { llm, goal: "g", web: pages });
  const rows = await events();
  expect(rows.map((r) => [r.step_type, r.status])).toEqual([["fetch_page", "OK"], ["fetch_page", "ERROR"], ["llm_summarize", "OK"], ["write_report", "OK"]]);
  expect(rows[2].input_hash).toBe(inputHash("llm_summarize", { text: "St. Mary's: lunch 40 INR", focus: "lunch" }));
  expect(rows[3].input_hash).toBe(inputHash("write_report", { from: [rows[2].result_inline, "not available (fetch_page http://fake-web:9003/missing: HTTP 404)"] }));
});

// PHX-058: tool steps in a plan (the board's "done when": a plan with a calculate step runs end to end).
it("calculate per school feeds a number into the report; a refused expression degrades (D-48)", async () => {
  const calls: unknown[] = [];
  const tools = { callTool: async (server: string, tool: string, args: Record<string, unknown>) => {
    calls.push([server, tool, args]);
    if (String(args.expression).includes("__")) throw new PermanentError("mcp phoenix-tools/calculate: not allowed in a calculation");
    return 84000 * 12;
  } };
  const plan: PlanItem[] = [
    { forEach: "$input.schools", as: "school", do: [{ id: "yearly", type: "calculate", args: { expression: "{{school.monthly}} * 12" } }] },
    { id: "bad", type: "calculate", args: { expression: "__import__('os')" } },
    { id: "report", type: "write_report", args: { from: "$yearly[*]" } },
  ];
  await runSteps(ctx, plan, { input: { schools: [{ monthly: 84000 }] }, results: {} }, { llm, goal: "g", mcp: tools });
  const rows = await events();
  expect(calls[0]).toEqual(["phoenix-tools", "calculate", { expression: "84000 * 12" }]);
  expect(rows.map((r) => [r.step_type, r.status])).toEqual([["calculate", "OK"], ["calculate", "ERROR"], ["write_report", "OK"]]);
  expect(rows[2].input_hash).toBe(inputHash("write_report", { from: [1008000] })); // the number itself, not text
});

// D-57: the plan DeepSeek wrote on its first live run: search, then summarise the search RESULT itself.
it("a summary of a search result (an object) runs: it's JSON-encoded for the model and fingerprinted as the object", async () => {
  const found = { query: "ORCL market cap", topUrl: "https://example.com/orcl", results: [{ title: "Oracle", url: "https://example.com/orcl", snippet: "Oracle is worth $560B" }] };
  const tools = { search: async () => found, fetchPage: async () => "unused" };
  const plan: PlanItem[] = [
    { id: "search_orcl", type: "web_search", args: { query: "ORCL market cap" } },
    { id: "sum_orcl", type: "llm_summarize", args: { text: "$search_orcl", focus: "market cap" } },
  ];
  await runSteps(ctx, plan, { input: {}, results: {} }, { llm, goal: "g", web: tools });
  const rows = await events();
  expect(rows.map((r) => [r.step_type, r.status])).toEqual([["web_search", "OK"], ["llm_summarize", "OK"]]);
  expect(rows[1].input_hash).toBe(inputHash("llm_summarize", { text: found, focus: "market cap" }));
});
