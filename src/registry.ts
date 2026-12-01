import { z } from "zod";

/**
 * LLD §6.1, as built (D-45): the step types the planner may put in a plan. Args are checked
 * AFTER the interpreter resolves references (PLAN_FORMAT.md: `$page`, `$fees[*]`), so each
 * schema describes exactly what the step receives, and what input_hash fingerprints. A type
 * joins only with the phase that implements it.
 */
export const REGISTRY = {
  web_search: { args: z.object({ query: z.string().min(1) }), sideEffect: null }, // PHX-077: → { results, topUrl }
  fetch_page: { args: z.object({ url: z.url() }), sideEffect: null }, // PHX-076: url → page text
  calculate: { args: z.object({ expression: z.string().min(1) }), sideEffect: null }, // PHX-058: phoenix-tools, → a number
  // PHX-058: any allowlisted read-only MCP tool (MCP_ALLOWLIST); a tool that changes things needs its own outbox type.
  mcp_tool: { args: z.object({ server: z.string().min(1), tool: z.string().min(1), input: z.record(z.string(), z.unknown()) }), sideEffect: null },
  // text: any earlier result (a page, a search result, a number); non-text is JSON-encoded (D-57, as D-54 for reports).
  llm_summarize: { args: z.object({ text: z.unknown().refine((v) => v != null && v !== "", "a non-empty value"), focus: z.string().min(1) }), sideEffect: null },
  write_report: { args: z.object({ from: z.array(z.unknown()).min(1) }), sideEffect: null }, // any results: text, numbers (calculate), objects (mcp_tool)
  request_approval: { args: z.object({ report: z.string().min(1) }), sideEffect: null },
  send_email: {
    args: z.object({ to: z.email(), brief: z.string().min(1), guarantee: z.enum(["AT_LEAST_ONCE", "AT_MOST_ONCE"]) }),
    sideEffect: "email",
  },
} as const;

export type StepType = keyof typeof REGISTRY;
export const STEP_TYPES = Object.keys(REGISTRY) as [StepType, ...StepType[]];
