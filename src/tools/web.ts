import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { config } from "../config.js";
import { classifyHttp, Fenced, PermanentError, TransientError } from "../step.js";

export type WebSettings = { allowedHosts: string[]; timeoutMs: number; searchUrl: string; search?: "fake" | "tavily"; tavilyKey?: string | undefined };
export const TAVILY_SEARCH_URL = "https://api.tavily.com/search";
export type SearchResult = { query: string; results: { title: string; url: string; snippet?: string }[]; topUrl: string };
const MAX_CHARS = 20_000; // well under INLINE_RESULT_MAX_BYTES (64 KB, B-11)

/** Visible text of a page: tags dropped, whitespace collapsed, capped. */
export function pageText(html: string): string {
  const text = html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)} […truncated]` : text;
}

type Address = { address: string; family: number };
export type Resolve = (host: string) => Promise<Address[]>;

/** Never fetched unless listed in WEB_ALLOWED_HOSTS: loopback, private, link-local (the cloud metadata service), CGNAT, multicast, reserved. */
const PRIVATE = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) PRIVATE.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["64:ff9b::", 96]] as const) PRIVATE.addSubnet(net, bits, "ipv6");
export const isPublic = (ip: string) => !PRIVATE.check(ip, isIP(ip) === 6 ? "ipv6" : "ipv4"); // ::ffff:10.0.0.1 counts as 10.0.0.1

const MAX_REDIRECTS = 5;
const MAX_BYTES = 2_000_000; // read at most this much of a page; pageText keeps 20,000 characters of it
const TEXT = /^(text\/|application\/(xhtml\+xml|xml|json))/i;

/**
 * fetch_page's client (PHX-076, opened to the public web in PHX-079, D-56). A plan is written by an
 * LLM, so the URL is untrusted (SSRF). Hosts in WEB_ALLOWED_HOSTS (the fake web) are trusted as
 * listed. Any other host must be http(s) on port 80/443 and resolve ONLY to public IPs. The check
 * runs inside the connection's own DNS lookup, so the IP we check is the IP we connect to (no
 * DNS-rebinding gap). Redirects are followed by hand, each hop checked the same way. Errors come
 * back as LLD §4.3 types.
 */
export function createWeb(settings: WebSettings, resolve: Resolve = (host) => dns.lookup(host, { all: true })) {
  function get(target: URL, signal: AbortSignal): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
    const trusted = settings.allowedHosts.includes(target.host);
    const lookup: LookupFunction = (host, options, done) => {
      resolve(host).then((addrs) => {
        const bad = addrs.find((a) => !trusted && !isPublic(a.address));
        if (bad || !addrs.length) return done(new PermanentError(`fetch_page: ${host} resolves to ${bad?.address ?? "nothing"}, a private address`), "", 0);
        if (options.all) return done(null, addrs as never, 0);
        done(null, addrs[0]!.address, addrs[0]!.family);
      }, (err: NodeJS.ErrnoException) => done(err, "", 0));
    };
    const send = target.protocol === "https:" ? https.request : http.request;
    return new Promise((ok, fail) => {
      const req = send(target, { lookup, signal, headers: { "user-agent": "Mozilla/5.0 (compatible; PhoenixAgent/1.0)", accept: "text/html,text/*;q=0.9" } }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
          if (body.length > MAX_BYTES) res.destroy(); // keep what we have: the start of the page
        });
        const end = () => ok({ status: res.statusCode ?? 0, headers: res.headers, body });
        res.on("end", end).on("close", end).on("error", fail);
      });
      req.on("error", fail).end();
    });
  }

  return {
    async fetchPage(url: string, signal?: AbortSignal): Promise<string> {
      const signals = AbortSignal.any([AbortSignal.timeout(settings.timeoutMs), ...(signal ? [signal] : [])]);
      let target: URL;
      try {
        target = new URL(url);
      } catch {
        throw new PermanentError(`fetch_page: not a URL: ${url}`);
      }
      for (let hop = 0; ; hop++) {
        if (target.protocol !== "http:" && target.protocol !== "https:") throw new PermanentError(`fetch_page: only http(s), not ${target.protocol}`);
        const port = target.port || (target.protocol === "https:" ? "443" : "80");
        if (!settings.allowedHosts.includes(target.host) && port !== "80" && port !== "443") throw new PermanentError(`fetch_page: port ${port} is not allowed (80/443 only)`);
        const literal = target.hostname.replace(/^\[|\]$/g, ""); // Node skips the lookup for an IP, so check it here
        if (isIP(literal) && !settings.allowedHosts.includes(target.host) && !isPublic(literal)) {
          throw new PermanentError(`fetch_page: ${literal} is a private address`);
        }
        let res;
        try {
          res = await get(target, signals);
        } catch (err) {
          if (err instanceof PermanentError) throw err;
          if (signal?.aborted) throw new Fenced(`fetch_page ${url}: aborted, this worker lost its lease`);
          if ((err as NodeJS.ErrnoException).code === "ENOTFOUND") throw new PermanentError(`fetch_page ${url}: no such host ${target.hostname}`);
          throw new TransientError(`fetch_page ${url}: ${(err as Error).message}`); // timeout, refused, reset, DNS hiccup
        }
        if (res.status >= 300 && res.status < 400 && res.headers.location) {
          if (hop === MAX_REDIRECTS) throw new PermanentError(`fetch_page ${url}: more than ${MAX_REDIRECTS} redirects`);
          target = new URL(res.headers.location, target); // the next hop is checked like the first
          continue;
        }
        if (res.status < 200 || res.status >= 300) throw classifyHttp(res.status, `fetch_page ${url}: HTTP ${res.status}`, res.headers["retry-after"] ?? null);
        const type = res.headers["content-type"] ?? "text/html";
        if (!TEXT.test(type)) throw new PermanentError(`fetch_page ${url}: not a text page (${type})`);
        return pageText(res.body);
      }
    },

    /**
     * web_search (PHX-077): ranked results and the top URL. The engine is operator config, not
     * plan-chosen: the fake web's GET /search, or Tavily's REST API (PHX-080), keyless unless
     * TAVILY_API_KEY is set (keyless is rate-limited). Both answer { results: [{ title, url }] }.
     */
    async search(query: string, signal?: AbortSignal): Promise<SearchResult> {
      const signals = [AbortSignal.timeout(settings.timeoutMs), ...(signal ? [signal] : [])];
      const tavily = settings.search === "tavily";
      const auth: Record<string, string> = settings.tavilyKey ? { authorization: `Bearer ${settings.tavilyKey}` } : { "x-tavily-access-mode": "keyless" };
      let res: Response;
      try {
        res = tavily
          ? await fetch(settings.searchUrl, { method: "POST", headers: { "content-type": "application/json", ...auth },
              body: JSON.stringify({ query, max_results: 5 }), signal: AbortSignal.any(signals) })
          : await fetch(`${settings.searchUrl}?q=${encodeURIComponent(query)}`, { signal: AbortSignal.any(signals) });
      } catch (err) {
        if (signal?.aborted) throw new Fenced(`web_search "${query}": aborted, this worker lost its lease`);
        throw new TransientError(`web_search "${query}": ${(err as Error).message}`);
      }
      if (!res.ok) throw classifyHttp(res.status, `web_search "${query}": HTTP ${res.status}`, res.headers.get("retry-after"));
      // Tavily's `content` is a relevant extract of the page: keep it (capped), so a plan can summarise search results directly.
      const raw = (await res.json()) as { results: { title: string; url: string; content?: string }[] };
      const results = raw.results.map(({ title, url, content }) => (content ? { title, url, snippet: content.slice(0, 500) } : { title, url }));
      if (!results.length) throw new PermanentError(`web_search "${query}": no results`);
      return { query, results: results.slice(0, 5), topUrl: results[0]!.url };
    },
  };
}

export const web = createWeb({
  allowedHosts: config.WEB_ALLOWED_HOSTS.split(",").map((h) => h.trim()).filter(Boolean),
  timeoutMs: config.WEB_TIMEOUT_MS,
  search: config.WEB_SEARCH,
  searchUrl: config.WEB_SEARCH === "tavily" ? TAVILY_SEARCH_URL : config.WEB_SEARCH_URL,
  tavilyKey: config.TAVILY_API_KEY,
});
