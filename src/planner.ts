import { z } from "zod";
import { validatePlan } from "./plan.js";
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
/** Corrections the planner gets after an invalid plan, inside the same step (PHX-084, D-60). */
export const PLAN_CORRECTIONS = 2;

/** A reviewer's change request (PHX-085): the plan they saw, and what they want different. */
export type Revision = { previous: unknown; feedback: string };

export async function makePlan(ctx: StepContext, task: { goal: string; input: unknown }, llm: Llm, revision?: Revision): Promise<unknown> {
  // A revision is its own saved step (its args include the old plan and the feedback), so replay
  // walks plan → review → revised plan → review exactly as it happened.
  const planned = await step(ctx, "make_plan", { goal: task.goal, input: task.input, ...(revision ? { revision } : {}) }, async (a, meta) => {
    const messages: ChatMessage[] = [
      { role: "system", content: plannerPrompt() },
      { role: "user", content: JSON.stringify({ goal: a.goal, input: a.input }) },
      ...(revision ? [
        { role: "assistant" as const, content: JSON.stringify(revision.previous) },
        { role: "user" as const, content: `The reviewer wants changes: ${revision.feedback}. Return the revised plan, JSON only.` },
      ] : []),
    ];
    let tokens = 0;
    for (let tries = 0; ; tries++) {
      const reply = await llm.chat(messages, { taskId: ctx.taskId, stepId: meta.stepId, signal: meta.signal });
      tokens += reply.tokens;
      let plan: unknown;
      try {
        plan = JSON.parse(reply.content) as unknown;
      } catch {
        throw new TransientError(`planner reply is not JSON: ${reply.content.slice(0, 80)}`);
      }
      // Self-correction: validate before saving, so only a valid plan becomes step 1. If it's still
      // invalid after the corrections, the last plan is saved and the caller's validatePlan fails the task.
      const input = (a.input ?? {}) as Record<string, unknown>;
      let problem: string | undefined;
      try {
        validatePlan(plan, input, ctx.maxSteps);
      } catch (err) {
        problem = (err as Error).message;
      }
      if (!problem || tries === PLAN_CORRECTIONS) return { value: plan, tokens };
      messages.push({ role: "assistant", content: reply.content },
        { role: "user", content: `That plan was rejected: ${problem}. Return a corrected plan, JSON only.` });
    }
  }, { provider: "llm" });
  if (!planned.ok) throw new TaskFailed(`no plan: ${planned.error}`);
  return planned.value;
}
