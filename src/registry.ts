import { z } from "zod";

/**
 * LLD §6.1, as built (D-45): the step types the planner may put in a plan. Args are checked
 * AFTER the interpreter resolves references (PLAN_FORMAT.md: `$page`, `$fees[*]`), so each
 * schema describes exactly what the step receives, and what input_hash fingerprints. A type
 * joins only with the phase that implements it (calculate, mcp_tool, ... in 7b).
 */
export const REGISTRY = {
  web_search: { args: z.object({ query: z.string().min(1) }), sideEffect: null }, // PHX-077: → { results, topUrl }
  fetch_page: { args: z.object({ url: z.url() }), sideEffect: null }, // PHX-076: url → page text
  llm_summarize: { args: z.object({ text: z.string().min(1), focus: z.string().min(1) }), sideEffect: null },
  write_report: { args: z.object({ from: z.array(z.string()).min(1) }), sideEffect: null },
  request_approval: { args: z.object({ report: z.string().min(1) }), sideEffect: null },
  send_email: {
    args: z.object({ to: z.email(), brief: z.string().min(1), guarantee: z.enum(["AT_LEAST_ONCE", "AT_MOST_ONCE"]) }),
    sideEffect: "email",
  },
} as const;

export type StepType = keyof typeof REGISTRY;
export const STEP_TYPES = Object.keys(REGISTRY) as [StepType, ...StepType[]];
