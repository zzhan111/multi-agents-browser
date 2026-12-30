/**
 * News-site package generator: turns a news site's base URL into a set of
 * site adapters (`<name>/latest`, `<name>/article`) without any LLM calls.
 *
 * - NEWS_KNOWLEDGE is the domain knowledge base: the task flow news sites share
 *   and the candidate strategies for each step.
 * - generateNewsPackage probes the site, emits one adapter per step, runs each
 *   generated adapter against the live site and keeps the best-scoring strategy
 *   (the self-scoring loop). Nothing is written unless the flow fully passes.
 * - healNewsPackage re-probes a generated package; when the site moved to a new
 *   origin (redirect or canonical URL) it regenerates against the new origin.
 *
 * Generated adapters run in the user's browser through the normal `site_run`
 * path, so login state and cookies come from the real session.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hintedError, shellArg } from "./errors.js";

export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

export interface NewsStep {
  command: "latest" | "article";
  description: string;
  keySteps: string[];
}

/** What every news site offers and how to reach it, in task-flow order. */
export const NEWS_KNOWLEDGE: { siteType: "news"; flow: NewsStep[]; feedPaths: string[] } = {
  siteType: "news",
  flow: [
    {
      command: "latest",
      description: "Latest articles (title, url, published, summary)",
      keySteps: ["discover RSS/Atom feed via <link rel=alternate> or common paths", "fetch feed", "parse items"],
    },
    {
      command: "article",
      description: "Read one article (title, author, published, text)",
      keySteps: ["fetch article page", "prefer JSON-LD NewsArticle", "fall back to OpenGraph + <article> paragraphs"],
    },
  ],
  feedPaths: ["/feed", "/rss", "/rss.xml", "/feed.xml", "/atom.xml", "/index.xml"],
};

export interface NewsManifest {
  name: string;
  siteType: "news";
  base: string;
  feedUrl: string;
  generatedAt: string;
  score: NewsScore;
  history: { at: string; event: "generated" | "healed"; base: string }[];
}

export interface NewsScore {
  passed: number;
  total: number;
  checks: { name: string; ok: boolean; detail?: string }[];
}

/** In-page helpers shared by all generated adapters (plain JS, no DOM APIs). */
const RUNTIME = String.raw`
  const decode = (s) => String(s || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
    .replace(/\s+/g, " ").trim();
  const tag = (xml, name) => { const m = xml.match(new RegExp("<" + name + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + name + ">", "i")); return m ? decode(m[1]) : ""; };
  const meta = (html, key) => {
    for (const m of html.matchAll(/<meta\s[^>]*>/gi)) {
      const t = m[0];
      if (new RegExp("(?:property|name)=[\"']" + key + "[\"']", "i").test(t)) { const c = t.match(/content=["']([^"']*)["']/i); if (c) return decode(c[1]); }
    }
    return "";
  };
  const parseFeed = (xml, base) => {
    const blocks = [...xml.matchAll(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi)].map((m) => m[0]);
    return blocks.map((b) => {
      let url = tag(b, "link");
      if (!url) { const h = b.match(/<link[^>]*href=["']([^"']+)["']/i); url = h ? h[1] : ""; }
      if (!url) return null;
      try { url = new URL(url, base).href; } catch { return null; }
      return { title: tag(b, "title"), url, published: tag(b, "pubDate") || tag(b, "published") || tag(b, "updated"), summary: tag(b, "description") || tag(b, "summary") };
    }).filter((i) => i && i.title && i.url);
  };
  const parseArticle = (html, url) => {
    let ld = null;
    for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
      try {
        const data = JSON.parse(m[1]);
        const all = [].concat(data["@graph"] || data);
        ld = all.find((d) => /Article/.test([].concat(d["@type"]).join(" "))) || ld;
      } catch { /* malformed JSON-LD */ }
    }
    const body = html.match(/<article[\s>][\s\S]*?<\/article>/i);
    const paragraphs = body ? [...body[0].matchAll(/<p[\s>][\s\S]*?<\/p>/gi)].map((p) => decode(p[0])).filter(Boolean) : [];
    const author = ld && ld.author ? [].concat(ld.author).map((a) => (typeof a === "string" ? a : a.name)).join(", ") : meta(html, "author");
    return {
      url,
      title: (ld && ld.headline) || meta(html, "og:title") || tag(html, "title"),
      author,
      published: (ld && ld.datePublished) || meta(html, "article:published_time"),
      text: (ld && ld.articleBody) || paragraphs.join("\n") || meta(html, "og:description"),
    };
  };
`;

