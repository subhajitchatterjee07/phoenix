import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { buildApi } from "../src/api.js";
import { actionsFor, createCli, menuKey } from "../src/cli.js";
import { saveEvent } from "../src/queries.js";
import { createTestDb } from "../testing/test-db.js";

// PHX-078: the terminal REPL against the real API on a throwaway database. No worker and no LLM:
// each test plays the worker by writing steps and statuses straight into the database.
let db: pg.Pool;
let drop: () => Promise<void>;
const api = buildApi();
let url = "";
let lines: string[] = [];
let answers: string[] = [];
const cli = () => createCli(url, { out: (l) => lines.push(l), ask: async (q) => (lines.push(q), answers.shift() ?? "") }, 10);
const printed = () => lines.join("\n");
const until = async (check: () => boolean) => expect.poll(check, { timeout: 5_000, interval: 10 }).toBe(true);
const latestTask = async () => (await db.query("SELECT task_id, status, input FROM tasks ORDER BY task_id DESC LIMIT 1")).rows[0];
async function step(taskId: number, stepId: number, stepType: string, result: unknown) {
  await db.query("UPDATE tasks SET status = 'RUNNING', owner = 'test', lease_expires_at = now() + interval '1 hour' WHERE task_id = $1 AND status <> 'RUNNING'", [taskId]);
  await saveEvent({ taskId, stepId, stepType, inputHash: "h", status: "OK", result, error: null, attempts: 1, tokens: 7, fencingToken: 0 }, db);
}
const setStatus = (taskId: number, status: string) => db.query("UPDATE tasks SET status = $2, owner = NULL, lease_expires_at = NULL WHERE task_id = $1", [taskId, status]);
const PLAN = [{ forEach: "$input.sources", as: "s", do: [{ id: "summary", type: "llm_summarize", args: {} }] }, { id: "report", type: "write_report", args: {} }];

beforeAll(async () => {
  let pool: pg.Pool;
  ({ pool, drop } = await createTestDb("cli"));
  db = pool;
  const app = buildApi(db);
  url = await app.listen({ host: "127.0.0.1", port: 0 });
  afterAll(() => app.close());
});
afterAll(() => Promise.all([api.close(), drop()]));
beforeEach(() => {
  lines = [];
  answers = [];
});

it("a typed goal runs as a task: attached files become its sources; the plan, each step and the full report are printed", async () => {
  const file = join(tmpdir(), "phoenix-cli-nvda.txt");
  writeFileSync(file, "DUMMY: NVIDIA market cap $3.675T");
  const c = cli();
  await c.handle(`/attach ${file}`);
  const running = c.handle("Compare these valuations");
  await until(() => printed().includes("planning…"));
  const task = await latestTask();
  expect(task.input).toEqual({ sources: ["DUMMY: NVIDIA market cap $3.675T"] });
  await step(task.task_id, 1, "make_plan", PLAN);
  await step(task.task_id, 2, "llm_summarize", "NVIDIA is worth $3.675T");
  await step(task.task_id, 3, "write_report", "## Valuations\nNVIDIA leads at $3.675T, a long report line that is printed in full.");
  await setStatus(task.task_id, "DONE");
  await running;
  expect(printed()).toContain("✓ 1 plan: for each of $input.sources: [summary (llm_summarize)] → report (write_report)");
  expect(printed()).toContain("✓ 2 llm_summarize    NVIDIA is worth $3.675T  (7 tok)");
  expect(printed()).toContain("✓ DONE · 3 steps");
  expect(printed()).toContain("══ Report ══\n## Valuations\nNVIDIA leads at $3.675T, a long report line that is printed in full.");
  const stop = new AbortController();
  const second = c.handle("a second goal, no files", stop.signal);
  await until(() => printed().split("planning…").length === 3);
  stop.abort(); // nothing will run it: stop watching, as Ctrl-C would
  await second;
  expect((await latestTask()).input).toEqual({}); // attachments go with one goal only
}, 15_000);

it("an approval is answered inline: y approves the waiting step and the task goes on; Enter leaves it waiting", async () => {
  const c = cli();
  const running = c.handle("Report, then ask me");
  await until(() => printed().includes("planning…"));
  const id = (await latestTask()).task_id;
  await step(id, 1, "make_plan", PLAN);
  await step(id, 2, "write_report", "the report to approve");
  await setStatus(id, "WAITING_APPROVAL");
  answers = ["y"];
  await until(() => printed().includes("approved (step 3)"));
  expect((await db.query("SELECT step_id, decision FROM decisions WHERE task_id = $1", [id])).rows).toEqual([{ step_id: 3, decision: "APPROVED" }]);
  expect(printed()).toContain("══ Report ══\nthe report to approve"); // shown before the question
  await setStatus(id, "DONE");
  await running;

  lines = [];
  const later = c.handle("Another one");
  await until(() => printed().includes("planning…"));
  const id2 = (await latestTask()).task_id;
  await step(id2, 1, "make_plan", PLAN);
  await setStatus(id2, "WAITING_APPROVAL");
  await later; // answers is empty: Enter
  expect(printed()).toContain(`left waiting for approval: /approve ${id2}`);
  expect((await db.query("SELECT count(*)::int AS n FROM decisions WHERE task_id = $1", [id2])).rows[0].n).toBe(0);
}, 15_000);

