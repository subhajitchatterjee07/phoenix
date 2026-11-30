// PHX-062: docs/metrics/recovery.json → recovery-light.svg and recovery-dark.svg (for the README's
// <picture>). Two panels, one measure each, each with its own single axis (never a dual axis):
// extra LLM calls and duplicate emails per crash point, Phoenix next to naive retry. Values are
// labelled on every bar (few bars; Phoenix's 0s are the point and would otherwise be invisible),
// and docs/metrics/recovery.md is the table view. Colours: categorical slots 1 and 2, validated
// in both modes with the dataviz palette validator.
import { readFileSync, writeFileSync } from "node:fs";

type Result = { mode: "phoenix" | "naive"; killAt: number; extraLlmCalls: number; duplicateEmails: number };
const { results, steps, emails } = JSON.parse(readFileSync("docs/metrics/recovery.json", "utf8")) as {
  results: Result[]; steps: number; emails: number;
};

const THEMES = {
  light: { surface: "#ffffff", ink: "#191919", ink2: "#666666", grid: "#e7e7e7", axis: "#c2c2c2", phoenix: "#257de0", naive: "#f47230" },
  dark: { surface: "#191919", ink: "#efefef", ink2: "#9c9c9c", grid: "#303030", axis: "#474747", phoenix: "#338ced", naive: "#e76624" },
};
const SERIES = [
  { mode: "phoenix", name: "Phoenix" },
  { mode: "naive", name: "Naive retry (no step log, no outbox)" },
] as const;
const PANELS = [
  { key: "extraLlmCalls", title: "Extra LLM calls (paid again)" },
  { key: "duplicateEmails", title: "Duplicate emails sent" },
] as const;
const KILLS = [...new Set(results.filter((r) => r.killAt > 0).map((r) => r.killAt))].sort();

const W = 760, H = 390, FONT = "-apple-system, 'Segoe UI', Helvetica, Arial, sans-serif";
const PANEL_W = 330, PLOT_TOP = 150, PLOT_H = 170, BAR = 22, PAIR_GAP = 2;
const niceMax = (v: number) => { const step = v <= 10 ? 5 : 10; return Math.max(step, Math.ceil(v / step) * step); };
const text = (x: number, y: number, s: string, fill: string, size: number, extra = "") =>
  `<text x="${x}" y="${y}" fill="${fill}" font-size="${size}" font-family="${FONT}" ${extra}>${s}</text>`;
/** A bar growing from the baseline: 4px rounded data-end, square at the baseline. */
const bar = (x: number, base: number, h: number, fill: string) => {
  if (h <= 0) return "";
  const r = Math.min(4, h, BAR / 2);
  return `<path d="M${x},${base} V${base - h + r} Q${x},${base - h} ${x + r},${base - h} H${x + BAR - r} Q${x + BAR},${base - h} ${x + BAR},${base - h + r} V${base} Z" fill="${fill}"/>`;
};

function panel(left: number, p: (typeof PANELS)[number], t: (typeof THEMES)["light"]): string {
  const value = (mode: string, k: number) => results.find((r) => r.mode === mode && r.killAt === k)![p.key];
  const max = niceMax(Math.max(...results.map((r) => r[p.key])));
  const base = PLOT_TOP + PLOT_H, y = (v: number) => (v / max) * PLOT_H;
  const out = [text(left, PLOT_TOP - 24, p.title, t.ink, 13, 'font-weight="600"')];
  for (const tick of [0, max / 2, max]) {
    out.push(`<line x1="${left + 28}" x2="${left + PANEL_W}" y1="${base - y(tick)}" y2="${base - y(tick)}" stroke="${tick ? t.grid : t.axis}" stroke-width="1"/>`);
    out.push(text(left + 22, base - y(tick) + 4, String(tick), t.ink2, 11, 'text-anchor="end"'));
  }
  const slot = (PANEL_W - 40) / KILLS.length;
  KILLS.forEach((k, i) => {
    const cx = left + 40 + slot * (i + 0.5), x0 = cx - BAR - PAIR_GAP / 2;
    SERIES.forEach((s, j) => {
      const v = value(s.mode, k), x = x0 + j * (BAR + PAIR_GAP);
      out.push(bar(x, base, y(v), t[s.mode]));
      out.push(text(x + BAR / 2, base - y(v) - 6, String(v), t.ink, 12, 'text-anchor="middle" font-weight="600"'));
    });
    out.push(text(cx, base + 18, `${k * 100}%`, t.ink2, 11, 'text-anchor="middle"'));
  });
  out.push(text(left + 40 + (PANEL_W - 40) / 2, base + 36, "crash at (share of the run done)", t.ink2, 11, 'text-anchor="middle"'));
  return out.join("\n");
}

for (const [name, t] of Object.entries(THEMES)) {
  const legend = SERIES.map((s, i) => {
    const x = 24 + i * 120;
    return `<rect x="${x}" y="74" width="12" height="12" rx="3" fill="${t[s.mode]}"/>` + text(x + 18, 84, s.name.split(" (")[0]!, t.ink2, 12);
  }).join("");
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img"`,
    ` aria-label="With Phoenix a crash costs 1 extra LLM call and 0 duplicate emails; with naive retry up to ${Math.max(...results.map((r) => r.extraLlmCalls))} extra calls and ${Math.max(...results.map((r) => r.duplicateEmails))} duplicate emails.">`,
    `<rect width="${W}" height="${H}" rx="8" fill="${t.surface}"/>`,
    text(24, 32, "What a crash costs: Phoenix vs naive retry", t.ink, 17, 'font-weight="600"'),
    text(24, 54, `Outreach agent: ${emails} companies, each summarised then emailed (${steps} steps); kill -9 partway through. Median of 3 runs.`, t.ink2, 12),
    legend,
    panel(24, PANELS[0], t),
    panel(24 + PANEL_W + 50, PANELS[1], t),
    `</svg>`,
  ].join("\n");
  writeFileSync(`docs/metrics/recovery-${name}.svg`, `${svg}\n`);
}
console.log("wrote docs/metrics/recovery-light.svg and recovery-dark.svg");
