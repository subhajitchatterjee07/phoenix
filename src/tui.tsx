import { readFileSync } from "node:fs";
import { Box, render, Static, Text, useApp, useInput } from "ink";
import TextInput from "ink-text-input";
import { useEffect, useRef, useState } from "react";
import { actionsFor, asText, cut, friendlyError, menuKey, oneLine, planRejected, planText, type Api, type Mode, type PlanItem, type Step, type Task } from "./client.js";

// PHX-083: Phoenix as a full-screen-feeling TUI, Codex style. Finished things (your goal, each
// saved step, the report) are printed ONCE into the terminal's scrollback via <Static> and never
// redrawn; only the small live area at the bottom (spinner, approval, task switcher, input box)
// redraws in place. So nothing piles up and nothing needs cleaning. It talks only to the REST API.
type Item = { key: string; text: string; color?: string; dim?: boolean; bold?: boolean };
type Overlay = { kind: "tasks"; tasks: Task[]; index: number } | { kind: "actions"; task: Task; actions: [string, string][]; index: number };

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const FINAL = ["DONE", "FAILED", "CANCELLED"];
const LABEL: Record<string, string> = {
  make_plan: "plan", web_search: "search", fetch_page: "read", llm_summarize: "summarise", write_report: "report",
  request_approval: "approval", send_email: "email", calculate: "calculate", mcp_tool: "tool",
};
const HELP = "Type a goal and press Enter. shift-tab: approval / auto mode · ctrl-t: your tasks · esc: stop watching · /attach <files> · /resume <id> · /replan <id> · /cancel <id> · /quit";

/** A step's arguments in a few words: the query, the URL, the expression… */
const gist = (args: Record<string, unknown>) =>
  cut(Array.isArray(args.from) ? `from ${args.from.map((f) => String(f).replace(/^\$/, "")).join(", ")}` : String(args.query ?? args.url ?? args.expression ?? args.to ?? args.focus ?? oneLine(args)), 70);
/** A plan as numbered lines, for review. */
export const planLines = (plan: PlanItem[]) =>
  plan.map((p, i) => `${String(i + 1).padStart(2)}. ${p.forEach ? `for each of ${p.forEach}: ${planText(p.do ?? [])}` : `${(LABEL[p.type ?? ""] ?? p.type ?? "").padEnd(10)} ${gist((p as { args?: Record<string, unknown> }).args ?? {})}`}`);

/** A saved step as one readable line: what it did, not its raw JSON. */
export function describe(s: Step): string {
  if (s.status !== "OK") return s.error ?? "failed";
  const r = s.result as Record<string, unknown>;
  if (s.stepType === "make_plan") return planText(s.result as PlanItem[]);
  if (s.stepType === "web_search") return `${String(r.query)} → ${String(r.topUrl)}`;
  if (s.stepType === "request_approval") return `${String(r.decision)} by ${String(r.decidedBy)}`;
  if (s.stepType === "write_report") return "written (below)";
  return oneLine(s.result);
}
const width = () => (process.stdout.columns || 100) - 16;
/** One saved step as a history line, or null when it adds nothing (an approved step gate: the step itself follows). */
function stepItem(taskId: number, s: Step): Item | null {
  const key = `${taskId}:${s.stepId}`;
  const about = (s.result as { about?: { kind: string; stepType?: string; args?: Record<string, unknown> } } | null)?.about;
  if (s.stepType === "request_approval" && about?.kind === "step") {
    const r = s.result as { decision: string; decidedBy: string };
    if (r.decision === "APPROVED") return null;
    return { key, text: `  ⤼ skipped    ${LABEL[about.stepType ?? ""] ?? about.stepType} ${cut(gist(about.args ?? {}), width() - 10)}  (by ${r.decidedBy})`, color: "yellow" };
  }
  if (s.stepType === "request_approval" && about?.kind === "plan") {
    const r = s.result as { decision: string; decidedBy: string; comment: string | null };
    if (r.decision === "CHANGES") return { key, text: `  ↻ changes    ${cut(r.comment ?? "", width())}  (asked by ${r.decidedBy})`, color: "cyan" };
    return { key, text: `  ✓ plan       ${r.decision.toLowerCase()} by ${r.decidedBy}`, ...(r.decision === "APPROVED" ? {} : { color: "red" }) };
  }
  return {
    key,
    text: `  ${s.status === "OK" ? "✓" : "✗"} ${(LABEL[s.stepType] ?? s.stepType).padEnd(10)} ${cut(describe(s), width())}`,
    ...(s.status === "OK" ? {} : { color: "red" }),
  };
}

