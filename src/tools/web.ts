import { config } from "../config.js";
import { classifyHttp, Fenced, PermanentError, TransientError } from "../step.js";

export type WebSettings = { allowedHosts: string[]; timeoutMs: number; searchUrl: string };
export type SearchResult = { query: string; results: { title: string; url: string }[]; topUrl: string };
const MAX_CHARS = 20_000; // well under INLINE_RESULT_MAX_BYTES (64 KB, B-11)

/** Visible text of a page: tags dropped, whitespace collapsed, capped. */
export function pageText(html: string): string {
  const text = html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)} […truncated]` : text;
}

/**
 * fetch_page's client (PHX-076, D-52). A plan is written by an LLM, so the URL is untrusted:
 * only http(s) to a host:port in WEB_ALLOWED_HOSTS (SSRF: no metadata service, no Postgres, no
 * internal APIs), and redirects are NOT followed, so an allowed host can't bounce us elsewhere.
 * Errors come back as LLD §4.3 types.
 */
export function createWeb(settings: WebSettings) {
  return {
    async fetchPage(url: string, signal?: AbortSignal): Promise<string> {
      let target: URL;
      try {
        target = new URL(url);
      } catch {
        throw new PermanentError(`fetch_page: not a URL: ${url}`);
      }
      if (target.protocol !== "http:" && target.protocol !== "https:") throw new PermanentError(`fetch_page: only http(s), not ${target.protocol}`);
      if (!settings.allowedHosts.includes(target.host)) throw new PermanentError(`fetch_page: host ${target.host} is not in WEB_ALLOWED_HOSTS`);
      const signals = [AbortSignal.timeout(settings.timeoutMs), ...(signal ? [signal] : [])];
      let res: Response;
      try {
        res = await fetch(target, { redirect: "manual", signal: AbortSignal.any(signals) });
      } catch (err) {
        if (signal?.aborted) throw new Fenced(`fetch_page ${url}: aborted, this worker lost its lease`);
        throw new TransientError(`fetch_page ${url}: ${(err as Error).message}`); // timeout, refused, reset
      }
      if (res.status >= 300 && res.status < 400) throw new PermanentError(`fetch_page ${url}: HTTP ${res.status} redirect not followed`);
      if (!res.ok) throw classifyHttp(res.status, `fetch_page ${url}: HTTP ${res.status}`, res.headers.get("retry-after"));
      return pageText(await res.text());
    },

    /** web_search (PHX-077): ranked results and the top URL. The engine is operator config, not plan-chosen. */
    async search(query: string, signal?: AbortSignal): Promise<SearchResult> {
      const signals = [AbortSignal.timeout(settings.timeoutMs), ...(signal ? [signal] : [])];
      let res: Response;
      try {
        res = await fetch(`${settings.searchUrl}?q=${encodeURIComponent(query)}`, { signal: AbortSignal.any(signals) });
      } catch (err) {
        if (signal?.aborted) throw new Fenced(`web_search "${query}": aborted, this worker lost its lease`);
        throw new TransientError(`web_search "${query}": ${(err as Error).message}`);
      }
      if (!res.ok) throw classifyHttp(res.status, `web_search "${query}": HTTP ${res.status}`, res.headers.get("retry-after"));
      const { results } = (await res.json()) as { results: { title: string; url: string }[] };
      if (!results.length) throw new PermanentError(`web_search "${query}": no results`);
      return { query, results: results.slice(0, 5), topUrl: results[0]!.url };
    },
  };
}

export const web = createWeb({
  allowedHosts: config.WEB_ALLOWED_HOSTS.split(",").map((h) => h.trim()).filter(Boolean),
  timeoutMs: config.WEB_TIMEOUT_MS,
  searchUrl: config.WEB_SEARCH_URL,
});
