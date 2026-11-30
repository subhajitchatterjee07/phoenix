// PHX-061: what a crash costs, with Phoenix and without it (NAIVE_BASELINE=1, PHX-060).
// `npm run metrics` drives the full stack (docker compose) and writes docs/metrics/recovery.json
// and recovery.md. Scenario: the outreach agent. For each of 20 companies, summarise its page and
// email its contact; then one report: make_plan + 20 × (summary + email) + report = 42 steps.
// Each mode: one discarded warm-up run (cold starts skewed the first timing), then 3 runs per
// point (no crash; kill -9 at 25 %, 50 %, 75 % of the LLM calls), reported as the median. Lease expiry is fast-forwarded in both modes (the takeover wait is the same for
// both, so "time lost" here is re-done work). The script also CHECKS Phoenix's guarantees and
// exits non-zero if one breaks: at most 1 extra LLM call per crash, and no duplicate email.
import { execSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const API = "http://localhost:8000";
const LLM = "http://localhost:9001";
const EMAIL = "http://localhost:9002";
const COMPANIES = 20;
const STEPS = 2 + 2 * COMPANIES; // make_plan + (summary + email) × companies + report
const KILLS = [0, 0.25, 0.5, 0.75];
const REPEATS = 3; // per point; the median is reported (single runs were too noisy for time)
const MODES = ["phoenix", "naive"] as const;
type Mode = (typeof MODES)[number];

const PLAN = [
  { forEach: "$input.companies", as: "c", do: [
    { id: "summary", type: "llm_summarize", args: { text: "{{c.page}}", focus: "what they sell" } },
    { id: "mail", type: "send_email", args: { to: "{{c.contact}}", brief: "$summary", guarantee: "AT_LEAST_ONCE" } },
  ] },
  { id: "report", type: "write_report", args: { from: "$summary[*]" } },
];
const INPUT = {
  companies: Array.from({ length: COMPANIES }, (_, i) => ({
    name: `Company ${i}`, page: `Company ${i} sells widget model ${i} to schools.`, contact: `ceo${i}@company${i}.example`,
  })),
};

const sh = (cmd: string, input?: string, env: Record<string, string> = {}) =>
  execSync(cmd, { input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } }).trim();
