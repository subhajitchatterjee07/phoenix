import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { config } from "../config.js";
import { Fenced, PermanentError, TransientError } from "../step.js";

export type McpSettings = { servers: Record<string, string>; allowlist: Record<string, string[]> };

/**
 * The MCP client (PHX-057, LLD §6.3). Only { server → [tools] } in the allowlist can be called;
 * anything else is permanent, before any connection. One connection per call: the servers are
 * stateless, and a call runs once per step (replay reads the saved result, never the server).
 * Errors follow LLD §4.3: unreachable or timed out → transient; a tool error result (the
 * servers also report bad arguments and unknown tools this way) → permanent; our own abort → Fenced.
 */
export function createMcp(settings: McpSettings) {
  return {
    async callTool(server: string, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
      const url = settings.servers[server];
      if (!settings.allowlist[server]?.includes(tool) || !url) throw new PermanentError(`mcp: ${server}/${tool} is not in MCP_ALLOWLIST`);
      const client = new Client({ name: "phoenix-worker", version: "1.0.0" });
      const opts = signal ? { signal } : {};
      try {
        await client.connect(new StreamableHTTPClientTransport(new URL(url)), opts);
        const res = await client.callTool({ name: tool, arguments: args }, undefined, opts);
        if (res.isError) throw new PermanentError(`mcp ${server}/${tool}: ${JSON.stringify(res.content).slice(0, 300)}`);
        const s = res.structuredContent as Record<string, unknown> | undefined;
        // Python FastMCP wraps a non-object return (calculate → 14) as { result: 14 }.
        if (s) return Object.keys(s).length === 1 && "result" in s ? s.result : s;
        return res.content;
      } catch (err) {
        if (err instanceof PermanentError) throw err;
        if (signal?.aborted) throw new Fenced(`mcp ${server}/${tool}: aborted, this worker lost its lease`);
        throw new TransientError(`mcp ${server}/${tool}: ${(err as Error).message}`); // refused, reset, timeout, 5xx
      } finally {
        await client.close().catch(() => {});
      }
    },
  };
}

export const mcp = createMcp({ servers: { "phoenix-tools": config.MCP_TOOLS_URL }, allowlist: config.MCP_ALLOWLIST });
