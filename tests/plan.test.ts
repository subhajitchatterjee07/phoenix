import { expect, it } from "vitest";
import { validatePlan } from "../src/plan.js";
import { TaskFailed } from "../src/step.js";
import { DEFAULT_PLAN } from "../testing/fake-llm.js";

const input = { sources: ["a", "b", "c"] };
const report = { id: "report", type: "write_report", args: { from: ["x"] } };
const reason = (plan: unknown, inp: Record<string, unknown> = input, max = 200) => {
  try {
    validatePlan(plan, inp, max);
  } catch (err) {
    expect(err).toBeInstanceOf(TaskFailed);
    return (err as Error).message;
  }
  throw new Error("expected the plan to be rejected");
};

it("accepts a valid plan (the fake planner's default) and returns it", () => {
  expect(validatePlan(DEFAULT_PLAN, input, 200)).toEqual(DEFAULT_PLAN);
});

it("an unknown step type: FAILED, and the reason names it (the board's 'done when')", () => {
  expect(reason([{ id: "s", type: "web_search", args: { query: "fees" } }])).toMatch(/plan\[0\]\.type: unknown step type "web_search" \(known: .*llm_summarize/);
});

it("the classic planner slip, a misspelled arg: caught before any step runs", () => {
  const r = reason([{ id: "s", type: "llm_summarize", args: { content: "page", focus: "fees" } }]);
  expect(r).toMatch(/plan\[0\]\.args: missing "text"/);
  expect(r).toMatch(/plan\[0\]\.args: unknown arg "content"/);
});

it("checks literal arg values now, and leaves reference values for run time", () => {
  const email = (guarantee: string, to = "boss@example.com") => [report, { id: "e", type: "send_email", args: { to, brief: "$report", guarantee } }];
  expect(reason(email("EXACTLY_ONCE"))).toMatch(/plan\[1\]\.args\.guarantee: invalid value/);
  expect(validatePlan(email("AT_LEAST_ONCE", "$input.boss"), { ...input, boss: "b@example.com" }, 200)).toHaveLength(2); // $refs: checked when resolved
});

it("forEach must name a list in the task input; ids are unique; the plan has a shape", () => {
  expect(reason([{ forEach: "$input.schools", as: "s", do: [report] }])).toMatch(/forEach: must be "\$input\.<a list in the task input>"/);
  expect(reason([report, report])).toMatch(/plan\[1\]\.id: "report" is used twice/);
  expect(reason([])).toMatch(/plan: must be a non-empty list/);
  expect(reason({ steps: [] })).toMatch(/plan: must be a non-empty list/);
  expect(reason(["summarise everything"])).toMatch(/plan\[0\]: must be \{ id, type, args \} or \{ forEach, as, do \}/);
});

it("the expanded size counts loops (300 sources × 1 step + report + make_plan) against max_steps", () => {
  const big = { sources: Array.from({ length: 300 }, (_, i) => `s${i}`) };
  expect(reason(DEFAULT_PLAN, big, 200)).toMatch(/expands to 301 steps.*max_steps \(200\)/);
  expect(validatePlan(DEFAULT_PLAN, big, 302)).toEqual(DEFAULT_PLAN); // 301 + make_plan = 302: fits exactly
});

it("reports every problem at once, not just the first", () => {
  const r = reason([{ id: "a", type: "nope", args: {} }, { id: "a", type: "write_report", args: {} }]);
  expect(r.split("; ")).toHaveLength(3); // unknown type; "a" used twice; missing "from"
});

// PHX-051b: references must point at something that exists at that point in the plan.
const summary = (text: string) => ({ id: "summary", type: "llm_summarize", args: { text, focus: "fees" } });
const loop = (...steps: object[]) => ({ forEach: "$input.sources", as: "source", do: steps });

it.each([
  ["$id: an earlier step", [report, { id: "r2", type: "write_report", args: { from: ["$report"] } }]],
  ["$id[*]: a loop that already ran", [loop(summary("{{source}}")), { id: "r", type: "write_report", args: { from: "$summary[*]" } }]],
  ["{{name}} and $id inside the loop body", [loop(summary("{{source}}"), { id: "r", type: "write_report", args: { from: ["$summary.text"] } })]],
  ["$input.x: a key of the task input", [summary("$input.sources")]],
])("accepts %s", (_, plan) => expect(validatePlan(plan, input, 200)).toEqual(plan));

it.each([
  ["the step itself", [{ id: "r", type: "write_report", args: { from: ["$r"] } }], /\$r refers to "r", not an earlier step/],
  ["a later or unknown step", [{ id: "r", type: "write_report", args: { from: ["$nothing"] } }], /\$nothing refers to "nothing", not an earlier step/],
  ["a loop step without [*] after the loop", [loop(summary("{{source}}")), { id: "r", type: "write_report", args: { from: ["$summary"] } }], /refers to "summary", not an earlier step/],
  ["[*] on a step that isn't in a finished loop", [report, { id: "r", type: "write_report", args: { from: "$report[*]" } }], /needs "report" from a loop that ran earlier/],
  ["{{name}} outside its loop", [summary("{{source}}")], /\{\{source\}\} is not an enclosing loop's "as"/],
  ["$input key that doesn't exist", [summary("$input.schools")], /\$input\.schools is not in the task input/],
  ["a $ string that isn't a reference", [summary("$ 5 per meal")], /is not a reference/],
])("rejects a reference to %s", (_, plan, why) => expect(reason(plan)).toMatch(why));
