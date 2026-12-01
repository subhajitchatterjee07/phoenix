import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Fenced, PermanentError, TransientError } from "../src/step.js";
import { createWeb, isPublic, pageText, type Resolve } from "../src/tools/web.js";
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
  // A fake DNS for names the tests invent; anything else (none expected) would be a real lookup.
  const names: Record<string, string[]> = { "internal.test": ["10.0.0.5"], "mixed.test": ["93.184.216.34", "127.0.0.1"], "public.test": ["93.184.216.34"] };
  const resolve: Resolve = async (name) => (names[name] ?? []).map((address) => ({ address, family: 4 }));
  web = createWeb({ allowedHosts: [host, silentHost], timeoutMs: 200, searchUrl: `http://${host}/search` }, resolve);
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
  ["the cloud metadata service (an IP literal)", "http://169.254.169.254/latest/meta-data", /169\.254\.169\.254 is a private address/],
  ["IPv6 loopback", "http://[::1]/", /::1 is a private address/],
  ["IPv4 loopback written as IPv6", "http://[::ffff:127.0.0.1]/", /is a private address/],
  ["loopback written as a decimal number", "http://2130706433/", /127\.0\.0\.1 is a private address/],
  ["a name that resolves to a private IP", "http://internal.test/", /internal\.test resolves to 10\.0\.0\.5, a private address/],
  ["a name with one public and one private IP (rebinding-style)", "http://mixed.test/", /mixed\.test resolves to 127\.0\.0\.1, a private address/],
  ["a public host on a non-web port", "http://public.test:5432/", /port 5432 is not allowed/],
  ["a non-http scheme", "file:///etc/passwd", /only http\(s\)/],
  ["not a URL", "schools near me", /not a URL/],
])("refuses %s, permanently, before any connection", async (_, url, why) => {
  const fetching = web.fetchPage(url);
  await expect(fetching).rejects.toBeInstanceOf(PermanentError);
  await expect(fetching).rejects.toThrow(why);
});

it.each([
  ["8.8.8.8", true], ["93.184.216.34", true], ["2606:4700::1111", true],
  ["10.1.2.3", false], ["127.0.0.1", false], ["169.254.169.254", false], ["172.20.0.5", false], ["192.168.1.1", false],
  ["100.64.0.1", false], ["0.0.0.0", false], ["::1", false], ["fe80::1", false], ["fd00::1", false], ["::ffff:10.0.0.1", false],
])("isPublic(%s) = %s", (ip, expected) => {
  expect(isPublic(ip)).toBe(expected);
});

it("follows redirects, checking every hop: to an allowed page works; to a private host is refused; a loop stops", async () => {
  await fake.inject({ method: "POST", url: "/pages", payload: { "/after": "<p>landed</p>" } });
  const to = (target: string) => `http://${host}/redirect-to?url=${encodeURIComponent(target)}`;
  expect(await web.fetchPage(to(`http://${host}/after`))).toBe("landed");
  await expect(web.fetchPage(to("http://internal.test/admin"))).rejects.toThrow(/internal\.test resolves to 10\.0\.0\.5, a private address/);
  await expect(web.fetchPage(to("http://169.254.169.254/"))).rejects.toThrow(/private address/);
  await expect(web.fetchPage(`http://${host}/loop`)).rejects.toThrow(/more than 5 redirects/);
});

it("refuses a page that isn't text", async () => {
  await expect(web.fetchPage(`http://${host}/binary/report.pdf`)).rejects.toThrow(/not a text page \(application\/octet-stream\)/);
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
