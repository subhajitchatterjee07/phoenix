import { z } from "zod";
import { REGISTRY, STEP_TYPES } from "./registry.js";
import { step, TaskFailed, TransientError, type StepContext } from "./step.js";
import type { ChatMessage, LlmCall, LlmReply } from "./tools/llm.js";

type Llm = { chat(messages: ChatMessage[], call: LlmCall): Promise<LlmReply> };

/** The fake LLM recognises a planner request by this (testing/fake-llm.ts; a test keeps them equal). */
export const PLANNER_MARKER = "PHOENIX PLANNER v1";

/** The planner's instructions: the plan format (PLAN_FORMAT.md) and every registry type's args. */
export function plannerPrompt(): string {
  const types = STEP_TYPES.map((t) => `- ${t}: args ${JSON.stringify(z.toJSONSchema(REGISTRY[t].args))}`);
  return [
    PLANNER_MARKER,
    "Plan the task as a JSON array of steps. Reply with the JSON only.",
    'A step: { "id": "<name>", "type": "<step type>", "args": { ... } }.',
    'A loop: { "forEach": "$input.<list>", "as": "<name>", "do": [ steps ] }.',
    'Values: "$input.x" = task input; "$<id>" = an earlier step\'s result; "$<id>[*]" = all results of a step in a loop; "{{name}}" = the current loop element.',
    "Step types:",
    ...types,
  ].join("\n");
}

/**
 * Step 1 of workflow v2 (PLAN_FORMAT.md): ask the LLM for a plan, saved like any step, so a
 * replay gets the identical plan and never asks again. A reply that isn't JSON is asked again
 * (D-46: model output varies); 5 bad replies end the task. Validation: PHX-051.
 */
export async function makePlan(ctx: StepContext, task: { goal: string; input: unknown }, llm: Llm): Promise<unknown> {
  const planned = await step(ctx, "make_plan", { goal: task.goal, input: task.input }, async (a, meta) => {
    const messages: ChatMessage[] = [
      { role: "system", content: plannerPrompt() },
      { role: "user", content: JSON.stringify({ goal: a.goal, input: a.input }) },
    ];
    const reply = await llm.chat(messages, { taskId: ctx.taskId, stepId: meta.stepId, signal: meta.signal });
    try {
      return { value: JSON.parse(reply.content) as unknown, tokens: reply.tokens };
    } catch {
      throw new TransientError(`planner reply is not JSON: ${reply.content.slice(0, 80)}`);
    }
  }, { provider: "llm" });
  if (!planned.ok) throw new TaskFailed(`no plan: ${planned.error}`);
  return planned.value;
}
