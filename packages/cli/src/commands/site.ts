/**
 * site 命令 - 管理和运行社区/私有网站适配器
 *
 * 用法：
 *   ma-browser site list                      列出所有可用 site adapter
 *   ma-browser site search <query>            搜索
 *   ma-browser site <name> [args...]          运行（简写）
 *   ma-browser site run <name> [args...]      运行
 *   ma-browser site update                    更新社区 adapter 库
 *   ma-browser site generate <name> <url>     生成新闻站 adapter 包（零 token）
 *   ma-browser site heal [name]               检查/修复生成的包（站点搬家后重新生成）
 *   generate/heal 加 --browser：探测请求在浏览器同源标签页里发出，复用登录态
 *
 * 目录：
 *   ~/.bb-browser/sites/       私有 adapter（优先）
 *   ~/.bb-browser/bb-sites/    社区 adapter（ma-browser site update 拉取）
 */

import {
  COMMUNITY_REPO,
  COMMUNITY_SITES_DIR,
  LOCAL_SITES_DIR,
  browserFetcher,
  buildAdapterScript,
  createTabProbe,
  defaultSessionId,
  generateId,
  generateNewsPackage,
  healNewsPackage,
  httpJson,
  isProcessAlive,
  isWsl,
  adapterNotFound,
  catalogBaseStatus,
  loadAdapterCatalog,
  loadAdapters,
  queryAdapterCatalog,
  readDaemonJson,
  updateCommunityAdapters,
  type Fetcher,
  type HealResult,
  type Request,
  type AdapterCatalogResult,
  type Response,
  type SiteAdapter,
  type TabInfo,
  errorInfoOf,
  explainError,
  hintedError,
} from "@ma-browser/shared";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { handleJqResponse, sendCommand } from "../client.js";
import { getHistoryDomains } from "../history-sqlite.js";
import { ensureDaemonRunning } from "../daemon-manager.js";

type SiteMeta = SiteAdapter;

export interface SiteOptions {
  json?: boolean;
  tabId?: string | number;
  days?: number;
  jq?: string;
  /** generate/heal: probe the site from the user's browser so login state applies */
  browser?: boolean;
}

interface HistoryDomain {
  domain: string;
  visits: number;
}

interface SiteRecommendation {
  domain: string;
  visits: number;
  adapterCount: number;
  adapters: Array<{
    name: string;
    description: string;
    example: string;
  }>;
}

function exitJsonError(error: string, extra: Record<string, unknown> = {}): never {
  console.log(JSON.stringify({ success: false, ...extra, ...explainError(error, extra) }, null, 2));
  process.exit(1);
}

/** A usage mistake: JSON under --json, otherwise the error with 用法 and 下一步 lines. */
function exitUsage(options: SiteOptions, error: string, usage: string, next = "ma-browser site --help"): never {
  if (options.json) exitJsonError(error, { hint: usage, action: next, code: "bad_request" });
  console.error(`[error] ${error}`);
  console.error(`  ${usage}`);
  console.error(`  下一步：${next}`);
  process.exit(1);
}

/**
 * 根据 URL 检查是否有对应的 site adapter，返回提示文本
 */
export function getSiteHintForDomain(url: string): string | null {
  try {
    const hostname = new URL(url).hostname;
    const sites = getAllSites();
    const matched = sites.filter(s => s.domain && (hostname === s.domain || hostname.endsWith("." + s.domain)));
    if (matched.length === 0) return null;
    const names = matched.map(s => s.name);
    const example = matched[0].example || `ma-browser site ${names[0]}`;
    return `该网站有 ${names.length} 个 site adapter 可直接获取数据，无需手动操作浏览器。试试: ${example}`;
  } catch {
    return null;
  }
}

function getAllSites(): SiteMeta[] {
  return loadAdapters();
}

// ── 子命令 ──────────────────────────────────────────────────────

