import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Fenced, PermanentError, TransientError } from "../src/step.js";
import { createWeb, pageText } from "../src/tools/web.js";
import { buildFakeWeb } from "../testing/fake-web.js";

const fake = buildFakeWeb();
const silent: Server = createServer(() => {}); // accepts, never answers
let host = "";
let silentHost = "";
let web: ReturnType<typeof createWeb>;

beforeAll(async () => {
  host = new URL(await fake.listen({ host: "127.0.0.1", port: 0 })).host;
  await new Promise<void>((done) => silent.listen(0, "127.0.0.1", done));
  silentHost = `127.0.0.1:${(silent.address() as AddressInfo).port}`;
  web = createWeb({ allowedHosts: [host, silentHost], timeoutMs: 200, searchUrl: `http://${host}/search` });
});
afterAll(async () => {
  await fake.close();
  silent.closeAllConnections();
  silent.close();
});

it("fetches an allowed page and returns its visible text: tags, scripts and extra spaces gone", async () => {
  await fake.inject({ method: "POST", url: "/pages", payload: { "/fees": "<html><script>x=1</script><h1>Fees</h1>\n<p>Lunch:   40 INR</p></html>" } });
  expect(await web.fetchPage(`http://${host}/fees`)).toBe("Fees Lunch: 40 INR");
});

it("caps the text at 20,000 characters (results must stay under the 64 KB inline limit)", () => {
  const text = pageText(`<p>${"a".repeat(30_000)}</p>`);
  expect(text).toHaveLength(20_000 + " […truncated]".length);
});

it.each([
  ["a host that isn't allowed (SSRF: the metadata service)", "http://169.254.169.254/latest/meta-data", /host 169\.254\.169\.254 is not in WEB_ALLOWED_HOSTS/],
  ["an internal service", "http://postgres:5432/", /host postgres:5432 is not in WEB_ALLOWED_HOSTS/],
  ["a non-http scheme", "file:///etc/passwd", /only http\(s\)/],
  ["not a URL", "schools near me", /not a URL/],
])("refuses %s, permanently, before any request", async (_, url, why) => {
  const before = (await fake.inject({ url: "/stats" })).json();
  const fetching = web.fetchPage(url);
  await expect(fetching).rejects.toBeInstanceOf(PermanentError);
  await expect(fetching).rejects.toThrow(why);
  expect((await fake.inject({ url: "/stats" })).json()).toEqual(before);
});

it("does not follow a redirect (an allowed host must not bounce us to another host)", async () => {
  await expect(web.fetchPage(`http://${host}/redirect/x`)).rejects.toThrow(/HTTP 302 redirect not followed/);
});

it("a 404 is permanent; a 503 and a timeout are transient; our own abort is Fenced", async () => {
  await expect(web.fetchPage(`http://${host}/missing/x`)).rejects.toBeInstanceOf(PermanentError);
  await fake.inject({ method: "POST", url: "/faults", payload: { rate5xx: 1 } });
  await expect(web.fetchPage(`http://${host}/x`)).rejects.toBeInstanceOf(TransientError);
  await fake.inject({ method: "POST", url: "/faults", payload: { rate5xx: 0 } });
  await expect(web.fetchPage(`http://${silentHost}/x`)).rejects.toBeInstanceOf(TransientError);
  const lost = new AbortController();
  const fetching = web.fetchPage(`http://${silentHost}/x`, lost.signal);
  lost.abort();
  await expect(fetching).rejects.toBeInstanceOf(Fenced);
});

// PHX-077: web_search.
it("search: up to 5 ranked results and the top URL, which is fetchable (same host, allowed)", async () => {
  const found = await web.search("St. Mary's Pune fees");
  expect(found.results).toHaveLength(5);
  expect(found.topUrl).toBe(`http://${host}/pages/st-mary-s-pune-fees/1`);
  expect(await web.fetchPage(found.topUrl)).toMatch(/st-mary-s-pune-fees\/1/);
});

it("search: no results is permanent; a 503 is transient", async () => {
  await fake.inject({ method: "POST", url: "/search", payload: { "nothing here": [] } });
  await expect(web.search("nothing here")).rejects.toThrow(/no results/);
  await fake.inject({ method: "POST", url: "/faults", payload: { rate5xx: 1 } });
  await expect(web.search("fees")).rejects.toBeInstanceOf(TransientError);
  await fake.inject({ method: "POST", url: "/faults", payload: { rate5xx: 0 } });
});
