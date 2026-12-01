import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { PermanentError, TransientError } from "../src/step.js";
import { createWeb } from "../src/tools/web.js";

// PHX-080: web_search on Tavily's REST API, against a local stand-in that records each request.
let seen: { headers: IncomingHttpHeaders; body: unknown }[] = [];
let reply: { status: number; body: unknown; headers?: Record<string, string> } = { status: 200, body: {} };
const tavily = createServer((req, res) => {
  let raw = "";
  req.on("data", (c: Buffer) => (raw += c.toString()));
  req.on("end", () => {
    seen.push({ headers: req.headers, body: JSON.parse(raw || "null") });
    res.writeHead(reply.status, { "content-type": "application/json", ...reply.headers }).end(JSON.stringify(reply.body));
  });
});
let url = "";
const web = (tavilyKey?: string) => createWeb({ allowedHosts: [], timeoutMs: 2_000, searchUrl: url, search: "tavily", tavilyKey });
const RESULTS = { results: [
  { title: "NVIDIA market cap", url: "https://example.com/nvda", content: `NVIDIA is worth $4T. ${"x".repeat(600)}`, score: 0.9 },
  { title: "Oracle", url: "https://example.com/orcl", score: 0.8 },
] };

beforeAll(async () => {
  await new Promise<void>((done) => tavily.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${(tavily.address() as AddressInfo).port}/search`;
});
afterAll(() => tavily.close());
beforeEach(() => {
  seen = [];
  reply = { status: 200, body: RESULTS };
});

it("keyless by default: POSTs the query with the keyless header and no key; keeps title, url and a 500-char snippet", async () => {
  expect(await web().search("NVIDIA valuation")).toEqual({
    query: "NVIDIA valuation",
    results: [
      { title: "NVIDIA market cap", url: "https://example.com/nvda", snippet: `NVIDIA is worth $4T. ${"x".repeat(479)}` },
      { title: "Oracle", url: "https://example.com/orcl" }, // no content, no snippet; score is dropped
    ],
    topUrl: "https://example.com/nvda",
  });
  expect(seen[0]!.body).toEqual({ query: "NVIDIA valuation", max_results: 5 });
  expect(seen[0]!.headers["x-tavily-access-mode"]).toBe("keyless");
  expect(seen[0]!.headers.authorization).toBeUndefined();
});

it("with TAVILY_API_KEY: sends it as a Bearer token, and not the keyless header", async () => {
  await web("tvly-test-key").search("q");
  expect(seen[0]!.headers.authorization).toBe("Bearer tvly-test-key");
  expect(seen[0]!.headers["x-tavily-access-mode"]).toBeUndefined();
});

it("errors: a bad key (401) and no results are permanent; a rate limit (429) is transient", async () => {
  reply = { status: 401, body: { detail: "invalid key" } };
  await expect(web("bad").search("q")).rejects.toBeInstanceOf(PermanentError);
  reply = { status: 429, body: {}, headers: { "retry-after": "2" } };
  await expect(web().search("q")).rejects.toBeInstanceOf(TransientError);
  reply = { status: 200, body: { results: [] } };
  await expect(web().search("nothing")).rejects.toThrow(/no results/);
});
