import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import Fastify from "fastify";

// PHX-076: a fake web for fetch_page (and PHX-077's search). Any path is a page whose text is
// generated from the path, so it's the same on every fetch; POST /pages sets a path's content;
// /missing/* is a 404; /redirect/* is a 302 to a host outside any allowlist; /redirect-to?url=X is a
// 302 to X (PHX-079: redirects are followed and every hop re-checked); /binary/* isn't text. GET /search?q= is a
// search engine (PHX-077): 5 stable results per query linking to this server's own pages (built
// from the request's Host, so a worker that searched via fake-web:9003 gets fetchable links);
// POST /search { query: results } overrides a query (results change; replay must not). GET /stats counts
// requests per path; POST /faults sets 5xx / hang rates (0..1, rolled per request) like the fake LLM.
type Faults = { rate5xx: number; rateHang: number };

export function buildFakeWeb() {
  const app = Fastify();
  const pages = new Map<string, string>();
  const hits = new Map<string, number>();
  const searches = new Map<string, unknown[]>();
  let faults: Faults = { rate5xx: 0, rateHang: 0 };

  app.get<{ Querystring: { q?: string } }>("/search", async (req, reply) => {
    hits.set("/search", (hits.get("/search") ?? 0) + 1);
    if (Math.random() < faults.rate5xx) return reply.code(503).send("unavailable (fake)");
    const q = req.query.q ?? "";
    const slug = q.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    const results = searches.get(q) ?? (q ? Array.from({ length: 5 }, (_, i) => ({ title: `${q}: result ${i + 1}`, url: `http://${req.headers.host}/pages/${slug}/${i + 1}` })) : []);
    return { results };
  });
  app.post<{ Body: Record<string, unknown[]> }>("/search", async (req) => {
    for (const [query, results] of Object.entries(req.body ?? {})) searches.set(query, results);
    return { ok: true };
  });
  app.get("/*", async (req, reply) => {
    const path = req.url.split("?")[0]!;
    hits.set(path, (hits.get(path) ?? 0) + 1);
    if (Math.random() < faults.rateHang) return new Promise<never>(() => {}); // never answers
    if (Math.random() < faults.rate5xx) return reply.code(503).send("unavailable (fake)");
    if (path.startsWith("/missing/")) return reply.code(404).send("not found (fake)");
    if (path.startsWith("/redirect/")) return reply.redirect("http://evil.example/internal", 302);
    if (path === "/redirect-to") return reply.redirect(new URL(req.url, "http://x").searchParams.get("url") ?? "/", 302);
    if (path === "/loop") return reply.redirect("/loop", 302); // redirects to itself forever
    if (path.startsWith("/binary/")) return reply.type("application/octet-stream").send(Buffer.from([0, 1, 2]));
    const digest = createHash("sha256").update(path).digest("hex").slice(0, 8);
    const text = pages.get(path) ?? `<html><body><h1>Page ${path}</h1><p>Fake page ${digest}: facts about ${path}.</p></body></html>`;
    return reply.type("text/html").send(text);
  });
  app.post<{ Body: Record<string, string> }>("/pages", async (req) => {
    for (const [path, text] of Object.entries(req.body ?? {})) pages.set(path, text);
    return { ok: true };
  });
  app.post<{ Body: Partial<Faults> }>("/faults", async (req) => (faults = { ...faults, ...req.body }));
  app.get("/stats", async () => Object.fromEntries(hits));
  app.post("/reset", async () => {
    pages.clear();
    hits.clear();
    searches.clear();
    faults = { rate5xx: 0, rateHang: 0 };
    return { ok: true };
  });
  return app;
}

// CLI entry: npm run fake-web
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.FAKE_WEB_PORT ?? 9003);
  await buildFakeWeb().listen({ host: "0.0.0.0", port });
  console.log(`fake web on http://localhost:${port}`);
}
