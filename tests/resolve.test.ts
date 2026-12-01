import { expect, it } from "vitest";
import { resolve } from "../src/resolve.js";

const scope = {
  input: { boss: "b@example.com", school: { name: "St. Mary's", fees: [100, 200] } },
  results: { summary: "the summary", approval: { decision: "APPROVED", decidedBy: "alice" } },
};

it.each([
  ["$input.x", "$input.boss", "b@example.com"],
  ["a nested input path", "$input.school.name", "St. Mary's"],
  ["a whole input object", "$input.school", { name: "St. Mary's", fees: [100, 200] }],
  ["$id: an earlier step's result", "$summary", "the summary"],
  ["$id.field", "$approval.decidedBy", "alice"],
  ["a literal string", "five dollars", "five dollars"],
  ["a literal number", 42, 42],
])("resolves %s", (_, value, expected) => expect(resolve(value, scope)).toEqual(expected));

it("resolves inside arrays and objects, and leaves literals alone", () => {
  expect(resolve({ from: ["$summary", "fixed text"], to: "$input.boss", n: 3 }, scope)).toEqual({
    from: ["the summary", "fixed text"], to: "b@example.com", n: 3,
  });
});

it("is pure: resolving the same args twice gives equal values and changes nothing", () => {
  const args = { text: "$summary", focus: "$input.school.name" };
  const before = JSON.stringify(scope);
  expect(resolve(args, scope)).toEqual(resolve(args, scope));
  expect(JSON.stringify(scope)).toBe(before);
});

it("a path that isn't there resolves to undefined (the registry schema then rejects it)", () => {
  expect(resolve("$input.school.address", scope)).toBeUndefined();
  expect(resolve("$summary.field", scope)).toBeUndefined();
});

// PHX-053: loops.
const looping = { ...scope, all: { summary: ["s1", "s2"] }, vars: { school: { name: "St. Mary's", city: "Pune" }, source: "text B" } };

it.each([
  ["$id[*]: every iteration's result, in order", "$summary[*]", ["s1", "s2"]],
  ["$id[*] before any iteration ran", "$report[*]", []],
  ["a whole-string {{name}}: keeps its type", "{{school}}", { name: "St. Mary's", city: "Pune" }],
  ["{{name.field}}", "{{school.name}}", "St. Mary's"],
  ["{{…}} inside text: interpolated", "{{school.name}} {{school.city}} school fees", "St. Mary's Pune school fees"],
  ["an object inside text: as JSON", "about {{school}}", `about {"name":"St. Mary's","city":"Pune"}`],
])("resolves %s", (_, value, expected) => expect(resolve(value, looping)).toEqual(expected));
