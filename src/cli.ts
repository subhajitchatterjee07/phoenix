import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

// PHX-078: Phoenix in the terminal. A chat-style REPL over the REST API (a client, like curl:
// it never touches Postgres). Type a goal and watch the plan and each step as it's saved; answer
// approvals inline. Ctrl-C only stops watching: the task keeps running on the workers.
// choose: an arrow-key menu (PHX-082), only when stdin is a terminal; it returns the picked index, or null.
type Io = { out: (line: string) => void; ask: (question: string) => Promise<string>; choose?: (title: string, options: string[]) => Promise<number | null> };
type Key = { name?: string; ctrl?: boolean };
type Task = { taskId: number; goal: string; status: string; failureReason: string | null; tokensUsed: number };
type Step = { stepId: number; stepType: string; status: string; result: unknown; error: string | null; tokens: number };
type PlanItem = { id?: string; type?: string; forEach?: string; do?: PlanItem[] };

const HELP = `Type a goal to run it as a task. Commands:
  /attach <file> [more files]   send these files as the sources of your next goal
  /list                         recent tasks: pick one with ↑/↓ and Enter, then choose what to do
  /show <id>                    a task's steps and report
  /watch <id>                   follow a running task
  /approve <id>  /reject <id>   decide a task waiting for approval
  /cancel <id>                  stop a task (its worker lets go within a heartbeat)
  /resume <id>                  run a cancelled or failed task again: saved steps aren't redone
  /help  /quit`;

/** One key in a menu of `count` options: the new index, "pick" or "cancel". ↑/↓ (and k/j) wrap around. */
export function menuKey(index: number, key: Key, count: number): number | "pick" | "cancel" {
  if (key.name === "up" || key.name === "k") return (index - 1 + count) % count;
  if (key.name === "down" || key.name === "j") return (index + 1) % count;
  if (key.name === "return" || key.name === "enter") return "pick";
  if (key.name === "escape" || key.name === "q" || (key.ctrl && key.name === "c")) return "cancel";
  return index;
}

/** What a task in this status can do next: [menu label, the command it runs]. */
export function actionsFor(status: string): [string, string][] {
  const show: [string, string] = ["Show its steps and report", "/show"];
  if (status === "FAILED" || status === "CANCELLED") return [show, ["Resume it (saved steps aren't redone)", "/resume"]];
  if (status === "WAITING_APPROVAL") return [show, ["Approve", "/approve"], ["Reject", "/reject"], ["Cancel it", "/cancel"]];
  if (status === "RUNNING" || status === "PENDING") return [show, ["Watch it", "/watch"], ["Cancel it", "/cancel"]];
  return [show];
}

const oneLine = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v)).replace(/\s+/g, " ");
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const planText = (items: PlanItem[]): string =>
  items.map((i) => (i.forEach ? `for each of ${i.forEach}: [${planText(i.do ?? [])}]` : `${i.id} (${i.type})`)).join(" → ");

export function stepLine(s: Step): string {
  if (s.stepType === "make_plan" && s.status === "OK") return `  ✓ 1 plan: ${planText(s.result as PlanItem[])}`;
  if (s.stepType === "request_approval" && s.status === "OK") {
    const d = s.result as { decision: string; decidedBy: string };
    return `  ✓ ${s.stepId} request_approval ${d.decision} by ${d.decidedBy}`;
  }
  const mark = s.status === "OK" ? "✓" : "✗";
  const text = cut(oneLine(s.status === "OK" ? s.result : s.error), 70);
  return `  ${mark} ${s.stepId} ${s.stepType.padEnd(16)} ${text}${s.tokens ? `  (${s.tokens} tok)` : ""}`;
}

/** The last report the task wrote, in full (what the user came for). */
const report = (steps: Step[]) => steps.filter((s) => s.stepType === "write_report" && s.status === "OK").at(-1)?.result;