export function App({ api, by, pollMs = 1_000 }: { api: Api; by: string; pollMs?: number }) {
  const { exit } = useApp();
  const [items, setItems] = useState<Item[]>([{ key: "hello", text: `Phoenix · ${HELP}`, dim: true }]);
  const [current, setCurrent] = useState<number | null>(null); // the task being followed
  const [task, setTask] = useState<Task | null>(null);
  const [saved, setSaved] = useState(0); // steps saved so far, for "working on step N"
  const [input, setInput] = useState("");
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const [attached, setAttached] = useState<string[]>([]);
  const [frame, setFrame] = useState(0);
  const [mode, setMode] = useState<Mode>("approve"); // new tasks' mode (PHX-085); shift-tab toggles
  const [changing, setChanging] = useState(false); // typing "what should change?" for a plan review
  const printed = useRef(new Set<string>()); // Static items are append-only: never print one twice
  const typed = useRef(""); // the input as last rendered, to undo the "t" the text box takes from ctrl-t
  typed.current = input;

  const add = (...more: Item[]) => {
    const fresh = more.filter((i) => !printed.current.has(i.key));
    fresh.forEach((i) => printed.current.add(i.key));
    if (fresh.length) setItems((prev) => [...prev, ...fresh]);
  };
  const note = (text: string, color?: string): Item => ({ key: `note:${Date.now()}:${Math.random()}`, text: `  ${text}`, ...(color ? { color } : {}) });

  useEffect(() => {
    const h = setInterval(() => setFrame((f) => f + 1), 100);
    return () => clearInterval(h);
  }, []);

  // Follow the current task: print each newly saved step once; stop when it's final.
  useEffect(() => {
    if (current === null) return;
    let live = true;
    const poll = async () => {
      try {
        const t = await api.task(current); // the task first: when it says DONE, every step is already saved
        const steps = await api.steps(current);
        if (!live) return;
        const out: Item[] = [{ key: `${current}:goal`, text: `› ${t.goal}`, bold: true }];
        for (const s of steps) {
          const line = stepItem(current, s);
          if (line) out.push(line);
          if (s.stepType === "write_report" && s.status === "OK") out.push({ key: `${current}:${s.stepId}:report`, text: `\n${asText(s.result)}\n` });
        }
        if (t.status === "DONE") out.push({ key: `${current}:end`, text: `  ✓ done · ${steps.length} steps · ${t.tokensUsed.toLocaleString()} tokens`, color: "green" });
        if (t.status === "FAILED" || t.status === "CANCELLED") {
          const next = planRejected(t.failureReason) ? `its plan was rejected: /replan ${current} runs it again, planned afresh` : `/resume ${current} to continue`;
          out.push({ key: `${current}:end`, text: `  ✗ ${t.status.toLowerCase()}: ${t.failureReason ?? ""}  (${next})`, color: "red" });
        }
        add(...out);
        setTask(t);
        setSaved(steps.length);
        if (FINAL.includes(t.status)) {
          clearInterval(h);
          setCurrent(null);
        }
      } catch (err) {
        if (live) add({ key: `${current}:error:${(err as Error).message}`, text: `  ${friendlyError(err, api.base)}`, color: "red" });
      }
    };
    void poll(); // runs up to its first await, so `h` below exists before poll ever clears it
    const h = setInterval(() => void poll(), pollMs);
    return () => {
      live = false;
      clearInterval(h);
    };
  }, [current]);

  const follow = (id: number) => {
    for (const k of [...printed.current]) if (k.startsWith(`${id}:`)) printed.current.delete(k); // showing it again prints it again
    setTask(null);
    setCurrent(id);
  };
  const waiting = current !== null && task?.taskId === current && task.status === "WAITING_APPROVAL";

  async function run(cmd: string, id: number) {
    try {
      if (cmd === "/show" || cmd === "/watch") follow(id);
      else if (cmd === "/resume") {
        await api.resume(id);
        add(note(`resumed task ${id}: saved steps replay for free`, "cyan"));
        follow(id);
      } else if (cmd === "/replan") {
        const { taskId } = await api.replan(id);
        add(note(`running task ${id} again as task ${taskId}, planned afresh`, "cyan"));
        follow(taskId);
      } else if (cmd === "/cancel") {
        await api.cancel(id, by);
        add(note(`cancelled task ${id}`, "yellow"));
      } else if (cmd === "/approve" || cmd === "/reject") {
        const step = await api.decide(id, cmd === "/approve", by);
        add(note(`${cmd === "/approve" ? "approved" : "rejected"} (step ${step})`, cmd === "/approve" ? "green" : "yellow"));
        if (current !== id) follow(id); // already watching it: keep going, don't print it all again
      }
    } catch (err) {
      add(note(friendlyError(err, api.base), "red"));
    }
  }

  async function submit(text: string) {
    const line = text.trim();
    setInput("");
    if (changing) {
      // The answer to "what should change?" in a plan review: the plan is re-made from it.
      setChanging(false);
      if (!line || current === null) return;
      try {
        await api.revise(current, line, by);
      } catch (err) {
        add(note(friendlyError(err, api.base), "red"));
      }
      return;
    }
    if (!line) return;
    const [cmd = "", ...args] = line.split(/\s+/);
    const id = Number(args[0]);
    try {
      if (cmd === "/quit" || cmd === "/exit") return exit();
      if (cmd === "/help") return add(note(HELP, "gray"));
      if (cmd === "/list" || cmd === "/tasks") return await openTasks();
      if (cmd === "/attach") {
        const texts = args.map((f) => readFileSync(f, "utf8"));
        setAttached((prev) => [...prev, ...texts]);
        return add(note(`attached ${args.join(", ")}: they go with your next goal`, "cyan"));
      }
      if (["/show", "/watch", "/resume", "/replan", "/cancel", "/approve", "/reject"].includes(cmd) && id) return await run(cmd, id);
      if (cmd.startsWith("/")) return add(note(`unknown command ${cmd}`, "yellow"));
      const { taskId } = await api.create(line, attached.length ? { sources: attached } : {}, mode);
      setAttached([]);
      follow(taskId);
    } catch (err) {
      add(note(friendlyError(err, api.base), "red"));
    }
  }

  async function openTasks() {
    const tasks = await api.list(10);
    if (tasks.length) setOverlay({ kind: "tasks", tasks, index: 0 });
    else add(note("no tasks yet: type a goal", "gray"));
  }

  useInput((ch, key) => {
    const name = key.upArrow ? "up" : key.downArrow ? "down" : key.return ? "return" : key.escape ? "escape" : ch;
    if (overlay) {
      const count = overlay.kind === "tasks" ? overlay.tasks.length : overlay.actions.length;
      const next = menuKey(overlay.index, { name }, count);
      if (next === "cancel") return setOverlay(null);
      if (typeof next === "number") return setOverlay({ ...overlay, index: next });
      if (overlay.kind === "tasks") {
        const t = overlay.tasks[overlay.index]!;
        return setOverlay({ kind: "actions", task: t, actions: actionsFor(t.status, t.failureReason), index: 0 });
      }
      setOverlay(null);
      return void run(overlay.actions[overlay.index]![1], overlay.task.taskId);
    }
    if (key.ctrl && ch === "t") {
      // The text box saw this keypress first (its handler is registered first) and queued a "t".
      // Undo it in the same keypress, before any render: no timer, so an Enter can't submit "t".
      setInput(typed.current);
      return void openTasks().catch((err: unknown) => add(note(friendlyError(err, api.base), "red")));
    }
    if (key.shift && key.tab) return setMode((m) => (m === "approve" ? "auto" : "approve"));
    if (changing && key.escape) return setChanging(false);
    if (waiting && !changing && (ch === "y" || ch === "n")) return void run(ch === "y" ? "/approve" : "/reject", current);
    if (waiting && !changing && ch === "c" && task.waitingFor?.kind === "plan") return setChanging(true);
    if (key.escape && current !== null) {
      add(note(`stopped watching task ${current}; it keeps running (ctrl-t to come back)`, "gray"));
      setCurrent(null);
    }
  });

  const working = current !== null && task?.taskId === current && (task.status === "RUNNING" || task.status === "PENDING");
  return (
    <>
      <Static items={items}>
        {(i) => (
          <Text key={i.key} {...(i.color ? { color: i.color } : {})} dimColor={i.dim ?? false} bold={i.bold ?? false}>
            {i.text}
          </Text>
        )}
      </Static>
      {current !== null && !task && <Text color="cyan">{`  ${SPINNER[frame % SPINNER.length]} starting…`}</Text>}
      {working && <Text color="cyan">{`  ${SPINNER[frame % SPINNER.length]} ${task.status === "PENDING" ? "waiting for a worker…" : saved ? `working on step ${saved + 1}…` : "planning…"}`}</Text>}
      {waiting && task.waitingFor?.kind === "plan" && (
        <Box flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={1}>
          <Text bold>The plan</Text>
          {planLines(task.waitingFor.plan).map((l) => (
            <Text key={l} wrap="truncate-end">{l}</Text>
          ))}
          <Text>
            {changing ? "What should change? Type it below and press Enter (esc: back)" : <>Run this plan? <Text bold>y</Text> approve · <Text bold>n</Text> reject · <Text bold>c</Text> suggest changes · <Text bold>esc</Text> decide later</>}
          </Text>
        </Box>
      )}
      {waiting && task.waitingFor?.kind === "step" && (
        <Box borderStyle="round" borderColor="yellow" paddingX={1}>
          <Text wrap="truncate-end">
            Run {LABEL[task.waitingFor.stepType] ?? task.waitingFor.stepType} <Text bold>{gist(task.waitingFor.args)}</Text>? <Text bold>y</Text> run · <Text bold>n</Text> skip · <Text bold>esc</Text> decide later
          </Text>
        </Box>
      )}
      {waiting && task.waitingFor?.kind !== "plan" && task.waitingFor?.kind !== "step" && (
        <Box borderStyle="round" borderColor="yellow" paddingX={1}>
          <Text>
            Approve the report above and continue? <Text bold>y</Text> approve · <Text bold>n</Text> reject · <Text bold>esc</Text> decide later
          </Text>
        </Box>
      )}
      {overlay && (
        <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1}>
          <Text bold>{overlay.kind === "tasks" ? "Your tasks (↑/↓, Enter; Esc to close)" : `Task ${overlay.task.taskId} (${overlay.task.status}): what now?`}</Text>
          {(overlay.kind === "tasks"
            ? overlay.tasks.map((t) => `${String(t.taskId).padStart(5)}  ${t.status.padEnd(16)} ${t.goal}`)
            : overlay.actions.map(([label]) => label)
          ).map((row, k) => (
            <Text key={row} wrap="truncate-end" {...(k === overlay.index ? { color: "cyan" } : {})}>
              {k === overlay.index ? `❯ ${row}` : `  ${row}`}
            </Text>
          ))}
        </Box>
      )}
      <Box borderStyle="round" borderColor={overlay || (waiting && !changing) ? "gray" : "cyan"} paddingX={1}>
        <Text color="cyan">› </Text>
        <TextInput value={input} onChange={setInput} onSubmit={(v) => void submit(v)} focus={!overlay && (!waiting || changing)} placeholder={changing ? "what should change in the plan?" : "ask Phoenix anything…"} />
      </Box>
      <Text dimColor>
        {"  "}
        <Text color={mode === "approve" ? "yellow" : "green"}>{mode === "approve" ? "approval mode" : "auto mode"}</Text>
        {` (shift-tab) · ctrl-t tasks · esc stop watching · ctrl-c quit${attached.length ? ` · ${attached.length} file(s) attached` : ""}${task ? ` · task ${task.taskId} ${task.status.toLowerCase()} · ${task.tokensUsed.toLocaleString()} tok` : ""}`}
      </Text>
    </>
  );
}

export async function runTui(api: Api, by: string) {
  const app = render(<App api={api} by={by} />);
  await app.waitUntilExit();
}
