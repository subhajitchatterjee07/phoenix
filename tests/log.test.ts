import { hostname } from "node:os";
import { expect, it } from "vitest";
import { createLog } from "../src/log.js";

it("one JSON object per line, with workerId and an ISO time; a child adds taskId and fencingToken", () => {
  const lines: string[] = [];
  const log = createLog({ write: (line: string) => void lines.push(line) });
  log.child({ taskId: 7, fencingToken: 3 }).warn("task 7 dropped by w1: not mine any more");
  expect(lines).toHaveLength(1);
  const entry = JSON.parse(lines[0]!);
  expect(entry).toMatchObject({ workerId: hostname(), taskId: 7, fencingToken: 3, msg: "task 7 dropped by w1: not mine any more" });
  expect(new Date(entry.time).toISOString()).toBe(entry.time);
});