/** Explain a non-ok catalog in text mode (JSON callers read `status`, `hint`, `action`). */
function printCatalogStatus(result: AdapterCatalogResult): void {
  if (result.status === "ok") {
    if (result.hint) console.log(`\n提示：${result.hint}`);
    return;
  }
  const label: Record<string, string> = {
    not_installed: "尚未安装任何 site adapter 库。",
    empty: "adapter 目录存在，但没有加载到任何 adapter。",
    degraded: "部分 adapter 文件或目录读取失败，结果可能不完整。",
    no_match: "已安装的 adapter 中没有匹配项。",
  };
  console.log(label[result.status] ?? result.status);
  if (result.hint) console.log(`  提示：${result.hint}`);
  for (const d of result.diagnostics) console.log(`  [${d.code}] ${d.path} — ${d.hint}`);
  if (result.truncated) console.log("  （诊断已截断）");
  if (result.action) console.log(`  下一步：${result.action}`);
  for (const src of result.sources) console.log(`  ${src.source === "local" ? "私有" : "社区"}目录 (${src.status}): ${src.path}`);
}

/**
 * `--json` always prints the catalog object ({adapters, status, hint, action,
 * sources, ...}), whatever the status, and exits 0: discovery succeeded even
 * when it found that nothing is installed (#44).
 */
function siteList(options: SiteOptions): void {
  const result = queryAdapterCatalog(loadAdapterCatalog());

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (result.adapters.length === 0) {
    printCatalogStatus(result);
    return;
  }

  const groups = new Map<string, SiteMeta[]>();
  for (const s of result.adapters) {
    const platform = s.name.split("/")[0];
    if (!groups.has(platform)) groups.set(platform, []);
    groups.get(platform)!.push(s);
  }

  for (const [platform, items] of groups) {
    console.log(`\n${platform}/`);
    for (const s of items) {
      const cmd = s.name.split("/").slice(1).join("/");
      const src = s.source === "local" ? " (local)" : "";
      const desc = s.description ? ` - ${s.description}` : "";
      console.log(`  ${cmd.padEnd(20)}${desc}${src}`);
    }
  }
  console.log();
  if (result.status === "degraded" || result.hint) printCatalogStatus(result);
}

function siteSearch(query: string, options: SiteOptions): void {
  const result = queryAdapterCatalog(loadAdapterCatalog(), { q: query });

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (result.adapters.length === 0) {
    if (result.status === "no_match") {
      console.log(`未找到匹配 "${query}" 的 adapter。`);
      console.log(`  下一步：${result.action || "ma-browser site list"}`);
      return;
    }
    printCatalogStatus(result);
    return;
  }

  for (const s of result.adapters) {
    const src = s.source === "local" ? " (local)" : "";
    console.log(`${s.name.padEnd(24)} ${s.description}${src}`);
  }
  if (result.status === "degraded") printCatalogStatus(result);
}

function siteUpdate(options: SiteOptions = {}): void {
  if (!options.json) console.log(`更新社区 site adapter 库: ${COMMUNITY_REPO}`);
  const result = updateCommunityAdapters();
  if ("error" in result) {
    const hint = "没能更新社区 adapter 库，可以运行下面的命令手动安装。";
    if (options.json) exitJsonError(result.error, { hint, action: result.action, code: "site_update_failed", updateMode: result.updateMode });
    console.error(`[error] ${result.error}`);
    console.error(`  提示：${hint}`);
    console.error(`  下一步：${result.action}`);
    process.exit(1);
  }
  if (options.json) {
    console.log(JSON.stringify({ success: true, ...result, communityRepo: COMMUNITY_REPO, communityDir: COMMUNITY_SITES_DIR }, null, 2));
    return;
  }
  console.log(`已安装 ${result.siteCount} 个社区 adapter。`);
  console.log("💡 运行 ma-browser site recommend 看看哪些和你的浏览习惯匹配");
}

/** Refresh a running daemon without starting one just to generate a package. */
async function refreshDaemonCatalog(): Promise<void> {
  const daemon = await readDaemonJson();
  if (!daemon) return;
  try {
    await httpJson("GET", "/api/sites?invalidate=1", daemon, undefined, 2000);
  } catch {
    const local = !isWsl() && ["127.0.0.1", "localhost", "::1"].includes(daemon.host);
    if (local && !isProcessAlive(daemon.pid)) return;
    throw hintedError(
      "catalog_refresh_failed",
      "The package may have been written, but the daemon's adapter catalog could not be refreshed",
      "包可能已经写好了，但 daemon 的 adapter 列表没刷新。先查看 daemon 状态，再运行 site heal。",
      "ma-browser status",
    );
  }
}

/**
 * With `--browser`, run the generator's requests from a tab of each URL's own
 * origin (an existing one when the user has it open), so cookies of the
 * logged-in browser apply. Tabs opened here are closed afterwards.
 */
