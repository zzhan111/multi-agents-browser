/**
 * Installed-adapter discovery for the MCP site_list/site_search tools (#44).
 *
 * Asks the daemon (with ?invalidate=1, since another process may have just
 * installed the library) and falls back to the local CLI only when the daemon
 * is unreachable and its adapter directories are this machine's: never across
 * a remote or connect-only boundary, and never on an auth or server error.
 * Dependencies are injected so the fallback rules are unit-testable.
 */

import { daemonStartRecovery, hintedError, isAdapterCatalogResult, queryAdapterCatalog } from "@ma-browser/shared";
import type { AdapterCatalogResult, CatalogQuery, DaemonInfo } from "@ma-browser/shared";

/** Loopback daemons share this machine's adapter directories, so the local CLI may answer for them. */
export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

/** The daemon's /api/sites answer has no install status: it is older than this MCP server. */
export function staleDaemonError(): Error {
  return hintedError(
    "version_mismatch",
    "The daemon answered /api/sites without install status; it predates this MCP server",
    "daemon 比这个 MCP 旧，两边版本不一致。停掉 daemon 再重试，让它以新版本重新启动。",
    "ma-browser daemon stop",
  );
}

export interface SiteDiscoveryDeps {
  info: DaemonInfo | null;
  connectOnly: boolean;
  /** BB_DAEMON_HOST: a non-loopback override means the catalog lives elsewhere even before daemon.json exists. */
  hostOverride?: string;
  baseUrl: (info: DaemonInfo) => string;
  headers: (info: DaemonInfo) => Record<string, string>;
  /** Runs `ma-browser site list --json` locally. */
  localCatalog: () => Promise<unknown>;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export async function discoverSiteCatalog(query: CatalogQuery, deps: SiteDiscoveryDeps): Promise<AdapterCatalogResult> {
  const { info } = deps;
  if (info) {
    const params = new URLSearchParams({ invalidate: "1" });
    if (query.q) params.set("q", query.q);
    if (query.domain) params.set("domain", query.domain);
    const url = `${deps.baseUrl(info)}/api/sites?${params}`;
    let res: globalThis.Response | undefined;
    try {
      res = await (deps.fetch ?? fetch)(url, { headers: deps.headers(info), signal: AbortSignal.timeout(deps.timeoutMs ?? 5000) });
    } catch {
      res = undefined; // unreachable: maybe fall back below
    }
    if (res) {
      if (!res.ok) throw new Error(`Daemon returned HTTP ${res.status} for /api/sites; adapter install status is unknown.`);
      const data: unknown = await res.json();
      if (!isAdapterCatalogResult(data)) throw staleDaemonError();
      return data;
    }
    if (deps.connectOnly || !isLoopbackHost(info.host)) {
      throw hintedError(
        "daemon_unreachable",
        `Cannot reach the daemon at ${deps.baseUrl(info)}; its adapter catalog lives on that host, so it was not read locally`,
        "adapter 列表在 daemon 那台机器上，连不上 daemon 就读不到。确认 daemon 在运行，再重试。",
        "ma-browser status",
      );
    }
  } else if (deps.connectOnly) {
    const start = daemonStartRecovery(true);
    throw hintedError("daemon_unreachable", "No daemon found (connect-only mode); adapter install status is unknown", start.hint, start.action);
  } else if (deps.hostOverride && !isLoopbackHost(deps.hostOverride)) {
    throw new Error(`No daemon info for BB_DAEMON_HOST=${deps.hostOverride}; its adapter catalog lives on that host, so it was not read locally.`);
  }
  const full = await deps.localCatalog();
  if (!isAdapterCatalogResult(full)) {
    throw hintedError(
      "version_mismatch",
      "The ma-browser CLI returned an adapter list without install status; it predates this MCP server",
      "本机的 ma-browser CLI 比这个 MCP 旧，两边版本不一致。更新 ma-browser，让 CLI 和 MCP 是同一个版本。",
      "ma-browser --version",
    );
  }
  // The CLI lists everything; filter here so query/domain behave exactly like the daemon.
  return queryAdapterCatalog(
    { adapters: full.adapters, sources: full.sources, diagnostics: full.diagnostics ?? [], truncated: Boolean(full.truncated) },
    query,
  );
}
