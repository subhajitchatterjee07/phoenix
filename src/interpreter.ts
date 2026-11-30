import { z } from "zod";
import type { PlanItem } from "./plan.js";
import { REGISTRY } from "./registry.js";
import { resolve, type Scope } from "./resolve.js";
import { TaskFailed, type StepContext } from "./step.js";
import { RUNNERS, type Deps } from "./steps.js";

const missing = (reason: string) => `not available (${reason})`;

/**
 * Workflow v2 (PLAN_FORMAT.md): run a validated plan's steps in order. Each step's args are
 * resolved from the task input and earlier results, checked against the registry, and run as a
 * step (saved, so a replay re-pays nothing). When a step fails for good (D-48): a summary becomes
 * "not available (<reason>)" and the plan goes on; a report, approval or email failing, or a
 * report whose inputs all failed, fails the task. Loops: PHX-053.
 */
export async function runSteps(ctx: StepContext, plan: PlanItem[], scope: Scope, deps: Deps): Promise<void> {
  for (const item of plan) {
    if ("forEach" in item) throw new TaskFailed("loops in plans arrive with PHX-053");
    const args = REGISTRY[item.type].args.safeParse(resolve(item.args, scope));
    if (!args.success) throw new TaskFailed(`plan step "${item.id}" (${item.type}): ${z.prettifyError(args.error)}`);
    const inputs = item.type === "write_report" ? (args.data as { from: string[] }).from : [];
    if (inputs.length && inputs.every((s) => s.startsWith("not available ("))) {
      throw new TaskFailed(`plan step "${item.id}": every input failed, nothing to report on`);
    }
    const out = await RUNNERS[item.type](ctx, args.data as never, deps);
    if (!out.ok && item.type !== "llm_summarize") throw new TaskFailed(`plan step "${item.id}" (${item.type}) failed: ${out.error}`);
    scope.results[item.id] = out.ok ? out.value : missing(out.error);
  }
}