async function withProbeFetcher<T>(options: SiteOptions, fn: (fetcher?: Fetcher) => Promise<T>): Promise<T> {
  if (!options.browser) return fn(undefined);
  await ensureDaemonRunning();
  const command = async (request: Omit<Request, "id">): Promise<Response> => {
    const resp: Response = await sendCommand({ id: generateId(), ...request } as Request);
    if (!resp.success) throw new Error(`browser ${request.action} failed: ${resp.error}`);
    return resp;
  };
  const probe = createTabProbe({
    list: async () => ((await command({ action: "tab_list" })).data?.tabs as Array<TabInfo & { lease?: string; owner?: string }> | undefined ?? [])
      // Tabs another agent holds exclusively are not ours to probe from.
      .filter((t) => t.lease !== "exclusive" || t.owner === defaultSessionId())
      .map((t) => ({ id: String(t.tabId), url: t.url })),
    open: async (url) => {
      const tabId = (await command({ action: "tab_new", url })).data?.tabId;
      if (tabId === undefined) throw new Error(`cannot open ${url}`);
      return String(tabId);
    },
    evaluate: async (tabId, script) => (await command({ action: "eval", script, tabId })).data?.result,
    close: async (tabId) => { await command({ action: "tab_close", tabId }); },
  });
  try {
    return await fn(browserFetcher(probe.evaluate));
  } finally {
    await probe.dispose();
  }
}

/** Generate `<LOCAL_SITES_DIR>/<name>/` from a news site's URL; writes only when the whole task flow passes. */
async function siteGenerate(name: string, url: string, options: SiteOptions): Promise<void> {
  let result;
  try {
    result = await withProbeFetcher(options, (fetcher) => generateNewsPackage({ name, base: url, sitesDir: LOCAL_SITES_DIR, fetcher }));
    if (result.ok) await refreshDaemonCatalog();
  } catch (e) {
    const info = errorInfoOf(e);
    if (options.json) {
      console.log(JSON.stringify({ success: false, ...info }, null, 2));
    } else {
      console.error(`[error] site generate: ${info.error}`);
      console.error(`  提示：${info.hint}`);
      if (info.action) console.error(`  下一步：${info.action}`);
    }
    process.exitCode = 1;
    return;
  }
  if (options.json) {
    const failure = result.ok ? {} : {
      error: `Task flow did not pass (${result.score.passed}/${result.score.total} checks)`,
      hint: "生成的 adapter 没通过检查，没有写入任何文件。失败的检查见 score.checks；换一个网址再试。",
      action: "",
      code: "generate_failed",
    };
    console.log(JSON.stringify({ success: result.ok, ...failure, ...result }, null, 2));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (!result.ok) {
    console.error(`[error] site generate ${name}: task flow did not pass (${result.score.passed}/${result.score.total}).`);
    for (const c of result.score.checks) console.error(`  ${c.ok ? "✓" : "✗"} ${c.name}${c.detail ? ` — ${c.detail}` : ""}`);
    for (const t of result.tried) console.error(`  tried ${t.feedUrl} (${t.passed} passed)`);
    process.exitCode = 1;
    return;
  }
  console.log(`已生成 ${name}（${result.score.passed}/${result.score.total} 检查通过，feed: ${result.manifest!.feedUrl}）`);
  for (const f of result.files) console.log(`  ${f}`);
  console.log(`试试: ma-browser site ${name}/latest 5`);
}

/** Generated packages are the ones with a `_package.json` manifest. */
function generatedPackageNames(): string[] {
  if (!existsSync(LOCAL_SITES_DIR)) return [];
  return readdirSync(LOCAL_SITES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(LOCAL_SITES_DIR, d.name, "_package.json")))
    .map((d) => d.name)
    .sort();
}

