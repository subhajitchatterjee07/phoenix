import { runSteps } from "./interpreter.js";
import { validatePlan } from "./plan.js";
import { makePlan } from "./planner.js";
import { requestApproval, TaskFailed, type StepContext } from "./step.js";
import type { Llm } from "./steps.js";
import { llm as defaultLlm } from "./tools/llm.js";
import type { Task } from "./workflows.js";

/**
 * Workflow v2 (phase 7): the LLM plans the task from its goal and input (step 1, saved), the
 * plan is validated before anything is paid for, then the interpreter runs it. Returns the last
 * top-level step's result (usually the report).
 */
/** Approval mode: the steps that act (reach outside, or cost real effort) wait for an OK. */
export const GATED: ReadonlySet<string> = new Set(["web_search", "fetch_page", "calculate", "mcp_tool", "send_email"]);

export async function runTaskV2(ctx: StepContext, task: Task & { mode?: string }, llm: Llm = defaultLlm): Promise<string> {
  const isObject = typeof task.input === "object" && task.input !== null && !Array.isArray(task.input);
  const input = (isObject ? task.input : {}) as Record<string, unknown>;
  let plan = validatePlan(await makePlan(ctx, { goal: task.goal, input }, llm), input, ctx.maxSteps);
  const approve = task.mode === "approve";
  // Approval mode (PHX-085): the reviewer approves, rejects, or asks for changes. Each review and
  // each revised plan is a saved step, so a replay takes the same turns.
  while (approve) {
    const d = await requestApproval(ctx, { kind: "plan", plan });
    if (d.decision === "APPROVED") break;
    if (d.decision === "REJECTED") throw new TaskFailed(`plan rejected by ${d.decidedBy}`);
    plan = validatePlan(await makePlan(ctx, { goal: task.goal, input }, llm, { previous: plan, feedback: d.comment ?? "" }), input, ctx.maxSteps);
  }
  const scope = { input, results: {} as Record<string, unknown> };
  await runSteps(ctx, plan, scope, { llm, goal: task.goal, ...(approve ? { gate: GATED } : {}) });
  const last = Object.values(scope.results).at(-1);
  return typeof last === "string" ? last : JSON.stringify(last);
}
