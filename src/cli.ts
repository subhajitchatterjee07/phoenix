import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { asText, createApi, cut, friendlyError, oneLine, planText, report, type PlanItem, type Step } from "./client.js";

// PHX-078: Phoenix in the terminal, over the REST API (a client, like curl). In a real terminal
// `npm run phoenix` opens the full-screen TUI (tui.tsx, PHX-083); this plain line-by-line chat is
// what scripts and piped input get. Ctrl-C only stops watching: the task keeps running.
type Io = { out: (line: string) => void; ask: (question: string) => Promise<string> };

const HELP = `Type a goal to run it as a task. Commands:
  /attach <file> [more files]   send these files as the sources of your next goal
  /list                         recent tasks
  /show <id>                    a task's steps and report
  /watch <id>                   follow a running task
  /approve <id>  /reject <id>   decide a task waiting for approval
  /cancel <id>                  stop a task (its worker lets go within a heartbeat)
  /resume <id>                  run a cancelled or failed task again: saved steps aren't redone
  /help  /quit`;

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

export function createCli(base: string, io: Io, pollMs = 1_000) {
  const api = createApi(base);
  let attached: string[] = []; // file contents, sent as input.sources with the next goal

  const printReport = (steps: Step[]) => {
    const r = report(steps);
    if (r !== undefined) io.out(`\n══ Report ══\n${asText(r)}\n`);
  };

  async function decideTask(id: number, approve: boolean) {
    const step = await api.decide(id, approve, userInfo().username);
    io.out(`  ${approve ? "approved" : "rejected"} (step ${step})`);
  }

  async function watch(id: number, signal: AbortSignal) {
    let shown = 0;
    for (;;) {
      const task = await api.task(id); // the task first: when it says DONE, every step is already saved
      const steps = await api.steps(id);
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
        for (const t of await api.list(args[0] === "short" ? 5 : 10)) io.out(`  ${String(t.taskId).padStart(5)}  ${t.status.padEnd(16)} ${cut(t.goal, 60)}`);
      } else if (cmd === "/show" && id) {
        const task = await api.task(id);
        io.out(`task ${id} · ${task.status} · ${task.tokensUsed} tokens · ${task.goal}${task.failureReason ? `\n  ✗ ${task.failureReason}` : ""}`);
        const steps = await api.steps(id);
        steps.forEach((s) => io.out(stepLine(s)));
        printReport(steps);
      } else if (cmd === "/watch" && id) await watch(id, signal);
      else if ((cmd === "/approve" || cmd === "/reject") && id) {
        await decideTask(id, cmd === "/approve");
        await watch(id, signal);
      } else if (cmd === "/cancel" && id) {
        await api.cancel(id, userInfo().username);
        io.out(`  cancelled task ${id}`);
      } else if (cmd === "/resume" && id) {
        await api.resume(id);
        io.out(`  task ${id} resumed: saved steps replay for free, then it carries on`);
        await watch(id, signal);
      } else if (cmd.startsWith("/")) io.out(`unknown command ${cmd}; /help lists them`);
      else {
        const input = attached.length ? { sources: attached } : {};
        attached = [];
        const { taskId } = await api.create(line.trim(), input);
        io.out(`task ${taskId} · planning…`);
        await watch(taskId, signal);
      }
    } catch (err) {
      io.out(`  error: ${friendlyError(err, base)}`);
    }
    return true;
  }
  return { handle };
}

// Entry: npm run phoenix
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const base = process.env.PHOENIX_API ?? "http://localhost:8000";
  if (process.stdin.isTTY && process.stdout.isTTY) {
    const { runTui } = await import("./tui.js"); // the full-screen TUI (PHX-083)
    await runTui(createApi(base), userInfo().username);
    process.exit(0);
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let watching: AbortController | undefined;
  rl.on("SIGINT", () => (watching ? watching.abort() : rl.close())); // Ctrl-C: stop watching, or quit at the prompt
  rl.on("close", () => process.exit(0)); // Ctrl-C / Ctrl-D at the prompt: the pending question never settles, so leave cleanly
  const cli = createCli(base, { out: (l) => console.log(l), ask: (q) => rl.question(q) });
  console.log("Phoenix. Type a goal, or /help. Recent tasks:");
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