/** Re-check one or all generated packages; regenerate those whose site moved or changed. */
async function siteHeal(name: string | undefined, options: SiteOptions): Promise<void> {
  const names = name ? [name] : generatedPackageNames();
  const results: Array<{ name: string } & (HealResult | { status: "broken"; reason: string })> = [];
  try {
    await withProbeFetcher(options, async (fetcher) => {
      for (const n of names) {
        try {
          results.push({ name: n, ...(await healNewsPackage({ name: n, sitesDir: LOCAL_SITES_DIR, fetcher })) });
        } catch (e) {
          results.push({ name: n, status: "broken" as const, reason: e instanceof Error ? e.message : String(e) });
        }
      }
    });
  } catch (e) {
    // The browser itself is unavailable: report every package as unchecked rather than healthy.
    const reason = e instanceof Error ? e.message : String(e);
    for (const n of names.slice(results.length)) results.push({ name: n, status: "broken" as const, reason });
  }
  let refreshError: ReturnType<typeof errorInfoOf> | undefined;
  if (results.some((r) => r.status !== "broken")) {
    try { await refreshDaemonCatalog(); }
    catch (e) { refreshError = errorInfoOf(e); }
  }
  const broken = results.filter((r) => r.status === "broken");
  const failure = refreshError ?? (broken.length ? {
    error: `${broken.length} of ${results.length} generated packages are broken: ${broken.map((r) => r.name).join(", ")}`,
    hint: "有生成的包检查失败，原因见 results 里每一项的 reason。站点改版太大时，删掉这个包后重新 site generate。",
    action: "ma-browser site generate <name> <url>",
    code: "heal_failed",
  } : undefined);
  if (options.json) {
    console.log(JSON.stringify({ success: !failure, ...failure, results }, null, 2));
  } else if (results.length === 0) {
    console.log("没有生成的包。先运行: ma-browser site generate <name> <url>");
  } else {
    for (const r of results) {
      if (r.status === "healthy") console.log(`${r.name}: healthy`);
      else if (r.status === "healed") console.log(`${r.name}: healed ${r.from} → ${r.to}`);
      else console.error(`${r.name}: broken — ${r.reason}`);
    }
  }
  if (refreshError && !options.json) {
    console.error(`[error] site heal: ${refreshError.error}`);
    console.error(`  提示：${refreshError.hint}`);
    if (refreshError.action) console.error(`  下一步：${refreshError.action}`);
  }
  if (failure) process.exitCode = 1;
}

function siteInfo(name: string, options: SiteOptions): void {
  const catalog = loadAdapterCatalog();
  const site = catalog.adapters.find((a) => a.name === name);

  if (!site) {
    const suggestions = catalog.adapters.filter((a) => a.name.includes(name)).slice(0, 5).map((a) => a.name);
    const miss = adapterNotFound(catalog, name, suggestions);
    if (options.json) {
      exitJsonError(miss.error, { status: miss.status, hint: miss.hint, action: miss.action, code: "adapter_not_found" });
    }
    console.error(`[error] site info: ${miss.error}.`);
    if (miss.hint) console.error(`  提示：${miss.hint}`);
    if (miss.action) console.error(`  下一步：${miss.action}`);
    process.exit(1);
  }

  const meta = {
    name: site.name,
    description: site.description,
    domain: site.domain,
    args: site.args,
    example: site.example,
    readOnly: site.readOnly,
  };

  if (options.json) {
    console.log(JSON.stringify(meta, null, 2));
    return;
  }

  console.log(`${site.name} — ${site.description}`);
  console.log();
  console.log("参数：");

  const argEntries = Object.entries(site.args);
  if (argEntries.length === 0) {
    console.log("  （无）");
  } else {
    for (const [argName, argDef] of argEntries) {
      const requiredText = argDef.required ? "必填" : "可选";
      const description = argDef.description || "";
      console.log(`  ${argName} (${requiredText})    ${description}`.trimEnd());
    }
  }

  console.log();
  console.log("示例：");
  console.log(`  ${site.example || `ma-browser site ${site.name}`}`);
  console.log();
  console.log(`域名：${site.domain || "（未声明）"}`);
  console.log(`只读：${site.readOnly ? "是" : "否"}`);
}