function adapterSource(name: string, step: NewsStep, base: string, feedUrl: string): string {
  const host = new URL(base).hostname;
  const args = step.command === "latest"
    ? { limit: { description: "max items (default 20)" } }
    : { url: { required: true, description: "article URL" } };
  const meta = {
    name: `${name}/${step.command}`,
    description: step.description,
    domain: host,
    args,
    readOnly: true,
    generator: { siteType: "news", base },
    example: step.command === "latest" ? `ma-browser site ${name}/latest 10` : `ma-browser site ${name}/article <url>`,
  };
  const body = step.command === "latest"
    ? `const res = await fetch(${JSON.stringify(feedUrl)}, { credentials: "include" });
  if (!res.ok) return { error: "feed HTTP " + res.status, hint: "站点可能搬了地址，运行生成器的 heal 步骤" };
  const items = parseFeed(await res.text(), ${JSON.stringify(base)});
  if (!items.length) return { error: "feed has no items", hint: "站点可能改版了，运行生成器的 heal 步骤" };
  return { items: items.slice(0, Number(args.limit) || 20) };`
    : `const res = await fetch(args.url, { credentials: "include" });
  if (!res.ok) return { error: "article HTTP " + res.status };
  const article = parseArticle(await res.text(), res.url || args.url);
  if (!article.title || !article.text) return { error: "could not extract article", hint: "页面布局变了，运行生成器的 heal 步骤" };
  return article;`;
  return `/* @meta\n${JSON.stringify(meta, null, 2)}\n*/\nasync function(args) {${RUNTIME}\n  ${body}\n}\n`;
}

/** Runs `script` in a browser tab whose origin is `origin` and returns its value. */
export type OriginEvaluator = (origin: string, script: string) => Promise<unknown>;

export const BROWSER_PROBE_TIMEOUT_MS = 15_000;

/**
 * A Fetcher that issues each request from a page of the URL's own origin in
 * the user's browser, so login cookies apply exactly as they do when the
 * generated adapters run. Credentials stay in the browser: only status, final
 * URL, content type and body come back.
 *
 * Failure behaviour:
 * - an unreachable browser or a request slower than `timeoutMs` throws;
 * - HTTP errors (401 after a logout, 404 ...) come back as they are, so the
 *   checks fail and nothing is written;
 * - only an in-page network error (typically a redirect to another origin that
 *   CORS blocks during a domain move) goes to `fallback` — a plain Node fetch
 *   without any login state, used just to discover where the site moved. Pass
 *   `fallback: null` to throw instead.
 */
