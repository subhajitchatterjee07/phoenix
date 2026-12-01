import { render } from "ink-testing-library";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";
import type { Api, Step, Task } from "../src/client.js";
import { App } from "../src/tui.js";

// PHX-083: the TUI against a fake API (no server, no LLM). Keys are typed as a user would type them.
const KEY = { enter: "\r", down: "\u001B[B", escape: "\u001B", ctrlT: "\u0014", shiftTab: "\u001B[Z" };
type Fake = { tasks: Task[]; steps: Record<number, Step[]>; calls: string[] };
function fakeApi(f: Fake): Api {
  const find = (id: number) => f.tasks.find((t) => t.taskId === id)!;
  return {
    base: "http://fake",
    list: async () => [...f.tasks].reverse(),
    task: async (id) => (f.calls.push(`task ${id}`), { ...find(id) }),
    steps: async (id) => f.steps[id] ?? [],
    create: async (goal, input, mode) => {
      const taskId = f.tasks.length + 1;
      f.tasks.push({ taskId, goal, status: "PENDING", failureReason: null, tokensUsed: 0 });
      f.calls.push(`create ${goal} ${JSON.stringify(input)} ${mode}`);
      return { taskId };
    },
    revise: async (id, comment, by) => (f.calls.push(`revise ${id} ${comment} ${by}`), 3),
    decide: async (id, approve, by) => (f.calls.push(`decide ${id} ${approve} ${by}`), 9),
    cancel: async (id, by) => f.calls.push(`cancel ${id} ${by}`),
    resume: async (id) => f.calls.push(`resume ${id}`),
    replan: async (id) => {
      const old = find(id);
      const taskId = f.tasks.length + 1;
      f.tasks.push({ ...old, taskId, status: "RUNNING", failureReason: null });
      f.calls.push(`replan ${id}`);
      return { taskId };
    },
  };
}
const step = (stepId: number, stepType: string, result: unknown, status = "OK"): Step => ({ stepId, stepType, status, result, error: status === "OK" ? null : String(result), tokens: 5 });
let app: ReturnType<typeof render> | undefined;
afterEach(() => app?.unmount());
const all = () => app!.lastFrame() ?? ""; // in tests Ink renders the permanent (Static) lines into every frame
const until = (check: () => boolean) => expect.poll(check, { timeout: 3_000, interval: 10 }).toBe(true);
// One chunk per call, as a paste or a single keypress arrives. (Characters written faster than one
// render overwrite each other in ink-text-input: no human types that fast, and a paste is one chunk.)
const type = async (text: string) => {
  app!.stdin.write(text);
  await sleep(30);
};

it("a typed goal runs: its steps print once as readable lines, then the full report and 'done'", async () => {
  const f: Fake = { tasks: [], steps: {}, calls: [] };
  app = render(<App api={fakeApi(f)} by="me" pollMs={10} />);
  await sleep(50);
  await type("Compare ORCL and NVIDIA");
  await type(KEY.enter);
  await until(() => f.calls.some((c) => c.startsWith("create Compare ORCL and NVIDIA {}")));
  f.tasks[0]!.status = "RUNNING";
  f.steps[1] = [step(1, "make_plan", [{ id: "s", type: "web_search" }, { id: "report", type: "write_report" }]), step(2, "web_search", { query: "ORCL market cap", topUrl: "https://x.com/orcl", results: [] })];
  await until(() => all().includes("working on step 3"));
  f.steps[1]!.push(step(3, "write_report", "## Valuations\nOracle: $560B"));
  Object.assign(f.tasks[0]!, { status: "DONE", tokensUsed: 4210 });
  await until(() => all().includes("done · 3 steps · 4,210 tokens"));
  const out = all();
  expect(out).toContain("› Compare ORCL and NVIDIA");
  expect(out).toContain("✓ plan       s (web_search) → report (write_report)");
  expect(out).toContain("✓ search     ORCL market cap → https://x.com/orcl"); // not raw JSON
  expect(out).toContain("## Valuations\nOracle: $560B");
  expect(out.split("✓ search ").length - 1).toBe(1); // printed once although polled many times: no pile-up
});

