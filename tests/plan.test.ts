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
  expect(reason([{ id: "s", type: "web_search", args: { query: "fees" } }])).toMatch(/plan\[0\]\.type: unknown step type "web_search" \(known: llm_summarize/);
});

it("the classic planner slip, a misspelled arg: caught before any step runs", () => {
  const r = reason([{ id: "s", type: "llm_summarize", args: { content: "page", focus: "fees" } }]);
  expect(r).toMatch(/plan\[0\]\.args: missing "text"/);
  expect(r).toMatch(/plan\[0\]\.args: unknown arg "content"/);
});

it("checks literal arg values now, and leaves reference values for run time", () => {
  const email = (guarantee: string, to = "boss@example.com") => [{ id: "e", type: "send_email", args: { to, brief: "$report", guarantee } }];
  expect(reason(email("EXACTLY_ONCE"))).toMatch(/plan\[0\]\.args\.guarantee: invalid value/);
  expect(validatePlan(email("AT_LEAST_ONCE", "$input.boss"), input, 200)).toHaveLength(1); // $refs: checked when resolved
});

it("forEach must name a list in the task input; ids are unique; the plan has a shape", () => {
  expect(reason([{ forEach: "$input.schools", as: "s", do: [report] }])).toMatch(/forEach: must be "\$input\.<a list in the task input>"/);
  expect(reason([report, report])).toMatch(/plan\[1\]\.id: "report" is used twice/);
  expect(reason([])).toMatch(/plan: must be a non-empty list/);
  expect(reason({ steps: [] })).toMatch(/plan: must be a non-empty list/);
  expect(reason(["summarise everything"])).toMatch(/plan\[0\]: must be \{ id, type, args \} or \{ forEach, as, do \}/);
});
