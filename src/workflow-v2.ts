import { runSteps } from "./interpreter.js";
import { validatePlan } from "./plan.js";
import { makePlan } from "./planner.js";
import type { StepContext } from "./step.js";
import type { Llm } from "./steps.js";
import { llm as defaultLlm } from "./tools/llm.js";
import type { Task } from "./workflows.js";

/**
 * Workflow v2 (phase 7): the LLM plans the task from its goal and input (step 1, saved), the
 * plan is validated before anything is paid for, then the interpreter runs it. Returns the last
 * top-level step's result (usually the report).
 */
export async function runTaskV2(ctx: StepContext, task: Task, llm: Llm = defaultLlm): Promise<string> {
  const isObject = typeof task.input === "object" && task.input !== null && !Array.isArray(task.input);
  const input = (isObject ? task.input : {}) as Record<string, unknown>;
  const plan = validatePlan(await makePlan(ctx, { goal: task.goal, input }, llm), input, ctx.maxSteps);
  const scope = { input, results: {} as Record<string, unknown> };
  await runSteps(ctx, plan, scope, { llm, goal: task.goal });
  const last = Object.values(scope.results).at(-1);
  return typeof last === "string" ? last : JSON.stringify(last);
}