it("ctrl-t opens your tasks; ↓ and Enter pick one; its action menu fits its status; Resume calls the API", async () => {
  const f: Fake = { tasks: [
    { taskId: 1, goal: "old failed one", status: "FAILED", failureReason: "x", tokensUsed: 9 },
    { taskId: 2, goal: "newest done one", status: "DONE", failureReason: null, tokensUsed: 9 },
  ], steps: {}, calls: [] };
  app = render(<App api={fakeApi(f)} by="me" pollMs={10} />);
  await sleep(50);
  await type(KEY.ctrlT);
  await until(() => app!.lastFrame()!.includes("Your tasks"));
  expect(app.lastFrame()).toMatch(/❯\s+2\s+DONE\s+newest done one/); // newest first
  await type(KEY.down);
  await type(KEY.enter);
  await until(() => app!.lastFrame()!.includes("Task 1 (FAILED): what now?"));
  expect(app.lastFrame()).toContain("Resume it (saved steps aren't redone)");
  await type(KEY.down);
  await type(KEY.enter);
  await until(() => f.calls.includes("resume 1"));
  expect(app.lastFrame()).not.toContain("what now?"); // the overlay is gone
  expect(app.lastFrame()).toContain("ask Phoenix anything…"); // ctrl-t didn't leave a "t" in the input box
  // ...not even for one frame: a "t" that's visible, even briefly, can be submitted as a goal by an Enter.
  expect(app.frames.some((frame) => /│ › t\s/.test(frame))).toBe(false);
});

it("a task waiting for approval: y approves it (the input box doesn't swallow the key)", async () => {
  const f: Fake = { tasks: [{ taskId: 1, goal: "report then ask", status: "WAITING_APPROVAL", failureReason: null, tokensUsed: 9 }], steps: { 1: [step(1, "write_report", "the report")] }, calls: [] };
  app = render(<App api={fakeApi(f)} by="me" pollMs={10} />);
  await sleep(50);
  await type("/show 1");
  await type(KEY.enter);
  await until(() => app!.lastFrame()!.includes("Approve the report above"));
  await type("y");
  await until(() => f.calls.includes("decide 1 true me"));
  expect(all()).toContain("approved (step 9)");
  expect(all()).not.toMatch(/│ › y\s/); // the y went to the approval, not into the input box
});

it("esc stops watching (no more polling) but doesn't cancel the task", async () => {
  const f: Fake = { tasks: [{ taskId: 1, goal: "long", status: "RUNNING", failureReason: null, tokensUsed: 0 }], steps: {}, calls: [] };
  app = render(<App api={fakeApi(f)} by="me" pollMs={10} />);
  await sleep(50);
  await type("/watch 1");
  await type(KEY.enter);
  await until(() => all().includes("planning…"));
  await type(KEY.escape);
  await until(() => all().includes("stopped watching task 1"));
  const polls = f.calls.length;
  await sleep(100);
  expect(f.calls.length).toBe(polls);
  expect(f.calls.some((c) => c.startsWith("cancel"))).toBe(false);
});

it("a task whose plan was rejected isn't offered Resume (it would replay the same plan); 'Run it again' makes a new task and follows it", async () => {
  const f: Fake = { tasks: [{ taskId: 1, goal: "top 10 in India", status: "FAILED", failureReason: 'TaskFailed: invalid plan: plan[0].forEach: must be "$input.<a list>"', tokensUsed: 9 }], steps: {}, calls: [] };
  app = render(<App api={fakeApi(f)} by="me" pollMs={10} />);
  await sleep(50);
  await type("/show 1");
  await type(KEY.enter);
  const flat = () => all().replace(/\s+/g, " "); // the long line wraps in a 100-column terminal
  await until(() => flat().includes("its plan was rejected: /replan 1 runs it again, planned afresh"));
  expect(flat()).not.toContain("/resume 1");
  await type(KEY.ctrlT);
  await until(() => app!.lastFrame()!.includes("Your tasks")); // the list loads over the API: wait before Enter
  await type(KEY.enter);
  await until(() => app!.lastFrame()!.includes("what now?"));
  expect(app.lastFrame()).not.toContain("Resume it");
  await type(KEY.down);
  await type(KEY.enter); // "Run it again as a new task"
  await until(() => f.calls.includes("replan 1"));
  await until(() => flat().includes("running task 1 again as task 2, planned afresh"));
  await until(() => f.calls.includes("task 2")); // and it follows the new task
});