export function browserFetcher(
  evaluate: OriginEvaluator,
  opts: { fallback?: Fetcher | null; timeoutMs?: number } = {},
): Fetcher {
  const fallback = opts.fallback === undefined ? fetch : opts.fallback;
  const timeoutMs = opts.timeoutMs ?? BROWSER_PROBE_TIMEOUT_MS;
  return async (url, init) => {
    const target = new URL(url);
    const script = `(async () => {
      try {
        const r = await fetch(${JSON.stringify(target.href)}, { method: ${JSON.stringify(init?.method ?? "GET")}, credentials: "include", signal: AbortSignal.timeout(${timeoutMs}) });
        return JSON.stringify({ status: r.status, url: r.url, type: r.headers.get("content-type") || "", body: await r.text() });
      } catch (e) {
        return JSON.stringify({ error: String(e && e.message || e), name: e && e.name });
      }
    })()`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`browser request to ${target.href} timed out after ${timeoutMs}ms`)), timeoutMs + 1000);
    });
    const raw = await Promise.race([evaluate(target.origin, script), timeout]).finally(() => clearTimeout(timer));
    const got = (typeof raw === "string" ? JSON.parse(raw) : raw) as { error?: string; name?: string; status: number; url: string; type: string; body: string };
    if (got.error) {
      if (got.name === "TimeoutError" || got.name === "AbortError") throw new Error(`browser request to ${target.href} timed out after ${timeoutMs}ms`);
      if (!fallback) throw new Error(`browser request to ${target.href} failed: ${got.error}`);
      return fallback(url, init);
    }
    const empty = [101, 204, 205, 304].includes(got.status);
    const res = new Response(empty ? null : got.body, { status: got.status, headers: got.type ? { "content-type": got.type } : {} });
    Object.defineProperty(res, "url", { value: got.url || target.href });
    return res;
  };
}

/** The tab operations a probe needs; the CLI and the daemon each provide them. */
export interface ProbeTabs {
  /** Tabs the caller may use (e.g. not exclusively leased by another agent). */
  list(): Promise<Array<{ id: string; url: string }>>;
  /** Open a background tab at `url` and return its id. */
  open(url: string): Promise<string>;
  evaluate(id: string, script: string): Promise<unknown>;
  close(id: string): Promise<void>;
}

/**
 * An OriginEvaluator over real tabs: reuses an open tab of exactly that origin
 * (scheme, host and port), otherwise opens one and waits until it is on that
 * origin. `dispose()` closes only the tabs this probe opened.
 */
export function createTabProbe(tabs: ProbeTabs, opts: { readyTimeoutMs?: number; pollMs?: number } = {}): {
  evaluate: OriginEvaluator;
  dispose(): Promise<void>;
} {
  const readyTimeoutMs = opts.readyTimeoutMs ?? BROWSER_PROBE_TIMEOUT_MS;
  const pollMs = opts.pollMs ?? 200;
  const byOrigin = new Map<string, Promise<string>>();
  const opened: string[] = [];
  const sameOrigin = (url: string, origin: string) => { try { return new URL(url).origin === origin; } catch { return false; } };
  const tabFor = (origin: string): Promise<string> => {
    let tab = byOrigin.get(origin);
    if (!tab) {
      tab = (async () => {
        const existing = (await tabs.list()).find((t) => sameOrigin(t.url, origin));
        if (existing) return existing.id;
        const id = await tabs.open(origin + "/");
        opened.push(id);
        const deadline = Date.now() + readyTimeoutMs;
        while (Date.now() < deadline) {
          const at = await tabs.evaluate(id, "location.origin").catch(() => undefined);
          if (at === origin) return id;
          await new Promise((r) => setTimeout(r, pollMs));
        }
        throw new Error(`browser tab for ${origin} did not load within ${readyTimeoutMs}ms`);
      })();
      byOrigin.set(origin, tab);
      tab.catch(() => byOrigin.delete(origin));
    }
    return tab;
  };
  return {
    evaluate: async (origin, script) => tabs.evaluate(await tabFor(origin), script),
    async dispose() {
      for (const id of opened.splice(0)) await tabs.close(id).catch(() => undefined);
    },
  };
}

/** Does a tab belong to a generated package's base (same scheme, host and port)? */
export function matchTabBase(tabUrl: string, base: string): boolean {
  try { return new URL(tabUrl).origin === new URL(base).origin; } catch { return false; }
}