export function createCli(api: string, io: Io, pollMs = 1_000) {
  let attached: string[] = []; // file contents, sent as input.sources with the next goal

  async function call<T>(path: string, body?: unknown): Promise<T> {
    const init = body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
    const res = await fetch(`${api}${path}`, init);
    const json = (await res.json()) as T & { error?: string };
    if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
    return json;
  }

  const printReport = (steps: Step[]) => {
    const r = report(steps);
    if (r !== undefined) io.out(`\n══ Report ══\n${typeof r === "string" ? r : JSON.stringify(r, null, 2)}\n`);
  };

  /** The approval step is the one after the last saved step (the same rule decide() uses). */
  async function decideTask(id: number, approve: boolean) {
    const steps = await call<Step[]>(`/tasks/${id}/steps`);
    const step = (steps.at(-1)?.stepId ?? 0) + 1;
    await call(`/tasks/${id}/steps/${step}/${approve ? "approve" : "reject"}`, { decidedBy: userInfo().username });
    io.out(`  ${approve ? "approved" : "rejected"} (step ${step})`);
  }

  async function watch(id: number, signal: AbortSignal) {
    let shown = 0;
    for (;;) {
      const task = await call<Task>(`/tasks/${id}`); // the task first: when it says DONE, every step is already saved
      const steps = await call<Step[]>(`/tasks/${id}/steps`);
      for (const s of steps.slice(shown)) io.out(stepLine(s));
      shown = steps.length;
      if (task.status === "DONE") {
        io.out(`  ✓ DONE · ${steps.length} steps · ${task.tokensUsed} tokens`);
        return printReport(steps);
      }
      if (task.status === "FAILED" || task.status === "CANCELLED") return io.out(`  ✗ ${task.status}: ${task.failureReason} (/resume ${id} to continue)`);
      if (task.status === "WAITING_APPROVAL") {
        printReport(steps);
        const answer = (await io.ask("  ? approve and continue? [y = approve / n = reject / Enter = decide later] ")).trim().toLowerCase();
        if (answer !== "y" && answer !== "n") return io.out(`  left waiting for approval: /approve ${id} or /reject ${id} later`);
        await decideTask(id, answer === "y");
        continue;
      }
      try {
        await sleep(pollMs, undefined, { signal });
      } catch {
        return io.out(`  stopped watching; task ${id} keeps running (/watch ${id} or /show ${id})`);
      }
    }
  }

  /** One line typed by the user. Returns false to quit. */
  async function handle(line: string, signal: AbortSignal = new AbortController().signal): Promise<boolean> {
    const [cmd = "", ...args] = line.trim().split(/\s+/);
    const id = Number(args[0]);
    try {
      if (!cmd) return true;
      if (cmd === "/quit" || cmd === "/exit") return false;
      if (cmd === "/help") io.out(HELP);
      else if (cmd === "/attach") {
        for (const file of args) {
          attached.push(readFileSync(file, "utf8"));
          io.out(`  attached ${file}; it goes with your next goal (${attached.length} file(s) so far)`);
        }
      } else if (cmd === "/list") {
        const tasks = await call<Task[]>(`/tasks?limit=${args[0] === "short" ? 5 : 10}`);
        const rows = tasks.map((t) => `${String(t.taskId).padStart(5)}  ${t.status.padEnd(16)} ${cut(t.goal, 60)}`);
        if (!io.choose || args[0] === "short") rows.forEach((r) => io.out(`  ${r}`)); // not a terminal, or the startup list
        else {
          const i = await io.choose("Pick a task (↑/↓, Enter; Esc to go back):", rows);
          const task = i === null ? undefined : tasks[i];
          if (task) {
            const actions = actionsFor(task.status);
            const j = await io.choose(`Task ${task.taskId} (${task.status}): what now?`, actions.map(([label]) => label));
            if (j !== null) return await handle(`${actions[j]![1]} ${task.taskId}`, signal);
          }
        }
      } else if (cmd === "/show" && id) {
        const task = await call<Task>(`/tasks/${id}`);
        io.out(`task ${id} · ${task.status} · ${task.tokensUsed} tokens · ${task.goal}${task.failureReason ? `\n  ✗ ${task.failureReason}` : ""}`);
        const steps = await call<Step[]>(`/tasks/${id}/steps`);
        steps.forEach((s) => io.out(stepLine(s)));
        printReport(steps);
      } else if (cmd === "/watch" && id) await watch(id, signal);
      else if ((cmd === "/approve" || cmd === "/reject") && id) {
        await decideTask(id, cmd === "/approve");
        await watch(id, signal);
      } else if (cmd === "/cancel" && id) {
        await call(`/tasks/${id}/cancel`, { by: userInfo().username });
        io.out(`  cancelled task ${id}`);
      } else if (cmd === "/resume" && id) {
        await call(`/tasks/${id}/resume`, {});
        io.out(`  task ${id} resumed: saved steps replay for free, then it carries on`);
        await watch(id, signal);
      } else if (cmd.startsWith("/")) io.out(`unknown command ${cmd}; /help lists them`);
      else {
        const input = attached.length ? { sources: attached } : {};
        attached = [];
        const { taskId } = await call<{ taskId: number }>("/tasks", { goal: line.trim(), input });
        io.out(`task ${taskId} · planning…`);
        await watch(taskId, signal);
      }
    } catch (err) {
      const msg = (err as Error).message;
      io.out(`  error: ${msg === "fetch failed" ? `can't reach the API at ${api} (is the stack up? docker compose up -d)` : msg}`);
    }
    return true;
  }
  return { handle };
}

/**
 * The real arrow-key menu. readline already has stdin in raw mode and emitting keypress events;
 * its own keypress handler is set aside meanwhile, so keys don't echo or end up in the next line.
 */
function terminalChoose(title: string, options: string[]): Promise<number | null> {
  const input = process.stdin;
  const out = process.stdout;
  const theirs = input.listeners("keypress") as ((s: string, k: Key) => void)[];
  input.removeAllListeners("keypress");
  let index = 0;
  const draw = (again: boolean) => {
    if (again) out.write(`\x1b[${options.length}A`); // back to the first option
    options.forEach((o, k) => out.write(`\x1b[2K${k === index ? `\x1b[36m❯ ${o}\x1b[0m` : `  ${o}`}\n`));
  };
  out.write(`${title}\n\x1b[?25l`); // hide the cursor while choosing
  draw(false);
  return new Promise((done) => {
    const onKey = (_: string, key: Key = {}) => {
      const next = menuKey(index, key, options.length);
      if (typeof next === "number") {
        index = next;
        return draw(true);
      }
      input.off("keypress", onKey);
      theirs.forEach((l) => input.on("keypress", l));
      out.write("\x1b[?25h");
      done(next === "pick" ? index : null);
    };
    input.on("keypress", onKey);
  });
}

// Entry: npm run phoenix
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let watching: AbortController | undefined;
  rl.on("SIGINT", () => (watching ? watching.abort() : rl.close())); // Ctrl-C: stop watching, or quit at the prompt
  rl.on("close", () => process.exit(0)); // Ctrl-C / Ctrl-D at the prompt: the pending question never settles, so leave cleanly
  const cli = createCli(process.env.PHOENIX_API ?? "http://localhost:8000", {
    out: (l) => console.log(l),
    ask: (q) => rl.question(q),
    ...(process.stdin.isTTY ? { choose: terminalChoose } : {}),
  });
  console.log("Phoenix. Type a goal, or /help. Recent tasks (/list to pick one):");
  await cli.handle("/list short");
  for (;;) {
    const line = await rl.question("phoenix> ").catch(() => null); // null: Ctrl-D or closed
    if (line === null) break;
    watching = new AbortController();
    const more = await cli.handle(line, watching.signal);
    watching = undefined;
    if (!more) break;
  }
  rl.close();
}
