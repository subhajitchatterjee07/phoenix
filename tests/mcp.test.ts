import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import { Fenced, PermanentError, TransientError } from "../src/step.js";
import { createMcp } from "../src/tools/mcp.js";

// A real MCP server over Streamable HTTP, stateless like phoenix-tools (a new server per request).
let calls = 0;
function tools() {
  const server = new McpServer({ name: "test-tools", version: "1" });
  server.registerTool("calculate", { inputSchema: { expression: z.string() } }, async ({ expression }) => {
    calls++;
    const value = expression === "2*(3+4)" ? 14 : NaN;
    return { content: [{ type: "text", text: String(value) }], structuredContent: { result: value } };
  });
  server.registerTool("stats", { inputSchema: {} }, async () => {
    calls++;
    return { content: [], structuredContent: { mean: 2, median: 2 } };
  });
  server.registerTool("refuse", { inputSchema: {} }, async () => {
    calls++;
    return { content: [{ type: "text", text: "not allowed in a calculation" }], isError: true };
  });
  server.registerTool("hang", { inputSchema: {} }, async () => {
    calls++;
    return new Promise<never>(() => {});
  });
  return server;
}
const http: Server = createServer(async (req, res) => {
  const transport = new StreamableHTTPServerTransport({}); // no sessionIdGenerator: stateless
  res.on("close", () => void transport.close());
  await tools().connect(transport);
  await transport.handleRequest(req, res);
});
let url = "";
let mcp: ReturnType<typeof createMcp>;
const ALL = ["calculate", "stats", "refuse", "hang", "missing"];

beforeAll(async () => {
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  mcp = createMcp({ servers: { tools: url, down: "http://127.0.0.1:1/mcp" }, allowlist: { tools: ALL, down: ["calculate"], unmapped: ["calculate"] } });
});
afterAll(() => {
  http.closeAllConnections();
  http.close();
});
beforeEach(() => {
  calls = 0;
});

it("an allowed tool works: calculate('2*(3+4)') → 14 (FastMCP's { result } wrapper unwrapped)", async () => {
  expect(await mcp.callTool("tools", "calculate", { expression: "2*(3+4)" })).toBe(14);
  expect(await mcp.callTool("tools", "stats", {})).toEqual({ mean: 2, median: 2 }); // an object stays an object
});

it.each([
  ["a tool not listed for its server", "tools", "drop_table"],
  ["a server not in the allowlist", "elsewhere", "calculate"],
  ["a listed server with no URL", "unmapped", "calculate"],
])("refuses %s, permanently, before any call", async (_, server, tool) => {
  const calling = mcp.callTool(server, tool, {});
  await expect(calling).rejects.toBeInstanceOf(PermanentError);
  await expect(calling).rejects.toThrow(/not in MCP_ALLOWLIST/);
  expect(calls).toBe(0);
});

it("a tool error result and a tool the server doesn't have are permanent (LLD §4.3)", async () => {
  await expect(mcp.callTool("tools", "refuse", {})).rejects.toThrow(PermanentError);
  await expect(mcp.callTool("tools", "refuse", {})).rejects.toThrow(/not allowed in a calculation/);
  await expect(mcp.callTool("tools", "missing", {})).rejects.toBeInstanceOf(PermanentError);
});

it("an unreachable server is transient; our own abort (lease lost) is Fenced", async () => {
  await expect(mcp.callTool("down", "calculate", { expression: "1" })).rejects.toBeInstanceOf(TransientError);
  const lost = new AbortController();
  const calling = mcp.callTool("tools", "hang", {}, lost.signal);
  await expect.poll(() => calls).toBe(1);
  lost.abort();
  await expect(calling).rejects.toBeInstanceOf(Fenced);
});
