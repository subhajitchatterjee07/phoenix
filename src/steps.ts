import type { z } from "zod";
import { REGISTRY, type StepType } from "./registry.js";
import { requestApproval, step, TaskFailed, type StepContext, type StepMeta, type StepResult } from "./step.js";
import type { ChatMessage, LlmCall, LlmReply } from "./tools/llm.js";
import { mcp as defaultMcp } from "./tools/mcp.js";
import { web as defaultWeb } from "./tools/web.js";

export type Llm = { chat(messages: ChatMessage[], call: LlmCall): Promise<LlmReply> };
export type Deps = {
  llm: Llm; goal: string; web?: Pick<typeof defaultWeb, "fetchPage" | "search">; mcp?: Pick<typeof defaultMcp, "callTool">;
  gate?: ReadonlySet<string>; // approval mode: these step types wait for an OK (PHX-085)
};
type Args<T extends StepType> = z.infer<(typeof REGISTRY)[T]["args"]>;

const LLM = { provider: "llm" }; // every LLM step shares the provider's cool-down (H5)
const ask = (llm: Llm, ctx: StepContext, meta: StepMeta, system: string, user: string) =>
  llm.chat([{ role: "system", content: system }, { role: "user", content: user }], { taskId: ctx.taskId, stepId: meta.stepId, signal: meta.signal })
    .then((r) => ({ value: r.content, tokens: r.tokens }));

/** How each registry type runs, as a step (LLD §6.1). Workflow v2's interpreter calls these. */
export const RUNNERS: { [T in StepType]: (ctx: StepContext, args: Args<T>, deps: Deps) => Promise<StepResult<unknown>> } = {
  web_search: (ctx, args, { web = defaultWeb }) =>
    step(ctx, "web_search", args, async (a, m) => ({ value: await web.search(a.query, m.signal) })), // saved: replay won't re-search
  fetch_page: (ctx, args, { web = defaultWeb }) =>
    step(ctx, "fetch_page", args, async (a, m) => ({ value: await web.fetchPage(a.url, m.signal) })),
  calculate: (ctx, args, { mcp = defaultMcp }) =>
    step(ctx, "calculate", args, async (a, m) => ({ value: await mcp.callTool("phoenix-tools", "calculate", { expression: a.expression }, m.signal) })),
  mcp_tool: (ctx, args, { mcp = defaultMcp }) =>
    step(ctx, "mcp_tool", args, async (a, m) => ({ value: await mcp.callTool(a.server, a.tool, a.input, m.signal) })),
  llm_summarize: (ctx, args, { llm }) =>
    step(ctx, "llm_summarize", args, (a, m) => ask(llm, ctx, m, `Summarise the text in two sentences. Focus on: ${a.focus}`, typeof a.text === "string" ? a.text : JSON.stringify(a.text)), LLM),
  write_report: (ctx, args, { llm, goal }) =>
    step(ctx, "write_report", args, (a, m) =>
      ask(llm, ctx, m, `Write a short report that answers: ${goal}`, a.from.map((s, i) => `Source ${i + 1}: ${typeof s === "string" ? s : JSON.stringify(s)}`).join("\n")), LLM),
  request_approval: async (ctx, args) => {
    const d = await requestApproval(ctx, args); // may Suspend: the task parks until someone decides
    if (d.decision !== "APPROVED") throw new TaskFailed(`rejected by ${d.decidedBy}: ${d.comment ?? "no comment"}`);
    return { ok: true, value: d };
  },
  send_email: (ctx, args, { llm, goal }) =>
    step(ctx, "send_email", args, (a, m) => ask(llm, ctx, m, "Write a short email that delivers this brief.", a.brief), {
      ...LLM,
      outbox: (body) => ({ kind: "email", guarantee: args.guarantee, recipient: args.to, payload: { subject: goal, body } }),
    }),
};