// PHX-085: approval mode in the app.
it("new tasks start in approval mode; shift-tab switches to auto, shown in the status line and sent with the next task", async () => {
  const f: Fake = { tasks: [], steps: {}, calls: [] };
  app = render(<App api={fakeApi(f)} by="me" pollMs={10} />);
  await sleep(50);
  expect(all()).toContain("approval mode (shift-tab)");
  await type("first");
  await type(KEY.enter);
  await until(() => f.calls.includes("create first {} approve"));
  await type(KEY.escape);
  await type(KEY.shiftTab);
  await until(() => all().includes("auto mode (shift-tab)"));
  await type("second");
  await type(KEY.enter);
  await until(() => f.calls.includes("create second {} auto"));
});

it("plan review: the plan is listed; c asks what to change and sends it; y approves; watching goes on without reprinting", async () => {
  const plan = [{ id: "s", type: "web_search", args: { query: "ORCL market cap" } }, { id: "r", type: "write_report", args: { from: ["$s"] } }];
  const f: Fake = { tasks: [{ taskId: 1, goal: "compare", status: "WAITING_APPROVAL", failureReason: null, tokensUsed: 9, waitingFor: { kind: "plan", plan } }], steps: { 1: [step(1, "make_plan", plan)] }, calls: [] };
  app = render(<App api={fakeApi(f)} by="me" pollMs={10} />);
  await sleep(50);
  await type("/show 1");
  await type(KEY.enter);
  await until(() => all().includes("Run this plan?"));
  expect(all()).toMatch(/1\. search\s+ORCL market cap/);
  expect(all()).toMatch(/2\. report\s+from s\s+│/); // its sources by name, not raw JSON
  await type("c");
  await until(() => all().includes("What should change?"));
  await type("add Infosys");
  await type(KEY.enter);
  await until(() => f.calls.includes("revise 1 add Infosys me"));
  await type("y");
  await until(() => f.calls.includes("decide 1 true me"));
  await sleep(60);
  expect(all().split("› compare").length - 1).toBe(1); // approving the task you watch doesn't print it all again
});

it("step gate: 'Run search …?' — n skips it; a skipped step shows as skipped, an approved gate adds no line", async () => {
  const f: Fake = { tasks: [{ taskId: 1, goal: "g", status: "WAITING_APPROVAL", failureReason: null, tokensUsed: 9, waitingFor: { kind: "step", stepType: "web_search", args: { query: "ORCL market cap" } } }], steps: { 1: [
    step(1, "request_approval", { decision: "REJECTED", decidedBy: "bob", comment: null, about: { kind: "step", stepType: "web_search", args: { query: "A" } } }),
    step(2, "request_approval", { decision: "APPROVED", decidedBy: "bob", comment: null, about: { kind: "step", stepType: "web_search", args: { query: "B" } } }),
    step(3, "web_search", { query: "B", topUrl: "https://b", results: [] }),
  ] }, calls: [] };
  app = render(<App api={fakeApi(f)} by="me" pollMs={10} />);
  await sleep(50);
  await type("/show 1");
  await type(KEY.enter);
  await until(() => all().includes("Run search ORCL market cap?"));
  expect(all()).toContain("⤼ skipped    search A  (by bob)");
  expect(all()).not.toMatch(/approval\s+APPROVED/); // the approved gate is silent: its step follows
  expect(all()).toContain("✓ search     B → https://b");
  await type("n");
  await until(() => f.calls.includes("decide 1 false me"));
});