async function siteRecommend(options: SiteOptions): Promise<void> {
  const days = options.days ?? 30;
  const historyDomains: HistoryDomain[] = getHistoryDomains(days);
  const catalog = loadAdapterCatalog();
  const catalogStatus = catalogBaseStatus(catalog);
  const sites = catalog.adapters;
  const sitesByDomain = new Map<string, SiteMeta[]>();

  for (const site of sites) {
    if (!site.domain) continue;
    const domain = site.domain.toLowerCase();
    const existing = sitesByDomain.get(domain) || [];
    existing.push(site);
    sitesByDomain.set(domain, existing);
  }

  const available: SiteRecommendation[] = [];
  const notAvailable: HistoryDomain[] = [];

  for (const item of historyDomains) {
    const adapters = sitesByDomain.get(item.domain.toLowerCase());
    if (adapters && adapters.length > 0) {
      const sortedAdapters = [...adapters].sort((a, b) => a.name.localeCompare(b.name));
      available.push({
        domain: item.domain,
        visits: item.visits,
        adapterCount: sortedAdapters.length,
        adapters: sortedAdapters.map((site) => ({
          name: site.name,
          description: site.description,
          example: site.example || `ma-browser site ${site.name}`,
        })),
      });
    } else if (item.visits >= 5 && item.domain && !item.domain.includes('localhost') && item.domain.includes('.')) {
      notAvailable.push(item);
    }
  }

  // not_available only means "no installed adapter matches" — say why when the catalog itself is the reason.
  let catalogInfo: { status: string; hint: string; action: string } | undefined;
  if (catalogStatus !== "ok") {
    const { status, hint, action } = queryAdapterCatalog(catalog);
    catalogInfo = { status, hint, action };
  }
  const jsonData = {
    days,
    available,
    not_available: notAvailable,
    ...(catalogInfo ? { catalog: catalogInfo } : {}),
  };

  if (options.jq) {
    handleJqResponse({ id: generateId(), success: true, data: jsonData as any });
  }

  if (options.json) {
    console.log(JSON.stringify(jsonData, null, 2));
    return;
  }

  console.log(`基于你最近 ${days} 天的浏览记录：`);
  console.log();

  console.log("🎯 你常用这些网站，可以直接用：");
  console.log();
  if (available.length === 0) {
    console.log("  （暂无匹配的 adapter）");
  } else {
    for (const item of available) {
      console.log(`  ${item.domain.padEnd(20)} ${item.visits} 次访问    ${item.adapterCount} 个命令`);
      console.log(`    试试: ${item.adapters[0]?.example || `ma-browser site ${item.adapters[0]?.name || ""}`}`);
      console.log();
    }
  }

  if (catalogInfo) {
    console.log(`⚠️ ${catalogInfo.hint}`);
    if (catalogInfo.action) console.log(`   下一步：${catalogInfo.action}`);
    console.log();
  }

  console.log("📋 你常用但还没有 adapter：");
  console.log();
  if (notAvailable.length === 0) {
    console.log("  （暂无）");
  } else {
    for (const item of notAvailable) {
      console.log(`  ${item.domain.padEnd(20)} ${item.visits} 次访问`);
    }
  }

  console.log();
  console.log('💡 跟你的 AI Agent 说 "把 notion.so CLI 化"，它就能自动完成。');
  console.log();
  console.log(`所有分析纯本地完成。用 --days 7 只看最近一周。`);
}

async function siteRun(
  name: string,
  args: string[],
  options: SiteOptions
): Promise<void> {
  const catalog = loadAdapterCatalog();
  const site = catalog.adapters.find(s => s.name === name);

  if (!site) {
    const suggestions = catalog.adapters.filter(s => s.name.includes(name)).slice(0, 5).map(s => s.name);
    const miss = adapterNotFound(catalog, name, suggestions);
    if (options.json) {
      exitJsonError(miss.error, { status: miss.status, suggestions, hint: miss.hint, action: miss.action, code: "adapter_not_found" });
    }
    console.error(`[error] site: ${miss.error}.`);
    if (suggestions.length > 0) {
      console.error("  提示：你是不是要找：");
      for (const s of suggestions) console.error(`    ma-browser site ${s}`);
    } else if (miss.hint) {
      console.error(`  提示：${miss.hint}`);
    }
    if (miss.action) console.error(`  下一步：${miss.action}`);
    process.exit(1);
  }

  const prepared = buildAdapterScript(site, args);
  if ("error" in prepared) {
    const usage = Object.entries(site.args).map(([a, def]) => def.required ? `<${a}>` : `[${a}]`).join(" ");
    if (options.json) {
      exitJsonError(`Missing argument: ${prepared.missing}`, {
        usage: `ma-browser site ${name} ${usage}`,
        example: site.example,
        hint: `用法：ma-browser site ${name} ${usage}`,
        action: site.example ?? "",
        code: "bad_request",
      });
    }
    console.error(`[error] site ${name}: missing required argument "${prepared.missing}".`);
    console.error(`  用法：ma-browser site ${name} ${usage}`);
    if (site.example) console.error(`  示例：${site.example}`);
    process.exit(1);
  }

  await ensureDaemonRunning();
  const request: Request = { id: generateId(), action: "site_run", name, args, tabId: options.tabId };
  const response: Response = await sendCommand(request);

  if (!response.success) {
    // The daemon gives the hint (login advice only on 401/403); in text mode
    // sendCommand already appended its 提示/下一步 to the error.
    if (options.json) {
      console.log(JSON.stringify({ id: request.id, success: false, ...explainError(response.error || "site run failed", response) }));
    } else {
      console.error(`[error] site ${name}: ${response.error || "site run failed"}`);
    }
    process.exit(1);
  }

  const parsed = response.data ?? null;
  if (options.jq) {
    const { applyJq } = await import("../jq.js");
    // Tolerate ".data." prefix — Agent may copy from --json envelope structure
    const expr = options.jq.replace(/^\.data\./, '.');
    for (const r of applyJq(parsed, expr)) {
      console.log(typeof r === "string" ? r : JSON.stringify(r));
    }
  } else if (options.json) {
    console.log(JSON.stringify({ id: request.id, success: true, data: parsed }));
  } else if (parsed === null) {
    console.log("(no output)");
  } else {
    console.log(JSON.stringify(parsed, null, 2));
  }
}