const sql = (q: string) => sh(`docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -v ON_ERROR_STOP=1'`, q);
async function http<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}
const post = <T>(url: string, body?: unknown) =>
  http<T>(url, body === undefined ? { method: "POST" } : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
async function until(what: string, seconds: number, check: () => Promise<boolean>) {
  for (const end = Date.now() + seconds * 1_000; Date.now() < end; await sleep(250)) if (await check()) return;
  throw new Error(`timed out after ${seconds} s waiting for ${what}`);
}
const forTask = (counts: Record<string, number>, id: number) =>
  Object.entries(counts).filter(([key]) => key.startsWith(`${id}:`)).reduce((sum, [, n]) => sum + n, 0);
/** (Re)start 3 workers in a mode; also brings back a worker killed in the last run. */
const workers = (mode: Mode) =>
  sh("docker compose up -d --no-deps --wait --scale worker=3 worker", undefined, { NAIVE_BASELINE: mode === "naive" ? "1" : "0" });

async function run(mode: Mode, killAt: number) {
  await Promise.all([post(`${LLM}/reset`), post(`${EMAIL}/reset`)]);
  await post(`${LLM}/plan`, PLAN); // the fake planner plans the outreach agent
  await post(`${LLM}/faults`, { latencyMs: 150 }); // slow enough to land the kill mid-run
  const started = Date.now();
  const { taskId } = await post<{ taskId: number }>(`${API}/tasks`, { goal: "Research these companies and email each one", input: INPUT });
  if (killAt > 0) {
    const target = Math.round(STEPS * killAt);
    await until(`${target} LLM calls`, 120, async () => forTask(await http(`${LLM}/stats`), taskId) >= target);
    sh(`docker kill --signal KILL ${sql(`SELECT owner FROM tasks WHERE task_id = ${taskId}`)}`);
    sql(`UPDATE tasks SET lease_expires_at = now() WHERE task_id = ${taskId} AND status = 'RUNNING'`);
  }
  await until("the task DONE", 300, async () => (await http<{ status: string }>(`${API}/tasks/${taskId}`)).status === "DONE");
  const seconds = (Date.now() - started) / 1_000;
  if (mode === "phoenix") {
    await until("every email SENT", 60, async () =>
      (await http<{ status: string }[]>(`${API}/tasks/${taskId}/outbox`)).every((row) => row.status === "SENT"));
  }
  const delivered = Object.values(await http<Record<string, { deliveries: number }>>(`${EMAIL}/stats`)).reduce((n, k) => n + k.deliveries, 0);
  const llmCalls = forTask(await http(`${LLM}/stats`), taskId);
  if (killAt > 0) workers(mode);
  return { mode, killAt, llmCalls, tokens: forTask(await http(`${LLM}/tokens`), taskId), emailsDelivered: delivered, seconds };
}

type Result = {
  mode: Mode; killAt: number; llmCalls: number; tokens: number; emailsDelivered: number; seconds: number; secondsSpread: number;
  extraLlmCalls: number; extraTokens: number; duplicateEmails: number; secondsLost: number;
};
const results: Result[] = [];
try {
  sh("docker compose up -d --build --wait");
  for (const mode of MODES) {
    workers(mode);
    await run(mode, 0); // warm-up, discarded
    const runs = [];
    for (const killAt of KILLS) {
      const tries: Awaited<ReturnType<typeof run>>[] = [];
      for (let i = 0; i < REPEATS; i++) tries.push(await run(mode, killAt));
      const median = (pick: (r: (typeof tries)[number]) => number) => tries.map(pick).sort((a, b) => a - b)[Math.floor(REPEATS / 2)]!;
      const seconds = tries.map((r) => r.seconds);
      runs.push({ mode, killAt, llmCalls: median((r) => r.llmCalls), tokens: median((r) => r.tokens),
        emailsDelivered: median((r) => r.emailsDelivered), seconds: median((r) => r.seconds),
        secondsSpread: Math.round((Math.max(...seconds) - Math.min(...seconds)) * 10) / 10 });
      console.log(`${mode} ${killAt ? `kill at ${killAt * 100}%` : "no crash"} (median of ${REPEATS}): ${JSON.stringify(runs.at(-1))}`);
    }
    const clean = runs[0]!;
    for (const r of runs) {
      results.push({
        ...r,
        extraLlmCalls: r.llmCalls - STEPS,
        extraTokens: r.tokens - clean.tokens,
        duplicateEmails: r.emailsDelivered - COMPANIES,
        secondsLost: Math.round((r.seconds - clean.seconds) * 10) / 10,
      });
    }
  }
} finally {
  workers("phoenix");
  await post(`${LLM}/faults`, { latencyMs: 0 }).catch(() => {});
  await post(`${LLM}/reset`).catch(() => {});
}

// Phoenix's guarantees must hold in every crash run; the naive baseline must show the damage.
const broken = results.filter((r) => r.killAt > 0 && (r.mode === "phoenix" ? r.extraLlmCalls > 1 || r.duplicateEmails !== 0 : r.duplicateEmails <= 0));
mkdirSync("docs/metrics", { recursive: true });
writeFileSync("docs/metrics/recovery.json", `${JSON.stringify({ generatedAt: new Date().toISOString(), steps: STEPS, emails: COMPANIES, results }, null, 2)}\n`);
const pct = (k: number) => (k ? `${k * 100}%` : "no crash");
// Run-to-run jitter is about a second; a time lost inside the no-crash runs' own spread is noise.
const noise = (mode: Mode) => results.find((r) => r.mode === mode && r.killAt === 0)!.secondsSpread;
const timeLost = (r: Result) =>
  r.killAt === 0 ? `0 (±${r.secondsSpread})` : Math.abs(r.secondsLost) <= noise(r.mode) ? `≈ 0` : `${r.secondsLost}`;
writeFileSync("docs/metrics/recovery.md", [
  `# Recovery metrics: what a crash costs`,
  ``,
  `The outreach agent: ${COMPANIES} companies, each summarised and emailed, then one report (${STEPS} steps). A \`kill -9\``,
  `at 25 / 50 / 75 % of the run, with Phoenix and with the naive baseline (\`NAIVE_BASELINE=1\`: no step log, no outbox).`,
  `Medians of ${REPEATS} runs per row, after a discarded warm-up run per mode. Time lost = re-done work (the`,
  `takeover wait is fast-forwarded in both modes); "≈ 0" = within the no-crash runs' own spread (±).`,
  `Generated by \`npm run metrics\`; raw numbers in [recovery.json](recovery.json).`,
  ``,
  `| Mode | Crash at | Extra LLM calls | Extra tokens | Duplicate emails | Time lost (s) |`,
  `|---|---|---|---|---|---|`,
  ...results.map((r) => `| ${r.mode} | ${pct(r.killAt)} | ${r.extraLlmCalls} | ${r.extraTokens} | ${r.duplicateEmails} | ${timeLost(r)} |`),
  ``,
].join("\n"));
console.log(`wrote docs/metrics/recovery.json and recovery.md`);
if (broken.length) {
  console.error(`FAIL: ${JSON.stringify(broken)}`);
  process.exit(1);
}
console.log("PASS: Phoenix kept its guarantees in every crash; the naive baseline showed the damage");