/** Run an adapter source the way buildAdapterScript + Runtime.evaluate would, but in Node. */
export async function runAdapterSource(source: string, args: Record<string, string>, fetcher: Fetcher = fetch): Promise<any> {
  const body = source.replace(/\/\*\s*@meta[\s\S]*?\*\//, "").trim();
  return new Function("fetch", `return (${body})(${JSON.stringify(args)})`)(fetcher);
}

async function scoreFlow(name: string, base: string, feedUrl: string, fetcher: Fetcher) {
  const [latestStep, articleStep] = NEWS_KNOWLEDGE.flow;
  const sources = { latest: adapterSource(name, latestStep, base, feedUrl), article: adapterSource(name, articleStep, base, feedUrl) };
  const checks: NewsScore["checks"] = [];
  const latest = await runAdapterSource(sources.latest, { limit: "5" }, fetcher).catch((e) => ({ error: String(e) }));
  const items = Array.isArray(latest?.items) ? latest.items : [];
  checks.push({ name: "latest returns items", ok: items.length > 0, detail: latest?.error });
  checks.push({ name: "items stay on site", ok: items.length > 0 && items.every((i: any) => new URL(i.url).origin === new URL(base).origin) });
  const article = items[0]
    ? await runAdapterSource(sources.article, { url: items[0].url }, fetcher).catch((e) => ({ error: String(e) }))
    : { error: "no article to read" };
  checks.push({ name: "article has title", ok: Boolean(article?.title), detail: article?.error });
  checks.push({ name: "article has text", ok: String(article?.text || "").length >= 80 });
  return { sources, score: { passed: checks.filter((c) => c.ok).length, total: checks.length, checks } };
}

async function feedCandidates(base: string, fetcher: Fetcher): Promise<string[]> {
  const found: string[] = [];
  try {
    const html = await (await fetcher(base)).text();
    for (const m of html.matchAll(/<link\s[^>]*>/gi)) {
      if (/rel=["']alternate["']/i.test(m[0]) && /(rss|atom)\+xml/i.test(m[0])) {
        const href = m[0].match(/href=["']([^"']+)["']/i);
        if (href) found.push(new URL(href[1], base).href);
      }
    }
  } catch { /* homepage unreachable: fall back to common paths */ }
  for (const path of NEWS_KNOWLEDGE.feedPaths) found.push(new URL(path, base).href);
  return [...new Set(found)];
}

export interface GenerateResult {
  ok: boolean;
  manifest?: NewsManifest;
  files: string[];
  score: NewsScore;
  tried: { feedUrl: string; passed: number }[];
}

function packageExists(name: string): Error {
  return hintedError(
    "package_exists",
    `News package '${name}' already exists`,
    "这个包已经有了，没有覆盖。已有的生成包用 `ma-browser site heal <包名>` 检查和重新生成。",
    // A name in Chinese cannot be pasted into every terminal; the hint says the command then.
    /^[\x21-\x7e]+$/.test(name) ? `ma-browser site heal ${shellArg(name)}` : "",
  );
}

function assertPackageName(name: string): void {
  if (typeof name !== "string" || !/^[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*$/u.test(name)) {
    throw hintedError(
      "bad_request",
      `Invalid news package name: ${JSON.stringify(name)}`,
      "包名只能用字母、数字、_ 和 -，可以用点分段（例如 ifanr 或 tech.ifanr）。",
      "ma-browser site generate ifanr https://www.ifanr.com",
    );
  }
}

/**
 * Generate `<sitesDir>/<name>/{latest,article}.js` plus `_package.json` for a
 * news site. Writes only when every check of the task flow passes.
 */
export async function generateNewsPackage(opts: {
  name: string;
  base: string;
  sitesDir: string;
  fetcher?: Fetcher;
  history?: NewsManifest["history"];
}): Promise<GenerateResult> {
  return generateNewsPackageInternal(opts, false);
}

async function generateNewsPackageInternal(opts: Parameters<typeof generateNewsPackage>[0], replacing: boolean): Promise<GenerateResult> {
  assertPackageName(opts.name);
  const dir = join(opts.sitesDir, opts.name);
  if (!replacing && existsSync(dir)) throw packageExists(opts.name);
  const fetcher = opts.fetcher ?? fetch;
  const base = new URL(opts.base).origin + "/";
  const tried: GenerateResult["tried"] = [];
  let best: (Awaited<ReturnType<typeof scoreFlow>> & { feedUrl: string }) | undefined;
  for (const feedUrl of await feedCandidates(base, fetcher)) {
    const attempt = await scoreFlow(opts.name, base, feedUrl, fetcher);
    tried.push({ feedUrl, passed: attempt.score.passed });
    if (!best || attempt.score.passed > best.score.passed) best = { ...attempt, feedUrl };
    if (attempt.score.passed === attempt.score.total) break;
  }
  if (!best) return { ok: false, files: [], score: { passed: 0, total: 0, checks: [] }, tried };
  if (best.score.passed < best.score.total) return { ok: false, files: [], score: best.score, tried };

  mkdirSync(opts.sitesDir, { recursive: true });
  if (replacing) {
    mkdirSync(dir, { recursive: true });
  } else {
    try { mkdirSync(dir); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw packageExists(opts.name);
      }
      throw error;
    }
  }
  const files = Object.entries(best.sources).map(([command, source]) => {
    const file = join(dir, `${command}.js`);
    writeFileSync(file, source);
    return file;
  });
  const at = new Date().toISOString();
  const manifest: NewsManifest = {
    name: opts.name,
    siteType: "news",
    base,
    feedUrl: best.feedUrl,
    generatedAt: at,
    score: best.score,
    history: [...(opts.history ?? []), { at, event: opts.history ? "healed" : "generated", base }],
  };
  writeFileSync(join(dir, "_package.json"), JSON.stringify(manifest, null, 2));
  return { ok: true, manifest, files, score: best.score, tried };
}

export function readNewsManifest(sitesDir: string, name: string): NewsManifest | undefined {
  assertPackageName(name);
  const file = join(sitesDir, name, "_package.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
}

/** Where does the site live now? Follows redirects and the canonical/og:url. */
async function currentOrigin(base: string, fetcher: Fetcher): Promise<string> {
  try {
    const res = await fetcher(base);
    let origin = new URL(res.url || base).origin;
    const html = await res.text();
    const canonical = html.match(/<link\s[^>]*rel=["']canonical["'][^>]*href=["']([^"']+)["']/i)?.[1]
      ?? html.match(/<meta\s[^>]*property=["']og:url["'][^>]*content=["']([^"']+)["']/i)?.[1];
    if (canonical && /^https?:/i.test(canonical)) origin = new URL(canonical).origin;
    return origin + "/";
  } catch {
    return new URL(base).origin + "/";
  }
}

export type HealResult =
  | { status: "healthy"; manifest: NewsManifest; score: NewsScore }
  | { status: "healed"; from: string; to: string; manifest: NewsManifest; score: NewsScore }
  | { status: "broken"; reason: string; score?: NewsScore };

/** Re-check a generated package; regenerate it when the site moved or changed. */
export async function healNewsPackage(opts: { name: string; sitesDir: string; fetcher?: Fetcher }): Promise<HealResult> {
  const fetcher = opts.fetcher ?? fetch;
  const manifest = readNewsManifest(opts.sitesDir, opts.name);
  if (!manifest) return { status: "broken", reason: `no generated package '${opts.name}'` };
  if (manifest.name !== opts.name) return { status: "broken", reason: "package name does not match its manifest" };

  const to = await currentOrigin(manifest.base, fetcher);
  if (to === manifest.base) {
    const { score } = await scoreFlow(manifest.name, manifest.base, manifest.feedUrl, fetcher);
    if (score.passed === score.total) return { status: "healthy", manifest, score };
  }
  const result = await generateNewsPackageInternal({ name: manifest.name, base: to, sitesDir: opts.sitesDir, fetcher, history: manifest.history }, true);
  if (!result.ok || !result.manifest) return { status: "broken", reason: "regeneration did not pass the task flow", score: result.score };
  return { status: "healed", from: manifest.base, to, manifest: result.manifest, score: result.score };
}
