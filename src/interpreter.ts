import { z } from "zod";
import type { PlanItem } from "./plan.js";
import { REGISTRY } from "./registry.js";
import { resolve, type Scope } from "./resolve.js";
import { requestApproval, TaskFailed, type StepContext } from "./step.js";
import { RUNNERS, type Deps } from "./steps.js";

const missing = (reason: string) => `not available (${reason})`;
/** Steps whose permanent failure becomes "not available" instead of failing the task (D-48, D-52). */
const DEGRADES = new Set(["llm_summarize", "fetch_page", "web_search", "calculate", "mcp_tool"]);

/**
 * Workflow v2 (PLAN_FORMAT.md): run a validated plan's steps in order. Each step's args are
 * resolved from the task input and earlier results, checked against the registry, and run as a
 * step (saved, so a replay re-pays nothing). When a step fails for good (D-48): a summary or a fetched page becomes
 * "not available (<reason>)" and the plan goes on; a report, approval or email failing, or a
 * report whose inputs all failed, fails the task. A loop runs its body once per element, in
 * input order, so the step ids are the same on every replay.
 */
export async function runSteps(ctx: StepContext, plan: PlanItem[], scope: Scope, deps: Deps): Promise<void> {
  scope.all ??= {}; // shared by every loop body: $id[*] collects across iterations
  for (const item of plan) {
    if ("forEach" in item) {
      for (const element of resolve(item.forEach, scope) as unknown[]) { // validatePlan: a list in the input
        await runSteps(ctx, item.do, { ...scope, results: { ...scope.results }, vars: { ...scope.vars, [item.as]: element } }, deps);
      }
      continue;
    }
    const args = REGISTRY[item.type].args.safeParse(resolve(item.args, scope));
    if (!args.success) throw new TaskFailed(`plan step "${item.id}" (${item.type}): ${z.prettifyError(args.error)}`);
    const inputs = item.type === "write_report" ? (args.data as { from: unknown[] }).from : [];
    if (inputs.length && inputs.every((s) => typeof s === "string" && s.startsWith("not available ("))) {
      throw new TaskFailed(`plan step "${item.id}": every input failed, nothing to report on`);
    }
    if (deps.gate?.has(item.type)) {
      // Approval mode (PHX-085): ask before a step that acts. A "no" skips it: later steps that use
      // it get "not available (skipped by …)", like a failed fetch, and the task goes on.
      const d = await requestApproval(ctx, { kind: "step", stepType: item.type, args: args.data });
      if (d.decision !== "APPROVED") {
        scope.results[item.id] = missing(`skipped by ${d.decidedBy}`);
        (scope.all[item.id] ??= []).push(scope.results[item.id]);
        continue;
      }
    }
    const out = await RUNNERS[item.type](ctx, args.data as never, deps);
    if (!out.ok && !DEGRADES.has(item.type)) throw new TaskFailed(`plan step "${item.id}" (${item.type}) failed: ${out.error}`);
    const value = out.ok ? out.value : missing(out.error);
    scope.results[item.id] = value;
    (scope.all[item.id] ??= []).push(value);
  }
}
