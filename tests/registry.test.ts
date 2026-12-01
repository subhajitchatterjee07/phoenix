import { expect, it } from "vitest";
import { REGISTRY, STEP_TYPES, type StepType } from "../src/registry.js";

// One valid and one invalid args example per step type. Record<StepType, ...> makes the
// compiler refuse a new registry entry that has no examples here.
const EXAMPLES: Record<StepType, { valid: object; invalid: object; why: RegExp }> = {
  web_search: { valid: { query: "St. Mary's Pune school fees" }, invalid: { query: "" }, why: /query/ },
  fetch_page: { valid: { url: "http://fake-web:9003/schools/st-marys" }, invalid: { url: "not a url" }, why: /url/ },
  llm_summarize: { valid: { text: { query: "q", topUrl: "https://x", results: [] }, focus: "a search result is fine (D-57)" }, invalid: { text: "", focus: "f" }, why: /text/ },
  calculate: { valid: { expression: "84000 * 12" }, invalid: { expression: "" }, why: /expression/ },
  mcp_tool: { valid: { server: "phoenix-tools", tool: "calculate", input: { expression: "1+1" } }, invalid: { server: "phoenix-tools", tool: "calculate" }, why: /input/ },
  write_report: { valid: { from: ["summary 1", 1008000, { mean: 2 }] }, invalid: { from: [] }, why: /from/ },
  request_approval: { valid: { report: "the report" }, invalid: {}, why: /report/ },
  send_email: {
    valid: { to: "boss@example.com", brief: "the report", guarantee: "AT_LEAST_ONCE" },
    invalid: { to: "boss@example.com", brief: "x", guarantee: "EXACTLY_ONCE" },
    why: /guarantee/,
  },
};

it.each(STEP_TYPES)("%s: accepts its resolved args, and rejects bad ones naming the field", (type) => {
  const { valid, invalid, why } = EXAMPLES[type];
  expect(REGISTRY[type].args.safeParse(valid).success).toBe(true);
  const bad = REGISTRY[type].args.safeParse(invalid);
  expect(bad.success).toBe(false);
  expect(JSON.stringify(bad.error?.issues)).toMatch(why);
});

it("only send_email has a side effect (its outbox row is written with the event, §5.5)", () => {
  expect(STEP_TYPES.filter((t) => REGISTRY[t].sideEffect !== null)).toEqual(["send_email"]);
});

it("holds only types that can run today; later phases add theirs", () => {
  expect(STEP_TYPES).toEqual(["web_search", "fetch_page", "calculate", "mcp_tool", "llm_summarize", "write_report", "request_approval", "send_email"]);
});
