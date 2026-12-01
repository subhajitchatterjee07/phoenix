// The REST API as the terminal front-ends see it (PHX-083): the plain chat (cli.ts) and the TUI
// (tui.tsx) both talk to Phoenix only through this, like curl would. Nothing here touches Postgres.
// waitingFor (PHX-085): what a WAITING_APPROVAL task asks: a plan review, a step to run, or a report.
export type WaitingFor = { kind: "plan"; plan: PlanItem[] } | { kind: "step"; stepType: string; args: Record<string, unknown> } | { kind: "report" };
export type Task = { taskId: number; goal: string; status: string; failureReason: string | null; tokensUsed: number; mode?: string; waitingFor?: WaitingFor | null };
export type Mode = "auto" | "approve";
export type Step = { stepId: number; stepType: string; status: string; result: unknown; error: string | null; tokens: number };
export type PlanItem = { id?: string; type?: string; forEach?: string; do?: PlanItem[] };
export type Key = { name?: string; ctrl?: boolean };
export type Api = ReturnType<typeof createApi>;

export function createApi(base: string) {
  async function call<T>(path: string, body?: unknown): Promise<T> {
    const init = body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
    const res = await fetch(`${base}${path}`, init);
    const json = (await res.json()) as T & { error?: string };
    if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
    return json;
  }
  return {
    base,
    list: (limit = 10) => call<Task[]>(`/tasks?limit=${limit}`),
    task: (id: number) => call<Task>(`/tasks/${id}`),
    steps: (id: number) => call<Step[]>(`/tasks/${id}/steps`),
    create: (goal: string, input: Record<string, unknown>, mode?: Mode) => call<{ taskId: number }>("/tasks", { goal, input, ...(mode ? { mode } : {}) }),
    /** The approval step is the one after the last saved step (the same rule decide() uses). */
    async decide(id: number, approve: boolean, by: string): Promise<number> {
      const step = ((await call<Step[]>(`/tasks/${id}/steps`)).at(-1)?.stepId ?? 0) + 1;
      await call(`/tasks/${id}/steps/${step}/${approve ? "approve" : "reject"}`, { decidedBy: by });
      return step;
    },
    /** Plan review (PHX-085): ask for a changed plan; the comment says what to change. */
    async revise(id: number, comment: string, by: string): Promise<number> {
      const step = ((await call<Step[]>(`/tasks/${id}/steps`)).at(-1)?.stepId ?? 0) + 1;
      await call(`/tasks/${id}/steps/${step}/revise`, { decidedBy: by, comment });
      return step;
    },
    cancel: (id: number, by: string) => call(`/tasks/${id}/cancel`, { by }),
    resume: (id: number) => call(`/tasks/${id}/resume`, {}),
    replan: (id: number) => call<{ taskId: number }>(`/tasks/${id}/replan`, {}),
  };
}

export const friendlyError = (err: unknown, base: string) => {
  const msg = (err as Error).message;
  if (msg === "fetch failed") return `can't reach the API at ${base} (is the stack up? docker compose up -d)`;
  // The app runs from source; the API from a Docker image. A route the image doesn't have yet means
  // the image is older than this code.
  if (/^Route \w+:\S+ not found$/.test(msg)) return `the running API is older than this app (${msg}): rebuild it with docker compose up -d --build --wait`;
  return msg;
};

/** One key in a menu of `count` options: the new index, "pick" or "cancel". ↑/↓ (and k/j) wrap around. */
export function menuKey(index: number, key: Key, count: number): number | "pick" | "cancel" {
  if (key.name === "up" || key.name === "k") return (index - 1 + count) % count;
  if (key.name === "down" || key.name === "j") return (index + 1) % count;
  if (key.name === "return" || key.name === "enter") return "pick";
  if (key.name === "escape" || key.name === "q" || (key.ctrl && key.name === "c")) return "cancel";
  return index;
}

/**
 * A failure in its saved plan (step 1) can't be fixed by resuming: resume replays that same plan.
 * The cure is a new task, planned afresh.
 */
export const planRejected = (failureReason: string | null) => /^TaskFailed: (invalid plan|the planner)/.test(failureReason ?? "");

/** What a task in this status can do next: [menu label, the command it runs]. */
export function actionsFor(status: string, failureReason: string | null = null): [string, string][] {
  const show: [string, string] = ["Show its steps and report", "/show"];
  const again: [string, string] = ["Run it again as a new task (planned afresh)", "/replan"];
  if (status === "FAILED" && planRejected(failureReason)) return [show, again];
  if (status === "FAILED" || status === "CANCELLED") return [show, ["Resume it (saved steps aren't redone)", "/resume"], again];
  if (status === "WAITING_APPROVAL") return [show, ["Approve", "/approve"], ["Reject", "/reject"], ["Cancel it", "/cancel"]];
  if (status === "RUNNING" || status === "PENDING") return [show, ["Watch it", "/watch"], ["Cancel it", "/cancel"]];
  return status === "DONE" ? [show, again] : [show];
}

export const oneLine = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v)).replace(/\s+/g, " ");
export const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
export const planText = (items: PlanItem[]): string =>
  items.map((i) => (i.forEach ? `for each of ${i.forEach}: [${planText(i.do ?? [])}]` : `${i.id} (${i.type})`)).join(" → ");
/** The last report the task wrote, in full (what the user came for). */
export const report = (steps: Step[]) => steps.filter((s) => s.stepType === "write_report" && s.status === "OK").at(-1)?.result;
export const asText = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));