it("Ctrl-C stops watching, not the task: it stays RUNNING", async () => {
  const stop = new AbortController();
  const running = cli().handle("A long task", stop.signal);
  await until(() => printed().includes("planning…"));
  const id = (await latestTask()).task_id;
  await step(id, 1, "make_plan", PLAN);
  stop.abort();
  await running;
  expect(printed()).toContain(`stopped watching; task ${id} keeps running`);
  expect((await latestTask()).status).toBe("RUNNING");
});

it("/list shows recent tasks newest first; /show prints a task's steps; GET /tasks checks its limit", async () => {
  const c = cli();
  const newest = (await latestTask()).task_id;
  await c.handle("/list");
  expect(lines[0]).toMatch(new RegExp(`^\\s+${newest}\\s`));
  lines = [];
  await c.handle(`/show ${newest}`);
  expect(printed()).toMatch(new RegExp(`task ${newest} · RUNNING`));
  expect((await fetch(`${url}/tasks?limit=0`)).status).toBe(400);
});

it("a stack that isn't up gets a plain-English hint, and the REPL keeps going", async () => {
  const c = createCli("http://127.0.0.1:1", { out: (l) => lines.push(l), ask: async () => "" });
  expect(await c.handle("/list")).toBe(true);
  expect(printed()).toContain("can't reach the API at http://127.0.0.1:1 (is the stack up? docker compose up -d)");
});

it("/cancel stops a task; watching it shows CANCELLED with the /resume hint", async () => {
  const c = cli();
  const stop = new AbortController();
  const running = c.handle("cancel me", stop.signal);
  await until(() => printed().includes("planning…"));
  const id = (await latestTask()).task_id;
  await c.handle(`/cancel ${id}`);
  await running;
  expect(printed()).toContain(`cancelled task ${id}`);
  expect(printed()).toContain(`✗ CANCELLED: cancelled by`);
  expect(printed()).toContain(`(/resume ${id} to continue)`);
});

// PHX-082: the arrow-key picker.
it("menu keys: ↑/↓ and k/j move and wrap around; Enter picks; Esc, q and Ctrl-C cancel; other keys do nothing", () => {
  expect([menuKey(0, { name: "down" }, 3), menuKey(2, { name: "down" }, 3), menuKey(0, { name: "up" }, 3), menuKey(1, { name: "k" }, 3), menuKey(1, { name: "j" }, 3)]).toEqual([1, 0, 2, 0, 2]);
  expect([menuKey(1, { name: "return" }, 3), menuKey(1, { name: "escape" }, 3), menuKey(1, { name: "q" }, 3), menuKey(1, { name: "c", ctrl: true }, 3)]).toEqual(["pick", "cancel", "cancel", "cancel"]);
  expect(menuKey(1, { name: "x" }, 3)).toBe(1);
});

it("each status offers only the actions it allows", () => {
  const cmds = (status: string) => actionsFor(status).map(([, c]) => c);
  expect(cmds("FAILED")).toEqual(["/show", "/resume"]);
  expect(cmds("CANCELLED")).toEqual(["/show", "/resume"]);
  expect(cmds("RUNNING")).toEqual(["/show", "/watch", "/cancel"]);
  expect(cmds("WAITING_APPROVAL")).toEqual(["/show", "/approve", "/reject", "/cancel"]);
  expect(cmds("DONE")).toEqual(["/show"]);
});

it("/list in a terminal: pick a task, then an action, and that command runs (here: resume a failed task)", async () => {
  const id = (await latestTask()).task_id;
  await db.query("UPDATE tasks SET status = 'FAILED', failure_reason = 'TaskFailed: x' WHERE task_id = $1", [id]);
  const menus: { title: string; options: string[] }[] = [];
  const picks = [0, 1]; // the newest task, then its second action: "Resume it"
  const stop = new AbortController();
  const c = createCli(url, { out: (l) => lines.push(l), ask: async () => "", choose: async (title, options) => (menus.push({ title, options }), picks.shift() ?? null) }, 10);
  const running = c.handle("/list", stop.signal);
  await until(() => printed().includes(`task ${id} resumed`));
  stop.abort(); // no worker here: stop watching
  await running;
  expect(menus[0]!.options[0]).toMatch(new RegExp(`^\\s*${id}\\s+FAILED`));
  expect(menus[1]).toEqual({ title: `Task ${id} (FAILED): what now?`, options: ["Show its steps and report", "Resume it (saved steps aren't redone)"] });
  expect((await latestTask()).status).toBe("PENDING");
  lines = [];
  let shown = 0;
  await createCli(url, { out: (l) => lines.push(l), ask: async () => "", choose: async () => (shown++, null) }).handle("/list");
  expect(shown).toBe(1); // Esc on the task menu: no action menu, nothing run, back to the prompt
  expect(lines).toEqual([]);
});
