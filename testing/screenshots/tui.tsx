// PHX-085: README screenshots of the terminal app, generated, not drawn. `npm run screenshots`
// renders the real <App> (src/tui.tsx) against a fake API that serves task 1533's saved steps: a
// real DeepSeek + Tavily run, exported from Postgres into task-1533.json. It captures the coloured
// frame and writes it as an SVG (a dark terminal), so the images change whenever the app does.
import { readFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

process.env.FORCE_COLOR = "1"; // Ink's colours, before chalk loads (the imports below are dynamic)
const { render } = await import("ink-testing-library");
const { createElement } = await import("react");
const { App } = await import("../../src/tui.js");
type Api = import("../../src/client.js").Api;
type Task = import("../../src/client.js").Task;
type Step = import("../../src/client.js").Step;
type PlanItem = import("../../src/client.js").PlanItem;

const real = JSON.parse(readFileSync("testing/screenshots/task-1533.json", "utf8")) as { task: Task; steps: Step[] };

function fakeApi(task: Task, steps: Step[]): Api {
  const no = () => Promise.reject(new Error("not in a screenshot"));
  return {
    base: "http://localhost:8000", list: async () => [task], task: async () => task, steps: async () => steps,
    create: no, decide: no, revise: no, cancel: no, resume: no, replan: no,
  };
}

/** Render, run the typed commands, wait until `ready` shows, and return the last frame (with ANSI colours). */
async function capture(api: Api, typed: string[], ready: string): Promise<string> {
  const app = render(createElement(App, { api, by: "you", pollMs: 20 }));
  await sleep(100);
  for (const t of typed) {
    app.stdin.write(t);
    await sleep(60);
  }
  for (let i = 0; i < 100 && !(app.lastFrame() ?? "").includes(ready); i++) await sleep(20);
  const frame = app.lastFrame() ?? "";
  app.unmount();
  if (!frame.includes(ready)) throw new Error(`screenshot: never saw "${ready}"`);
  return frame;
}

// ANSI (SGR) → SVG text. Only what Ink emits here: reset, bold, dim, and the 16 basic colours.
/* eslint-disable no-control-regex -- parsing terminal escape codes (\x1b[…m) is the point here */
const COLOURS: Record<number, string> = { 31: "#f14c4c", 32: "#23d18b", 33: "#e5c07b", 36: "#29b8db", 90: "#8b8b8b", 37: "#d4d4d4" };
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function svg(frame: string, title: string): string {
  const lines = frame.replace(/\n+$/, "").split("\n");
  const CHAR = 8.4, LINE = 18, PAD = 16, TOP = 44;
  const cols = Math.max(...lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").length));
  const width = Math.ceil(cols * CHAR + PAD * 2), height = TOP + lines.length * LINE + PAD;
  const rows = lines.map((line, i) => {
    let fill = "", bold = false, dim = false, out = "";
    for (const part of line.split(/(\x1b\[[0-9;]*m)/)) {
      const sgr = /^\x1b\[([0-9;]*)m$/.exec(part);
      if (sgr) {
        for (const code of (sgr[1] || "0").split(";").map(Number)) {
          if (code === 0) [fill, bold, dim] = ["", false, false];
          else if (code === 1) bold = true;
          else if (code === 2) dim = true;
          else if (code === 22) [bold, dim] = [false, false];
          else if (code === 39) fill = "";
          else if (COLOURS[code]) fill = COLOURS[code]!;
        }
      } else if (part) {
        const attrs = [fill ? `fill="${fill}"` : "", bold ? `font-weight="bold"` : "", dim ? `opacity="0.6"` : ""].filter(Boolean).join(" ");
        out += attrs ? `<tspan ${attrs}>${esc(part)}</tspan>` : esc(part);
      }
    }
    return `<text x="${PAD}" y="${TOP + (i + 1) * LINE - 5}" xml:space="preserve">${out}</text>`;
  });
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(title)}">`,
    `<rect width="${width}" height="${height}" rx="10" fill="#1e1e1e"/>`,
    `<circle cx="20" cy="18" r="6" fill="#ff5f57"/><circle cx="40" cy="18" r="6" fill="#febc2e"/><circle cx="60" cy="18" r="6" fill="#28c840"/>`,
    `<text x="${width / 2}" y="22" fill="#8b8b8b" font-size="12" text-anchor="middle" font-family="-apple-system, Segoe UI, Helvetica, Arial, sans-serif">${esc(title)}</text>`,
    `<g font-family="Menlo, Consolas, 'DejaVu Sans Mono', 'Liberation Mono', monospace" font-size="14" fill="#d4d4d4">`,
    ...rows,
    `</g></svg>`,
  ].join("\n");
}

/* eslint-enable no-control-regex */

// 1. A finished run: plan, searches, a page read, summaries, the report.
const run = await capture(fakeApi(real.task, real.steps), [`/show ${real.task.taskId}`, "\r"], "done ·");
writeFileSync("docs/screenshots/tui-run.svg", `${svg(run, "npm run phoenix · a finished task (DeepSeek + live search)")}\n`);

// 2. Approval mode: the same goal, its plan waiting for review.
const plan = real.steps[0]!.result as PlanItem[];
const waiting: Task = { ...real.task, taskId: 1537, status: "WAITING_APPROVAL", tokensUsed: 2183, waitingFor: { kind: "plan", plan } };
const review = await capture(fakeApi(waiting, [real.steps[0]!]), ["/show 1537", "\r"], "Run this plan?");
writeFileSync("docs/screenshots/tui-plan-review.svg", `${svg(review, "npm run phoenix · approval mode: review the plan first")}\n`);
console.log("wrote docs/screenshots/tui-run.svg and tui-plan-review.svg");