// ── 入口 ────────────────────────────────────────────────────────

export async function siteCommand(
  args: string[],
  options: SiteOptions = {}
): Promise<void> {
  const subCommand = args[0];

  if (!subCommand || subCommand === "--help" || subCommand === "-h") {
    console.log(`ma-browser site - 网站 CLI 化（管理和运行 site adapter）

用法:
  ma-browser site list                      列出所有可用 adapter
  ma-browser site info <name>               查看 adapter 元信息
  ma-browser site recommend                 基于历史记录推荐 adapter
  ma-browser site search <query>            搜索 adapter
  ma-browser site <name> [args...]          运行 adapter（简写）
  ma-browser site run <name> [args...]      运行 adapter
  ma-browser site update                    更新社区 adapter 库 (git clone/pull)
  ma-browser site generate <name> <url>     为新闻站生成 adapter 包（latest → article，零 token）
  ma-browser site heal [name]               检查生成的包，站点搬家/改版后自动重新生成
    generate/heal --browser                 在已登录浏览器的同源标签页中探测（需登录的站点）

目录:
  ${LOCAL_SITES_DIR}      私有 adapter（优先）
  ${COMMUNITY_SITES_DIR}   社区 adapter

示例:
  ma-browser site update
  ma-browser site list
  ma-browser site reddit/thread https://www.reddit.com/r/LocalLLaMA/comments/...
  ma-browser site twitter/user yan5xu
  ma-browser site search reddit

创建新 adapter: ma-browser guide
报告问题: gh issue create --repo epiral/bb-sites --title "[adapter-name] 描述"
贡献社区: https://github.com/epiral/bb-sites`);
    return;
  }

  switch (subCommand) {
    case "list":   siteList(options); break;
    case "search":
      if (!args[1]) exitUsage(options, "site search: missing argument: query", "用法：ma-browser site search <query>");
      siteSearch(args[1], options);
      break;
    case "info":
      if (!args[1]) exitUsage(options, "site info: missing argument: name", "用法：ma-browser site info <name>", "ma-browser site list");
      siteInfo(args[1], options);
      break;
    case "recommend":
      await siteRecommend(options);
      break;
    case "update":  siteUpdate(options); break;
    case "generate":
      if (!args[1] || !args[2]) {
        exitUsage(options, "site generate: missing arguments: name and url", "用法：ma-browser site generate <name> <url>", "ma-browser site generate ifanr https://www.ifanr.com");
      }
      await siteGenerate(args[1], args[2], options);
      break;
    case "heal":
      await siteHeal(args[1], options);
      break;
    case "run":
      if (!args[1]) exitUsage(options, "site run: missing argument: name", "用法：ma-browser site run <name> [args...]", "ma-browser site list");
      await siteRun(args[1], args.slice(2), options);
      break;
    default:
      if (subCommand.includes("/")) {
        await siteRun(subCommand, args.slice(1), options);
      } else {
        exitUsage(options, `site: unknown subcommand "${subCommand}"`, "可用的子命令：list、info、recommend、search、run、update、generate、heal。");
      }
      break;
  }
}
