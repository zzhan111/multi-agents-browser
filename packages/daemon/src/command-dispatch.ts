/**
 * Command dispatch — handles all browser commands via CDP.
 *
 * Ported from cli/cdp-client.ts dispatchRequest, adapted to use
 * BrowserPool (one or more CDP connections) + TabStateManager for per-tab
 * state and seq tracking.
 */

import { readFileSync, mkdirSync, writeFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import os from "node:os";
import { Script } from "node:vm";
import { fileURLToPath } from "node:url";
import type {
  PageViewport,
  Request,
  Response,
  ResponseData,
  RefInfo,
  SnapshotData,
  TraceStatus,
  ViewportSettings,
} from "@ma-browser/shared";
import { HintedError, type BrowserPool, type PoolTarget } from "./browser-pool.js";
import { isOwnTab, type SnapshotRefs, type TabState } from "./tab-state.js";
import type { AgentSession } from "./session-state.js";
import type { BindingStore } from "./binding-store.js";
import type { ScratchpadManager } from "./scratchpad-manager.js";
import {
  listAdapters,
  searchAdapters,
  lookupAdapter,
  updateAdapters,
} from "./site-runner.js";
import { invalidateCatalog } from "./site-catalog.js";
import { CdpCallTimeoutError, CommandCancelledError, TabAttachTimeoutError, cdpCallContext, onOwnerCancel } from "./cdp-connection.js";
import { createAutoHealer } from "./site-autoheal.js";
import { validateUploadFiles, type FileInputInfo } from "./file-upload.js";
import type { OpenedTab } from "./new-tab-guard.js";
import {
  DEVICE_PRESETS,
  browserFetcher,
  buildAdapterScript,
  createTabProbe,
  matchTabBase,
  matchTabOrigin,
  UNTRUSTED_NOTICE,
  errorResponse,
  hasViewportSpec,
  MAX_GROUP_NAME,
  keyPressPlan,
  resolveViewport,
  DAEMON_DIR,
  shellArg,
  compareTabSnapshots,
  loadTabSnapshot,
  type SiteAdapter,
  type TabSnapshot,
} from "@ma-browser/shared";

const autoHealer = createAutoHealer();

export interface DispatchContext {
  bindingStore?: BindingStore;
  scratchpadManager?: ScratchpadManager;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface RawDomTextNode {
  type: "TEXT_NODE";
  text: string;
  isVisible: boolean;
}

interface RawDomElementNode {
  tagName: string;
  xpath: string | null;
  attributes: Record<string, string>;
  children: string[];
  isVisible?: boolean;
  isInteractive?: boolean;
  isTopElement?: boolean;
  isInViewport?: boolean;
  highlightIndex?: number;
  shadowRoot?: boolean;
  crossOrigin?: boolean;
  frameOrigin?: string;
}

type RawDomTreeNode = RawDomTextNode | RawDomElementNode;

interface BuildDomTreeResult {
  rootId: string;
  map: Record<string, RawDomTreeNode>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function buildRequestError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Extended response data with daemon-specific fields.
 * Relaxes frameInfo.frameId to accept string (CDP uses string frame IDs).
 */
type ExtResponseData = Omit<ResponseData, "tabs" | "frameInfo"> & {
  tabs?: Array<Record<string, unknown>>;
  frameInfo?: {
    selector?: string;
    name?: string;
    url?: string;
    frameId?: string | number;
  };
};

function ok(id: string, data?: ExtResponseData): Response {
  return { id, success: true, data: data as ResponseData };
}

function fail(id: string, error: unknown): Response {
  if (isHinted(error)) return errorResponse(id, error.code, error.message, error.hint, error.action);
  return { id, success: false, error: buildRequestError(error).message };
}

/** An error that brings its own code, hint and action: the daemon's HintedError or shared's hintedError(). */
function isHinted(error: unknown): error is HintedError {
  if (error instanceof HintedError) return true;
  const e = error as Partial<HintedError> | null;
  return error instanceof Error && typeof e?.code === "string" && typeof e.hint === "string" && typeof e.action === "string";
}

/** Failure carrying a recovery hint and a runnable fix, so clients can show more than an error string. */
/** Credential headers never leave the daemon in network output. */
const SECRET_HEADERS = new Set(["cookie", "set-cookie", "authorization", "proxy-authorization"]);

function redactHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!headers) return headers;
  return Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k, SECRET_HEADERS.has(k.toLowerCase()) ? "[redacted]" : v]),
  );
}

/**
 * A renderer that answered nothing for a whole command budget and still does
 * not answer a liveness probe. Nothing of this command reached the page. Only
 * the session that opened or claimed the tab is told to close it; on anyone
 * else's tab (e.g. the user's own page busy exporting a report) the agent
 * checks again later or tells the user.
 */
function unresponsiveResponse(id: string, tab: TabState, session?: AgentSession): Response {
  const own = isOwnTab(tab, session?.id);
  const detail = tab.unresponsiveReason ? `: ${tab.unresponsiveReason}` : "";
  return errorResponse(
    id,
    "tab_unresponsive",
    `Tab ${tab.shortId} is not responding (tab_unresponsive)${detail}`,
    own
      ? "这个标签页的渲染进程没有响应（页面卡死，或在 chrome://crash 之类的操作后挂住），本次命令没有发给页面。open 一个网址或 refresh 会先停掉卡住的脚本再加载，通常几秒内恢复；仍不行就 open 一个不同源的地址（如 about:blank），或关掉这个标签再重新 open"
      : "这个标签页的渲染进程没有响应，本次命令没有发给页面。这个标签不是当前会话打开的，可能是用户的页面在忙（例如导出报表），不要关闭它；稍后再试，或告诉用户",
    own ? `ma-browser tab close --id ${tab.shortId}` : "",
  );
}

/**
 * A close that names no tab acts on the session's current tab, which may be a
 * tab the session only selected or read (the user's, or another agent's).
 */
function notOwnTabCloseResponse(id: string, tab: TabState): Response {
  return errorResponse(
    id,
    "not_own_tab",
    `Tab ${tab.shortId} was not opened or claimed by this session; nothing was closed`,
    "不带标签的关闭只关当前会话自己打开或认领的标签。当前标签不是，可能是用户或别的 agent 的，它还开着。要关本会话的标签，先用 tab list 找到它的短 ID，再用 tab close --id 指定",
    "ma-browser tab list",
  );
}

/**
 * open or refresh replaced a hung or crashed page (the navigation was sent),
 * but the page did not answer within OPEN_RECOVER_MS: still loading, or stuck too.
 */
function openStuckResponse(id: string, tab: TabState, what: string): Response {
  return errorResponse(
    id,
    "tab_unresponsive",
    `Tab ${tab.shortId}: the page did not answer within ${OPEN_RECOVER_MS / 1000}s after loading it (tab_unresponsive)`,
    `${what} ${OPEN_RECOVER_MS / 1000} 秒内没有回应，可能还在加载，也可能卡住了；先用 get url 或 snapshot 看一下，再决定要不要换一个不同源的地址（如 about:blank）重开`,
    `ma-browser get url --tab ${tab.shortId}`,
  );
}

/** Actions that still make sense on a crashed tab. */
const CRASH_SAFE_ACTIONS = new Set<string>(["open", "refresh", "tab_close", "tab_select", "tab_claim", "tab_release", "close"]);

// ---------------------------------------------------------------------------
// buildDomTree script loading
// ---------------------------------------------------------------------------

let cachedBuildDomTreeScript: string | null = null;

function loadBuildDomTreeScript(): string {
  if (cachedBuildDomTreeScript) return cachedBuildDomTreeScript;

  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    // Built dist: dist/daemon.js → ../packages/shared/buildDomTree.js
    path.resolve(currentDir, "../packages/shared/buildDomTree.js"),
    // Dev mode: packages/daemon/src/ → ../../shared/buildDomTree.js
    path.resolve(currentDir, "../../shared/buildDomTree.js"),
    // npm installed: dist/daemon.js → same level
    path.resolve(currentDir, "./buildDomTree.js"),
    path.resolve(currentDir, "../buildDomTree.js"),
  ];
  for (const candidate of candidates) {
    try {
      cachedBuildDomTreeScript = readFileSync(candidate, "utf8");
      return cachedBuildDomTreeScript;
    } catch {}
  }
  throw new Error("Cannot find buildDomTree.js");
}

// ---------------------------------------------------------------------------
// Snapshot building
// ---------------------------------------------------------------------------

function convertBuildDomTreeResult(
  result: BuildDomTreeResult,
  options: { interactiveOnly: boolean; compact: boolean; maxDepth?: number; selector?: string },
): SnapshotData {
  const { interactiveOnly, compact, maxDepth, selector } = options;
  const { rootId, map } = result;
  const refs: Record<string, RefInfo> = {};
  const lines: string[] = [];

  const getRole = (node: RawDomElementNode): string => {
    const tagName = node.tagName.toLowerCase();
    const role = node.attributes?.role;
    if (role) return role;
    const type = node.attributes?.type?.toLowerCase() || "text";
    const inputRoleMap: Record<string, string> = {
      text: "textbox", password: "textbox", email: "textbox", url: "textbox", tel: "textbox",
      search: "searchbox", number: "spinbutton", range: "slider", checkbox: "checkbox",
      radio: "radio", button: "button", submit: "button", reset: "button", file: "button",
    };
    const roleMap: Record<string, string> = {
      a: "link", button: "button", input: inputRoleMap[type] || "textbox", select: "combobox",
      textarea: "textbox", img: "image", nav: "navigation", main: "main", header: "banner",
      footer: "contentinfo", aside: "complementary", form: "form", table: "table", ul: "list",
      ol: "list", li: "listitem", h1: "heading", h2: "heading", h3: "heading", h4: "heading",
      h5: "heading", h6: "heading", dialog: "dialog", article: "article", section: "region",
      label: "label", details: "group", summary: "button",
    };
    return roleMap[tagName] || tagName;
  };

  const collectTextContent = (node: RawDomElementNode, nodeMap: Record<string, RawDomTreeNode>, depthLimit = 5): string => {
    const texts: string[] = [];
    const visit = (nodeId: string, depth: number): void => {
      if (depth > depthLimit) return;
      const currentNode = nodeMap[nodeId];
      if (!currentNode) return;
      if ("type" in currentNode && currentNode.type === "TEXT_NODE") {
        const text = currentNode.text.trim();
        if (text) texts.push(text);
        return;
      }
      for (const childId of (currentNode as RawDomElementNode).children || []) visit(childId, depth + 1);
    };
    for (const childId of node.children || []) visit(childId, 0);
    return texts.join(" ").trim();
  };

  const getName = (node: RawDomElementNode): string | undefined => {
    const attrs = node.attributes || {};
    return attrs["aria-label"] || attrs.title || attrs.placeholder || attrs.alt || attrs.value || collectTextContent(node, map) || attrs.name || undefined;
  };

  // `[file accept=".pdf" multiple]` so agents can spot upload targets for `upload`.
  const fileInputTag = (node: RawDomElementNode): string => {
    const attrs = node.attributes || {};
    if (node.tagName.toLowerCase() !== "input" || attrs.type?.toLowerCase() !== "file") return "";
    let tag = " [file";
    if (attrs.accept) tag += ` accept=${JSON.stringify(attrs.accept)}`;
    if ("multiple" in attrs) tag += " multiple";
    return tag + "]";
  };

  // Annotate cross-origin / sandboxed iframes so snapshot never silently looks empty.
  const crossOriginTag = (node: RawDomElementNode): string => {
    if (!node.crossOrigin) return "";
    const origin = node.frameOrigin ? ` ${node.frameOrigin}` : "";
    return ` [cross-origin${origin}: 内容未展开 / content not expanded]`;
  };

  const truncateText = (text: string, length = 50): string =>
    text.length <= length ? text : `${text.slice(0, length - 3)}...`;

  const selectorText = selector?.trim().toLowerCase();
  const matchesSelector = (node: RawDomElementNode, role: string, name?: string): boolean => {
    if (!selectorText) return true;
    const haystack = [node.tagName, role, name, node.xpath || "", node.frameOrigin || "", ...Object.values(node.attributes || {})].join(" ").toLowerCase();
    return haystack.includes(selectorText);
  };

  if (interactiveOnly) {
    const interactiveNodes = Object.entries(map)
      .filter(([, node]) => !("type" in node) && node.highlightIndex !== undefined && node.highlightIndex !== null)
      .map(([id, node]) => ({ id, node: node as RawDomElementNode }))
      .sort((a, b) => (a.node.highlightIndex ?? 0) - (b.node.highlightIndex ?? 0));

    for (const { node } of interactiveNodes) {
      const refId = String(node.highlightIndex);
      const role = getRole(node);
      const name = getName(node);
      if (!matchesSelector(node, role, name)) continue;
      refs[refId] = { xpath: node.xpath || "", role, name, tagName: node.tagName.toLowerCase() } as RefInfo;
      // Compact: hide nameless elements without a semantic role (bare <span>, <div>);
      // their refs stay valid. Names are cut shorter.
      if (compact && !name && role === node.tagName.toLowerCase()) continue;
      // Compact writes the ref the way commands take it (`click @12`): `@12 link "Docs"`.
      let line = compact ? `@${refId} ${role}` : `${role} [ref=${refId}]`;
      if (name) line += ` ${JSON.stringify(truncateText(name, compact ? 40 : 50))}`;
      line += fileInputTag(node);
      lines.push(line);
    }
    const crossOriginFrames = Object.values(map)
      .filter((node): node is RawDomElementNode => !("type" in node) && node.crossOrigin === true);
    for (const node of crossOriginFrames) {
      const role = getRole(node);
      const name = getName(node);
      if (!matchesSelector(node, role, name)) continue;
      let line = `${role}`;
      if (name) line += ` ${JSON.stringify(truncateText(name, compact ? 40 : 50))}`;
      line += crossOriginTag(node);
      lines.push(line);
    }
    return { snapshot: lines.join("\n"), refs };
  }

  const walk = (nodeId: string, depth: number): void => {
    if (maxDepth !== undefined && depth > maxDepth) return;
    const node = map[nodeId];
    if (!node) return;

    if ("type" in node && node.type === "TEXT_NODE") {
      const text = node.text.trim();
      if (!text) return;
      lines.push(`${"  ".repeat(depth)}- text ${JSON.stringify(truncateText(text, compact ? 80 : 120))}`);
      return;
    }

    const el = node as RawDomElementNode;
    const role = getRole(el);
    const name = getName(el);
    if (!matchesSelector(el, role, name)) {
      for (const childId of el.children || []) walk(childId, depth + 1);
      return;
    }

    const indent = "  ".repeat(depth);
    const refId = el.highlightIndex !== undefined && el.highlightIndex !== null ? String(el.highlightIndex) : null;
    let line = compact && refId ? `${indent}- @${refId} ${role}` : `${indent}- ${role}`;
    if (refId && !compact) line += ` [ref=${refId}]`;
    if (name) line += ` ${JSON.stringify(truncateText(name, compact ? 50 : 80))}`;
    line += fileInputTag(el);
    line += crossOriginTag(el);
    if (!compact) line += ` <${el.tagName.toLowerCase()}>`;
    lines.push(line);

    if (refId) {
      refs[refId] = { xpath: el.xpath || "", role, name, tagName: el.tagName.toLowerCase() } as RefInfo;
    }

    for (const childId of el.children || []) walk(childId, depth + 1);
  };

  walk(rootId, 0);
  return { snapshot: lines.join("\n"), refs };
}

/** `wait @ref` / `wait <selector>`: default timeout and poll interval. */
const WAIT_ELEMENT_DEFAULT_MS = 10_000;
const WAIT_POLL_MS = 100;
/** How long `open` waits for the page to finish loading. */
const OPEN_LOAD_TIMEOUT_MS = 30_000;
/** How long open waits for a hung or crashed tab's renderer before giving up on it. */
const OPEN_PROBE_MS = 2_000;
/** How long open waits for the new page in a tab whose old renderer was hung or crashed. */
const OPEN_RECOVER_MS = 5_000;

/** Page script: is the element found by `locate` attached, rendered and not hidden? */
function isShownScript(locate: string): string {
  return `(() => {
    const el = ${locate};
    if (!(el instanceof Element) || !el.isConnected) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    return el.checkVisibility ? el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) : true;
  })()`;
}

/** Sleep that ends early (rejecting) when the command running it is cancelled, freeing its tab. */
function sleep(ms: number): Promise<void> {
  const owner = cdpCallContext.getStore();
  return new Promise<void>((resolve, reject) => {
    let off = () => {};
    const timer = setTimeout(() => { off(); resolve(); }, ms);
    if (owner !== undefined) {
      off = onOwnerCancel(owner, () => { clearTimeout(timer); reject(new CommandCancelledError()); });
    }
  });
}

/** Polling helpers swallow page errors (mid-navigation), never a cancellation. */
function rethrowCancel<T>(fallback: T): (err: unknown) => T {
  return (err) => {
    if (err instanceof CommandCancelledError) throw err;
    return fallback;
  };
}

/**
 * Wait until the tab's document has finished loading (readyState "complete")
 * and left the initial about:blank. With `oldDocumentMarker` (a window
 * property set on the page before navigating), the old document's "complete"
 * does not count. Returns the final state either way.
 */
async function waitForLoad(
  cdp: BrowserPool,
  targetId: string,
  url: string,
  oldDocumentMarker?: string,
  // After a hung or crashed renderer: each poll waits this long at most, and the whole wait is short.
  recovering = false,
): Promise<{ readyState: string; url: string; title: string; loaded: boolean; answered: boolean }> {
  const started = Date.now();
  const wantsBlank = url.startsWith("about:");
  const stillOld = oldDocumentMarker ? `${JSON.stringify(oldDocumentMarker)} in window` : "false";
  let last = { readyState: "", url: "", title: "", old: true };
  // Whether the latest poll got an answer. A page that answered "loading" once
  // and then went into a loop keeps its last state, but has stopped answering.
  let answered = false;
  for (;;) {
    answered = await cdp.sessionCommand<{ result: { value?: typeof last } }>(targetId, "Runtime.evaluate", {
      expression: `({ readyState: document.readyState, url: location.href, title: document.title, old: ${stillOld} })`,
      returnByValue: true,
    }, recovering ? OPEN_PROBE_MS : undefined).then((r) => {
      last = r.result.value ?? { ...last, old: true };
      return true;
    }, (err) => {
      if (err instanceof CommandCancelledError) throw err;
      last = { ...last, old: true };
      return false;
    });
    const { old, ...state } = last;
    if (!old && state.readyState === "complete" && (wantsBlank || state.url !== "about:blank")) return { ...state, loaded: true, answered };
    if (Date.now() - started >= (recovering ? OPEN_RECOVER_MS : OPEN_LOAD_TIMEOUT_MS)) return { ...state, loaded: false, answered };
    await sleep(WAIT_POLL_MS);
  }
}

/**
 * Before replacing a page (open, refresh): does its renderer answer within
 * OPEN_PROBE_MS? If not, stop the script holding its main thread, so the
 * renderer can let the old document go. Returns whether it was hung.
 */
async function stopIfHung(cdp: BrowserPool, targetId: string, tab: TabState, expression: string): Promise<boolean> {
  if (tab.crashed) return true;
  const hung = tab.unresponsive || await cdp.sessionCommand(targetId, "Runtime.evaluate", { expression, returnByValue: true }, OPEN_PROBE_MS)
    .then(() => false, (err) => {
      if (err instanceof CommandCancelledError) throw err;
      return err instanceof CdpCallTimeoutError;
    });
  if (hung) await cdp.sessionCommand(targetId, "Runtime.terminateExecution", {}, OPEN_PROBE_MS).catch(rethrowCancel(undefined));
  return hung;
}

/** `open` response fields: where the tab ended up and whether it finished loading. */
function openResult(page: Awaited<ReturnType<typeof waitForLoad>>, requested: string): ExtResponseData {
  return { url: page.url || requested, title: page.title, readyState: page.readyState };
}

/** How long a screenshot waits for the browser to produce a frame. */
const SCREENSHOT_CAPTURE_TIMEOUT_MS = 8_000;

const CLEANUP_HIGHLIGHTS_SCRIPT = `(() => {
  if (window._highlightCleanupFunctions && window._highlightCleanupFunctions.length) {
    window._highlightCleanupFunctions.forEach(fn => { try { fn(); } catch {} });
    window._highlightCleanupFunctions = [];
  }
  const c = document.getElementById('playwright-highlight-container');
  if (c) c.remove();
})()`;

async function buildSnapshot(
  cdp: BrowserPool,
  targetId: string,
  tab: TabState,
  refKey: string,
  request: Request,
): Promise<SnapshotData> {
  const script = loadBuildDomTreeScript();
  const buildArgs = {
    showHighlightElements: !!request.highlight,
    focusHighlightIndex: -1,
    viewportExpansion: -1,
    debugMode: false,
    startId: 0,
    startHighlightIndex: 0,
  };
  // Returns [tree, elements]: the tree comes back by value, the elements stay in
  // the page as a remote array, so a ref resolves to the exact element this
  // snapshot saw. The array dies with the document, which makes refs go stale
  // on navigation instead of matching whatever now sits at the same XPath.
  const expression = `(() => { ${script}; const fn = globalThis.buildDomTree ?? (typeof window !== 'undefined' ? window.buildDomTree : undefined); if (typeof fn !== 'function') { throw new Error('buildDomTree is not available after script injection'); } const elementSink = []; return [fn(Object.assign(${JSON.stringify(buildArgs)}, { elementSink })), elementSink]; })()`;
  const pair = await cdp.evaluate<{ objectId?: string }>(targetId, expression, false);
  const pick = async <T>(index: number, returnByValue: boolean) => {
    const call = await cdp.sessionCommand<{ result: { value?: T; objectId?: string } }>(targetId, "Runtime.callFunctionOn", {
      objectId: pair.objectId,
      functionDeclaration: `function() { return this[${index}]; }`,
      returnByValue,
    });
    return call.result;
  };
  const value = (await pick<BuildDomTreeResult | null>(0, true)).value;
  const elementsObjectId = (await pick<unknown>(1, false)).objectId;
  await cdp.sessionCommand(targetId, "Runtime.releaseObject", { objectId: pair.objectId }).catch(() => {});
  const previous = tab.refs.get(refKey)?.elementsObjectId;
  if (previous) await cdp.sessionCommand(targetId, "Runtime.releaseObject", { objectId: previous }).catch(() => {});

  if (!value || !value.map || !value.rootId) {
    const title = await cdp.evaluate<string>(targetId, "document.title", true);
    const pageUrl = await cdp.evaluate<string>(targetId, "location.href", true);
    tab.refs.set(refKey, { refs: {} });
    return { snapshot: title || pageUrl, refs: {} };
  }

  const snapshot = convertBuildDomTreeResult(value, {
    interactiveOnly: !!request.interactive,
    compact: !!request.compact,
    maxDepth: request.maxDepth,
    selector: request.selector,
  });
  const entry: SnapshotRefs = { refs: snapshot.refs || {}, elementsObjectId, loaderId: await mainLoaderId(cdp, targetId) };
  tab.refs.set(refKey, entry);
  // Node IDs only matter after a re-attach; on a large page reading them takes
  // seconds, so fill them in after the snapshot returns, outside its command
  // (cancellation, timeout accounting). Until then a re-attach reports stale_ref.
  if (elementsObjectId) {
    cdpCallContext.exit(() => {
      const current = () => tab.refs.get(refKey) === entry;
      void backendIdsOf(cdp, targetId, elementsObjectId, Object.keys(entry.refs), current)
        .then((ids) => { if (ids) entry.backendIds = ids; }, () => {});
    });
  }
  return limitSnapshot(snapshot, request.maxChars);
}

/** Cut the snapshot text at a line boundary to at most `maxChars`, saying how much was left out. */
function limitSnapshot(snapshot: SnapshotData, maxChars?: number): SnapshotData {
  if (!maxChars || maxChars <= 0 || snapshot.snapshot.length <= maxChars) return snapshot;
  const lines = snapshot.snapshot.split("\n");
  let used = 0;
  let kept = 0;
  while (kept < lines.length && used + lines[kept].length + 1 <= maxChars) used += lines[kept++].length + 1;
  const note = `… 已截断：显示 ${kept}/${lines.length} 行（上限 ${maxChars} 字符）。用 selector 缩小范围，或调大 maxChars。 (truncated: showing ${kept} of ${lines.length} lines; narrow with selector or raise maxChars)`;
  return { ...snapshot, snapshot: [...lines.slice(0, kept), note].join("\n"), truncated: true };
}

// ---------------------------------------------------------------------------
// Ref resolution
// ---------------------------------------------------------------------------

/** Errors CDP returns for a remote object it no longer has (document gone or CDP session replaced). */
const GONE_OBJECT = /Could not find object|Cannot find context|context with specified id|Execution context was destroyed|Inspected target navigated|Invalid remote object|No object with given id/i;

/** The tab's current main-frame document (a new document gets a new loaderId). */
async function mainLoaderId(cdp: BrowserPool, targetId: string): Promise<string | undefined> {
  const tree = await cdp.sessionCommand<{ frameTree: { frame: { loaderId?: string } } }>(targetId, "Page.getFrameTree").catch(rethrowCancel(undefined));
  return tree?.frameTree.frame.loaderId;
}

/**
 * backendNodeId of each element in the snapshot's remote array, by ref number.
 * The elements are read through a copy in a throwaway object group, so one
 * releaseObjectGroup frees them all instead of one release per element.
 */
async function backendIdsOf(
  cdp: BrowserPool,
  targetId: string,
  elementsObjectId: string,
  refs: string[],
  current: () => boolean,
): Promise<Record<string, number> | undefined> {
  const objectGroup = `ma-backend-ids-${Date.now()}`;
  try {
    const copy = await cdp.sessionCommand<{ result: { objectId?: string } }>(targetId, "Runtime.callFunctionOn", {
      objectId: elementsObjectId, functionDeclaration: "function() { return this.slice(); }", objectGroup,
    });
    const props = await cdp.sessionCommand<{ result: Array<{ name: string; value?: { objectId?: string } }> }>(
      targetId, "Runtime.getProperties", { objectId: copy.result.objectId, ownProperties: true },
    );
    const wanted = new Set(refs);
    const items = props.result.filter((p) => wanted.has(p.name) && p.value?.objectId);
    const ids: Record<string, number> = {};
    // In chunks, giving up once a newer snapshot has replaced this one.
    for (let i = 0; i < items.length; i += 200) {
      if (!current()) return undefined;
      await Promise.all(items.slice(i, i + 200).map(async (p) => {
        const described = await cdp.sessionCommand<{ node: { backendNodeId: number } }>(targetId, "DOM.describeNode", { objectId: p.value!.objectId! });
        ids[p.name] = described.node.backendNodeId;
      }));
    }
    return ids;
  } finally {
    await cdp.sessionCommand(targetId, "Runtime.releaseObjectGroup", { objectGroup }).catch(() => {});
  }
}

function staleRefError(ref: string, tab: TabState): HintedError {
  return new HintedError(
    "stale_ref",
    `stale_ref: ref ${ref} no longer points to the element from your snapshot (the page navigated or re-rendered); nothing was done`,
    "页面已跳转或重新渲染，旧 ref 已失效，没有执行任何操作。请先重新 snapshot，再用新的 ref",
    `ma-browser snapshot -i --tab ${tab.shortId}`,
  );
}

/**
 * The calling session's ref as a remote element (caller releases it): the
 * exact element its last snapshot saw, never another session's. The snapshot
 * holds its elements as a remote array; when the CDP session that owns that
 * array is gone (browser detached and attached again) but the document is the
 * same, the very same node is resolved again from its backendNodeId (a moved
 * node is still found; nothing is guessed by position). A new document, a node
 * that no longer resolves, or (with requireConnected) a removed element is stale_ref.
 */
async function refElement(cdp: BrowserPool, targetId: string, tab: TabState, refKey: string, ref: string, requireConnected: boolean): Promise<string> {
  const snap = tab.refs.get(refKey);
  const info = snap?.refs[ref];
  if (!snap || !info) {
    throw new HintedError(
      "unknown_ref",
      `unknown_ref: ref ${ref} is not in your latest snapshot of tab ${tab.shortId}; nothing was done`,
      "ref 来自你自己最近一次对这个标签的 snapshot；其他会话的 ref 不能用。请先重新 snapshot，再用新的 ref",
      `ma-browser snapshot -i --tab ${tab.shortId}`,
    );
  }
  let objectId: string | undefined;
  let gone = !snap.elementsObjectId;
  if (snap.elementsObjectId) {
    try {
      const call = await cdp.sessionCommand<{ result: { objectId?: string } }>(targetId, "Runtime.callFunctionOn", {
        objectId: snap.elementsObjectId,
        functionDeclaration: "function(i) { return this[i] || null; }",
        arguments: [{ value: Number(ref) }],
        returnByValue: false,
      });
      objectId = call.result.objectId;
    } catch (error) {
      if (!GONE_OBJECT.test(buildRequestError(error).message)) throw error;
      gone = true;
    }
  }
  const backendNodeId = snap.backendIds?.[ref];
  if (gone && backendNodeId && snap.loaderId && snap.loaderId === await mainLoaderId(cdp, targetId)) {
    const resolved = await cdp.sessionCommand<{ object: { objectId?: string } }>(targetId, "DOM.resolveNode", { backendNodeId })
      .catch(rethrowCancel(undefined));
    objectId = resolved?.object.objectId;
  }
  if (!objectId) throw staleRefError(ref, tab);
  if (requireConnected) {
    const connected = await cdp.sessionCommand<{ result: { value?: boolean } }>(targetId, "Runtime.callFunctionOn", {
      objectId, functionDeclaration: "function() { return this.isConnected; }", returnByValue: true,
    });
    if (connected.result.value !== true) {
      await cdp.sessionCommand(targetId, "Runtime.releaseObject", { objectId }).catch(() => {});
      throw staleRefError(ref, tab);
    }
  }
  return objectId;
}

/** Resolve the calling session's ref to the backend node of the element its last snapshot saw. */
async function parseRef(cdp: BrowserPool, targetId: string, tab: TabState, refKey: string, ref: string): Promise<number> {
  const objectId = await refElement(cdp, targetId, tab, refKey, ref, true);
  try {
    const described = await cdp.sessionCommand<{ node: { backendNodeId: number } }>(targetId, "DOM.describeNode", { objectId });
    return described.node.backendNodeId;
  } finally {
    await cdp.sessionCommand(targetId, "Runtime.releaseObject", { objectId }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// File upload
// ---------------------------------------------------------------------------

// Runs on the targeted element; returns the file input to use, or a string
// describing why there is none.
const FIND_FILE_INPUT_FN = `function() {
  const isFile = (el) => el instanceof HTMLInputElement && el.type === 'file';
  if (isFile(this)) return this;
  if (this instanceof HTMLLabelElement && isFile(this.control)) return this.control;
  for (const root of [this, this.shadowRoot]) {
    const inner = root && root.querySelector && root.querySelector('input[type=file]');
    if (inner) return inner;
  }
  return this instanceof Element ? '<' + this.tagName.toLowerCase() + '>' : String(this);
}`;

// Arms one-shot input/change listeners and reports the input's constraints.
const ARM_FILE_INPUT_FN = `function() {
  const seen = { input: false, change: false };
  this.__maUploadEvents = seen;
  this.addEventListener('input', () => { seen.input = true; }, { once: true, capture: true });
  this.addEventListener('change', () => { seen.change = true; }, { once: true, capture: true });
  return { multiple: this.multiple, accept: this.getAttribute('accept') || '', disabled: this.disabled };
}`;

// Fires input/change only if Chrome did not, then reports the input's files.
const FINISH_FILE_INPUT_FN = `function() {
  const seen = this.__maUploadEvents || { input: false, change: false };
  const fired = { input: seen.input, change: seen.change };
  if (!seen.input) this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  if (!seen.change) this.dispatchEvent(new Event('change', { bubbles: true }));
  delete this.__maUploadEvents;
  const files = Array.from(this.files || []).map((f) => ({ name: f.name, size: f.size, type: f.type }));
  return { files, events: fired };
}`;

/** The element a command targets: a snapshot ref, or else a CSS selector (first match). */
async function resolveTargetNode(cdp: BrowserPool, targetId: string, tab: TabState, refKey: string, request: Request): Promise<number> {
  if (request.ref) return parseRef(cdp, targetId, tab, refKey, request.ref);
  const { objectId } = await resolveUploadTarget(cdp, targetId, tab, refKey, request);
  const described = await cdp.sessionCommand<{ node: { backendNodeId: number } }>(targetId, "DOM.describeNode", { objectId });
  return described.node.backendNodeId;
}

async function resolveUploadTarget(
  cdp: BrowserPool,
  targetId: string,
  tab: TabState,
  refKey: string,
  request: Request,
): Promise<{ objectId: string; label: string }> {
  if (request.ref) {
    const backendNodeId = await parseRef(cdp, targetId, tab, refKey, request.ref);
    const resolved = await cdp.sessionCommand<{ object: { objectId: string } }>(targetId, "DOM.resolveNode", { backendNodeId });
    return { objectId: resolved.object.objectId, label: `@${request.ref}` };
  }
  const selector = request.selector!;
  const found = await cdp.sessionCommand<{
    result: { objectId?: string; subtype?: string };
    exceptionDetails?: { exception?: { description?: string }; text?: string };
  }>(targetId, "Runtime.evaluate", {
    expression: `document.querySelector(${JSON.stringify(selector)})`,
    returnByValue: false,
  });
  if (found.exceptionDetails) {
    throw new Error(`Invalid selector ${JSON.stringify(selector)}: ${found.exceptionDetails.exception?.description?.split("\n")[0] ?? found.exceptionDetails.text}`);
  }
  if (!found.result.objectId || found.result.subtype === "null") {
    throw new Error(`No element matches selector ${JSON.stringify(selector)}`);
  }
  return { objectId: found.result.objectId, label: JSON.stringify(selector) };
}

async function uploadFiles(
  cdp: BrowserPool,
  targetId: string,
  tab: TabState,
  refKey: string,
  request: Request,
): Promise<{ files: string[]; uploadedFiles: Array<{ name: string; size: number; type: string }>; uploadEvents: { input: boolean; change: boolean } }> {
  const callOn = async <T>(objectId: string, functionDeclaration: string, returnByValue: boolean) => {
    const call = await cdp.sessionCommand<{
      result: { value?: T; objectId?: string; type?: string; subtype?: string };
      exceptionDetails?: { exception?: { description?: string }; text?: string };
    }>(targetId, "Runtime.callFunctionOn", { objectId, functionDeclaration, returnByValue });
    if (call.exceptionDetails) {
      throw new Error(call.exceptionDetails.exception?.description || call.exceptionDetails.text || "Runtime.callFunctionOn failed");
    }
    return call.result;
  };

  const target = await resolveUploadTarget(cdp, targetId, tab, refKey, request);
  const found = await callOn<string>(target.objectId, FIND_FILE_INPUT_FN, false);
  if (found.type === "string" || !found.objectId) {
    throw new HintedError(
      "not_file_input",
      `${target.label} (${found.value ?? "element"}) is not a file input and contains none`,
      "这个元素不是文件输入框，里面也没有。自定义上传控件常把真正的 <input type=file> 藏起来，改用选择器指向它，例如 `ma-browser upload 'input[type=file]' <文件>`。",
      "",
    );
  }
  const inputId = found.objectId;
  const info = (await callOn<FileInputInfo>(inputId, ARM_FILE_INPUT_FN, true)).value!;
  const files = validateUploadFiles(request.files, info, { force: request.force });
  await cdp.sessionCommand(targetId, "DOM.setFileInputFiles", { files, objectId: inputId });
  const done = (await callOn<{ files: Array<{ name: string; size: number; type: string }>; events: { input: boolean; change: boolean } }>(
    inputId,
    FINISH_FILE_INPUT_FN,
    true,
  )).value!;
  return { files, uploadedFiles: done.files, uploadEvents: done.events };
}

// ---------------------------------------------------------------------------
// Files across machines (upload bytes in, download bytes out)
// ---------------------------------------------------------------------------

const UPLOAD_DIR = path.join(DAEMON_DIR, "uploads");
const UPLOAD_KEEP_MS = 24 * 60 * 60 * 1000;
/** Largest download the daemon sends back inline (base64 in the JSON response). */
const DOWNLOAD_MAX_BYTES = 32 * 1024 * 1024;

/**
 * Write an upload's bytes (sent by a client on another machine) into a fresh
 * directory under the daemon's own home and return their paths. Pages may
 * read the files after the command, so they stay for a day.
 */
function writeUploadedBytes(fileData: Array<{ name: string; data: string }>): string[] {
  try {
    for (const entry of readdirSync(UPLOAD_DIR)) {
      const dir = path.join(UPLOAD_DIR, entry);
      if (Date.now() - statSync(dir).mtimeMs > UPLOAD_KEEP_MS) rmSync(dir, { recursive: true, force: true });
    }
  } catch { /* first upload */ }
  const dir = path.join(UPLOAD_DIR, randomBytes(6).toString("hex"));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return fileData.map(({ name, data }, i) => {
    const safe = path.basename(String(name).replace(/[\\/]/g, "_")).replace(/^\.+$/, "") || `file-${i + 1}`;
    const file = path.join(dir, safe);
    writeFileSync(file, Buffer.from(String(data), "base64"), { mode: 0o600 });
    return file;
  });
}

interface FrameTreeNode { frame: { id: string }; childFrames?: FrameTreeNode[] }

/**
 * Click the target, wait for the download it starts in this tab to finish,
 * and return the file with its bytes. The browser keeps its own download
 * behavior (folder, naming); CDP only reports where the file landed.
 */
async function downloadViaClick(
  cdp: BrowserPool,
  targetId: string,
  tab: TabState,
  refKey: string,
  request: Request,
  session: AgentSession | undefined,
): Promise<NonNullable<ResponseData["download"]>> {
  const conn = await cdp.connFor(targetId);
  const { frameTree } = await cdp.sessionCommand<{ frameTree: FrameTreeNode }>(targetId, "Page.getFrameTree", {});
  const frames = new Set<string>();
  const walk = (node: FrameTreeNode) => { frames.add(node.frame.id); node.childFrames?.forEach(walk); };
  walk(frameTree);
  await conn.browserCommand("Browser.setDownloadBehavior", { behavior: "default", eventsEnabled: true });

  let off = () => {};
  let offCancel = () => {};
  let startTimer: NodeJS.Timeout | undefined;
  const finished = new Promise<{ url: string; filePath: string; suggested: string }>((resolve, reject) => {
    let guid: string | undefined;
    let url = "";
    let suggested = "";
    off = conn.onBrowserEvent((method, params) => {
      if (method === "Browser.downloadWillBegin" && !guid && frames.has(String(params.frameId))) {
        guid = String(params.guid);
        url = String(params.url ?? "");
        suggested = String(params.suggestedFilename ?? "");
        clearTimeout(startTimer);
      } else if (method === "Browser.downloadProgress" && guid && params.guid === guid) {
        if (params.state === "completed") {
          if (typeof params.filePath === "string") resolve({ url, filePath: params.filePath, suggested });
          else reject(new Error("download_failed: the browser finished the download but did not report where it saved the file"));
        } else if (params.state === "canceled") {
          reject(new HintedError("download_failed", "download_failed: the browser canceled the download", "浏览器取消了这次下载（可能被拦截或要求另存为）。请看页面上的提示，必要时告诉用户。", ""));
        }
      }
    });
    const owner = cdpCallContext.getStore();
    if (owner !== undefined) offCancel = onOwnerCancel(owner, () => reject(new CommandCancelledError()));
    startTimer = setTimeout(() => reject(new HintedError(
      "download_not_started",
      "download_not_started: no download started in this tab within 10s of the click",
      "点击后这个标签没有开始下载。下载可能在新标签里打开了，或者这个元素不是下载链接；先 snapshot 确认要点的元素。",
      `ma-browser snapshot -i --tab ${tab.shortId}`,
    )), 10_000);
  });
  finished.catch(() => {});
  try {
    const backendNodeId = await resolveTargetNode(cdp, targetId, tab, refKey, request);
    const point = await getInteractablePoint(cdp, targetId, backendNodeId);
    if (point.coveredBy) {
      throw new HintedError(
        "target_covered",
        `target_covered: the download target is covered by <${point.coveredBy}>; nothing was clicked`,
        "目标被遮罩、弹窗或验证码挡住了，ma-browser 不会穿透点击。请先关掉遮挡物（或请用户处理验证码），然后重新 snapshot 再下载",
        `ma-browser snapshot -i --tab ${tab.shortId}`,
      );
    }
    // A download link with target=_blank starts its download in the tab it opens.
    await cdp.newTabGuard.run(targetId, tab, session,
      () => cdp.withFrames(targetId, () => mouseClick(cdp, targetId, point.x, point.y)),
      { backendNodeId, onOpen: (opened) => frames.add(opened) });
    const { url, filePath, suggested } = await finished;
    const size = statSync(filePath).size;
    if (size > DOWNLOAD_MAX_BYTES) {
      throw new HintedError(
        "download_too_large",
        `download_too_large: ${size} bytes exceed the ${DOWNLOAD_MAX_BYTES}-byte transfer limit; the file stays at ${filePath} on the browser's machine`,
        "文件已经下载到浏览器所在的机器上，但太大，不能经 ma-browser 传回来。请用别的方式取这个文件。",
        "",
      );
    }
    const bytes = readFileSync(filePath);
    return {
      // The site's name: the browser may have renamed its copy ("x (1).bin").
      name: suggested || path.basename(filePath),
      size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      url,
      browserPath: filePath,
      data: bytes.toString("base64"),
    };
  } finally {
    clearTimeout(startTimer);
    off();
    offCancel();
  }
}

// ---------------------------------------------------------------------------
// Input helpers
// ---------------------------------------------------------------------------

async function getInteractablePoint(
  cdp: BrowserPool,
  targetId: string,
  backendNodeId: number,
): Promise<{ x: number; y: number; coveredBy?: string }> {
  const resolved = await cdp.sessionCommand<{ object: { objectId: string } }>(
    targetId,
    "DOM.resolveNode",
    { backendNodeId },
  );
  const call = await cdp.sessionCommand<{
    result: { value?: { x?: number; y?: number; coveredBy?: string } };
    exceptionDetails?: { text?: string };
  }>(targetId, "Runtime.callFunctionOn", {
    objectId: resolved.object.objectId,
    functionDeclaration: `function() {
      if (!(this instanceof Element)) {
        throw new Error('Ref does not resolve to an element');
      }
      this.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'center' });
      const rect = this.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) {
        throw new Error('Element is not visible');
      }
      const localX = rect.left + rect.width / 2;
      const localY = rect.top + rect.height / 2;
      const doc = this.ownerDocument || document;
      const hit = doc.elementFromPoint(localX, localY);
      const name = (el) => el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') +
        (typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\\s+/).join('.') : '');
      if (!hit || (hit !== this && !this.contains(hit))) {
        return { x: localX, y: localY, coveredBy: hit ? name(hit) : 'nothing (outside the viewport)' };
      }
      let x = localX;
      let y = localY;
      let win = doc.defaultView;
      while (win && win !== win.top) {
        let frameEl = null;
        try { frameEl = win.frameElement; } catch { break; }
        if (!frameEl) break;
        const fr = frameEl.getBoundingClientRect();
        const cs = win.parent.getComputedStyle(frameEl);
        const padLeft = (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.paddingLeft) || 0);
        const padTop = (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0);
        x += fr.left + padLeft;
        y += fr.top + padTop;
        const parentHit = win.parent.document.elementFromPoint(x, y);
        if (parentHit && parentHit !== frameEl && !frameEl.contains(parentHit)) {
          return { x, y, coveredBy: name(parentHit) };
        }
        win = win.parent;
      }
      return { x, y };
    }`,
    returnByValue: true,
  });

  if (call.exceptionDetails) {
    throw new Error(call.exceptionDetails.text || "Failed to resolve element point");
  }

  const point = call.result.value;
  if (
    !point ||
    typeof point.x !== "number" ||
    typeof point.y !== "number" ||
    !Number.isFinite(point.x) ||
    !Number.isFinite(point.y)
  ) {
    throw new Error("Failed to resolve element point");
  }
  return { x: point.x, y: point.y, coveredBy: point.coveredBy };
}

/** Tabs a page opened by itself, for the response; nothing when there are none. */
function reportOpened(openedTabs: OpenedTab[]): { openedTabs?: OpenedTab[] } {
  return openedTabs.length ? { openedTabs } : {};
}

function notOwnTabViewportResponse(id: string, tab: TabState): Response {
  return errorResponse(
    id,
    "permission",
    `Tab ${tab.shortId} was not opened or claimed by this session; its viewport was not changed`,
    "这个标签不是当前会话打开或认领的，可能是用户自己的页面，不能改它的尺寸。请新开一个自己的标签，带上手机尺寸：`ma-browser open <网址> --viewport 390x844 --mobile`。",
    "",
  );
}

/** Longest wait for a scroll to come to rest. */
const SCROLL_SETTLE_MAX_MS = 5_000;
/** The page is at rest after this long, and this many frames, without a scroll event... */
const SCROLL_REST = { ms: 100, frames: 2 };
/** ...or, when it has not scrolled at all (nothing left to scroll), after these. */
const SCROLL_NONE = { ms: 250, frames: 3 };

/**
 * The wheel event returns before the page has scrolled (smooth scrolling takes
 * some frames more), so a scrollY read right after it would be one step late.
 * Watches scroll events from before the wheel until they stop. Frames count as
 * well as time: a window on a locked or dark screen draws only one a second.
 * The watcher is only reachable through its CDP handle, not from the page.
 */
async function watchScrolling(cdp: BrowserPool, targetId: string): Promise<{ settled: () => Promise<void> } | undefined> {
  type Call<T> = { result?: { objectId?: string; value?: T } };
  type Rest = { scrolled: boolean; ms: number; frames: number };
  const installed = await cdp.sessionCommand<Call<never>>(targetId, "Runtime.evaluate", {
    expression: `(() => {
      let scrolled = false, frames = 0, since = performance.now(), active = true;
      const on = () => { scrolled = true; frames = 0; since = performance.now(); };
      const frame = () => { frames++; if (active) requestAnimationFrame(frame); };
      const opts = { capture: true, passive: true };
      window.addEventListener("scroll", on, opts);
      requestAnimationFrame(frame);
      return {
        rest: () => ({ scrolled, frames, ms: performance.now() - since }),
        stop: () => { active = false; window.removeEventListener("scroll", on, opts); },
      };
    })()`,
  }, SCROLL_SETTLE_MAX_MS).catch(rethrowCancel(undefined));
  const objectId = installed?.result?.objectId;
  if (!objectId) return undefined;
  const call = <T>(fn: "rest" | "stop") => cdp.sessionCommand<Call<T>>(targetId, "Runtime.callFunctionOn", {
    objectId, functionDeclaration: `function() { return this.${fn}(); }`, returnByValue: true,
  }, SCROLL_SETTLE_MAX_MS);
  return {
    settled: async () => {
      const deadline = Date.now() + SCROLL_SETTLE_MAX_MS;
      try {
        while (Date.now() < deadline) {
          const rest = (await call<Rest>("rest")).result?.value;
          const enough = rest?.scrolled ? SCROLL_REST : SCROLL_NONE;
          if (!rest || (rest.ms >= enough.ms && rest.frames >= enough.frames)) break;
          await sleep(25);
        }
        await call("stop");
        await cdp.sessionCommand(targetId, "Runtime.releaseObject", { objectId }, SCROLL_SETTLE_MAX_MS);
      } catch (error) {
        // The scroll itself is done; a page that is busy or navigating away has nothing to add.
        rethrowCancel(undefined)(error);
      }
    },
  };
}

async function mouseClick(cdp: BrowserPool, targetId: string, x: number, y: number): Promise<void> {
  await cdp.sessionCommand(targetId, "Input.dispatchMouseEvent", {
    type: "mouseMoved", x, y, button: "none",
  });
  await cdp.sessionCommand(targetId, "Input.dispatchMouseEvent", {
    type: "mousePressed", x, y, button: "left", clickCount: 1,
  });
  await cdp.sessionCommand(targetId, "Input.dispatchMouseEvent", {
    type: "mouseReleased", x, y, button: "left", clickCount: 1,
  });
}

async function insertTextIntoNode(
  cdp: BrowserPool,
  targetId: string,
  backendNodeId: number,
  text: string,
  clearFirst: boolean,
): Promise<void> {
  const resolved = await cdp.sessionCommand<{ object: { objectId: string } }>(
    targetId,
    "DOM.resolveNode",
    { backendNodeId },
  );

  await cdp.sessionCommand(targetId, "Runtime.callFunctionOn", {
    objectId: resolved.object.objectId,
    functionDeclaration: `function(clearFirst) {
      if (typeof this.scrollIntoView === 'function') {
        this.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'center' });
      }
      if (typeof this.focus === 'function') this.focus();
      if (this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement) {
        if (clearFirst) {
          this.value = '';
          this.dispatchEvent(new Event('input', { bubbles: true }));
        }
        if (typeof this.setSelectionRange === 'function') {
          const end = this.value.length;
          this.setSelectionRange(end, end);
        }
        return true;
      }
      if (this instanceof HTMLElement && this.isContentEditable) {
        if (clearFirst) {
          this.textContent = '';
          this.dispatchEvent(new Event('input', { bubbles: true }));
        }
        const selection = window.getSelection();
        if (selection) {
          const range = document.createRange();
          range.selectNodeContents(this);
          range.collapse(false);
          selection.removeAllRanges();
          selection.addRange(range);
        }
        return true;
      }
      return false;
    }`,
    arguments: [{ value: clearFirst }],
    returnByValue: true,
  });

  if (text) {
    await cdp.sessionCommand(targetId, "DOM.focus", { backendNodeId });
    await cdp.sessionCommand(targetId, "Input.insertText", { text });
  }
}

async function getAttributeValue(
  cdp: BrowserPool,
  targetId: string,
  backendNodeId: number,
  attribute: string,
): Promise<string> {
  if (attribute === "text") {
    const resolved = await cdp.sessionCommand<{ object: { objectId: string } }>(
      targetId,
      "DOM.resolveNode",
      { backendNodeId },
    );
    const call = await cdp.sessionCommand<{ result: { value: string } }>(
      targetId,
      "Runtime.callFunctionOn",
      {
        objectId: resolved.object.objectId,
        functionDeclaration: `function() { return (this instanceof HTMLElement ? this.innerText : this.textContent || '').trim(); }`,
        returnByValue: true,
      },
    );
    return String(call.result.value ?? "");
  }
  const result = await cdp.sessionCommand<{ object: { objectId: string } }>(
    targetId,
    "DOM.resolveNode",
    { backendNodeId },
  );
  const call = await cdp.sessionCommand<{ result: { value: string } }>(
    targetId,
    "Runtime.callFunctionOn",
    {
      objectId: result.object.objectId,
      functionDeclaration: `function() { if (${JSON.stringify(attribute)} === 'url') return this.href || this.src || location.href; if (${JSON.stringify(attribute)} === 'title') return document.title; if (${JSON.stringify(attribute)} === 'html') return this.outerHTML || ''; if (${JSON.stringify(attribute)} === 'value' && 'value' in this) return String(this.value ?? ''); return this.getAttribute(${JSON.stringify(attribute)}) || ''; }`,
      returnByValue: true,
    },
  );
  return String(call.result.value ?? "");
}

// ---------------------------------------------------------------------------
// Main dispatch
// ---------------------------------------------------------------------------

/**
 * Dispatch a command request. This is the core function that handles all
 * browser automation commands via CDP.
 */
// ---------------------------------------------------------------------------
// Scope enforcement
// ---------------------------------------------------------------------------

/** Commands allowed in read-only scope (observe-only, no browser side effects). */
const READ_ONLY_ALLOWED = new Set([
  "snapshot", "get", "screenshot",
  "network", "console", "errors",
  "tab_list",
  "history",
  "wait",
  // Lease management is exempt: a session must always be able to release or
  // reclaim the tab it holds, regardless of scope.
  "tab_release", "tab_claim",
  // Site adapter discovery is pure catalog reads (no browser side effects).
  // site_run is intentionally excluded — it runs arbitrary adapter JS.
  "site_list", "site_search", "site_info",
]);

/** Returns true if the request involves running JavaScript via Runtime.evaluate. */
function isEvalLike(request: Request): boolean {
  return (
    request.action === "eval" ||
    // site_run executes adapter JS via eval, so it requires eval permission.
    request.action === "site_run" ||
    (request.action === "trace" && request.traceCommand === "start")
  );
}

// ---------------------------------------------------------------------------
// Site adapter execution
// ---------------------------------------------------------------------------

/**
 * Poll a freshly-opened tab until the document is ready (best-effort).
 * Adapters typically fetch the site's own API, which needs the document to
 * exist for the origin's cookies — so "interactive" is sufficient.
 */
async function waitForTabReady(
  cdp: BrowserPool,
  targetId: string,
  timeoutMs = 10_000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const rs = await cdp.evaluate<string>(targetId, "document.readyState", false);
      if (rs === "complete" || rs === "interactive") return;
    } catch {
      // target may not be attached yet — retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}

/**
 * Execute a site adapter: resolve the adapter + its target tab, run the adapter
 * JS via eval, and normalise the result. The adapter runs in the page context
 * of a tab on the adapter's domain so its fetch() calls carry real cookies.
 *
 * A failed run of a generated news package triggers one automatic heal; when
 * the package was regenerated (site moved or changed) the run is retried once.
 */
async function handleSiteRun(
  cdp: BrowserPool,
  request: Request,
  session?: AgentSession,
  autoHeal = true,
): Promise<Response> {
  const outcome: SiteRunOutcome = {};
  const response = await runSiteAdapter(cdp, request, session, outcome);
  // Only failures of the adapter itself (not bad args or busy tabs) can mean the site changed.
  if (response.success || !autoHeal || !outcome.failedAdapter) return response;
  const probe = browserProbe(cdp, session, request.browser);
  const healed = await autoHealer
    .heal(outcome.failedAdapter, browserFetcher(probe.evaluate))
    .finally(() => probe.dispose());
  if (!healed) return response;
  if (healed.status === "healed") {
    invalidateCatalog();
    console.error(`[ma-browser] auto-healed ${request.name}: ${healed.from} → ${healed.to}`);
    return handleSiteRun(cdp, request, session, false);
  }
  const detail = healed.status === "broken" ? `broken — ${healed.reason}` : "package still passes its checks";
  return { ...response, error: `${response.error} [auto-heal: ${detail}]` };
}

interface SiteRunOutcome {
  failedAdapter?: SiteAdapter;
}

/** May this session use the tab (not exclusively held by another agent)? */
function usableBy(cdp: BrowserPool, targetId: string, session?: AgentSession): boolean {
  const ts = cdp.tabManager.getTab(targetId);
  return !ts || ts.leaseMode !== "exclusive" || ts.leaseOwner === session?.id;
}

/**
 * Probe tabs for auto-heal: the heal's requests run in a tab of each URL's own
 * origin so the browser's login state applies, like the adapters themselves.
 * Tabs it opens are closed afterwards; existing tabs are never closed.
 */
function browserProbe(cdp: BrowserPool, session?: AgentSession, browser?: string) {
  return createTabProbe({
    list: async () => (await cdp.getTargets(browser))
      .filter((t) => t.type === "page" && usableBy(cdp, t.id, session))
      .map((t) => ({ id: t.id, url: t.url })),
    open: (url) => cdp.createTarget(url, browser, session),
    evaluate: (id, script) => cdp.runOnTab(id, async () => {
      await cdp.attachAndEnable(id);
      return cdp.evaluate<unknown>(id, script, true);
    }),
    close: (id) => cdp.closeTarget(id),
  });
}

async function runSiteAdapter(
  cdp: BrowserPool,
  request: Request,
  session: AgentSession | undefined,
  outcome: SiteRunOutcome,
): Promise<Response> {
  if (!request.name) return fail(request.id, "Missing 'name' parameter for site_run");

  const found = lookupAdapter(request.name);
  if ("notFound" in found) {
    const { error, hint, action } = found.notFound;
    return errorResponse(request.id, "adapter_not_found", error, hint, action);
  }
  const adapter = found.adapter;

  const prep = buildAdapterScript(adapter, request.args ?? [], request.namedArgs ?? {});
  if ("error" in prep) return fail(request.id, prep.error);

  // Resolve target tab: explicit tabId > domain match > new domain tab > active.
  let targetId: string;
  if (request.tabId !== undefined) {
    targetId = (await cdp.ensurePageTarget(String(request.tabId), session)).id;
  } else if (adapter.domain) {
    const pages = (await cdp.getTargets(request.browser)).filter((t) => t.type === "page");
    // Generated packages record their real base (may be http or carry a port):
    // only a tab of exactly that origin can serve their same-origin fetches.
    const base = autoHealer.generatedBase(adapter);
    // Skip tabs exclusively held by another session — can't run adapter there.
    const match = pages.find((t) =>
      (base ? matchTabBase(t.url, base) : matchTabOrigin(t.url, adapter.domain!)) && usableBy(cdp, t.id, session));
    if (match) {
      targetId = match.id;
      await cdp.attachAndEnable(targetId);
    } else {
      const url = base ?? `https://${adapter.domain}`;
      targetId = await cdp.createTarget(url, request.browser, session);
      await waitForTabReady(cdp, targetId);
    }
  } else {
    targetId = (await cdp.ensurePageTarget(undefined, session, request.browser)).id;
  }

  return cdp.runOnTab(targetId, async () => {
    const tab = cdp.tabManager.getTab(targetId);
    // Exclusive-lease enforcement (mirrors the main dispatch path).
    if (
      tab &&
      tab.leaseMode === "exclusive" &&
      tab.leaseOwner &&
      tab.leaseOwner !== session?.id
    ) {
      return fail(request.id, `Tab ${tab.shortId} is exclusively held by another session`);
    }
    tab?.recordAction();

    let raw: unknown;
    try {
      raw = await cdp.evaluate<unknown>(targetId, prep.script, true);
    } catch (e) {
      outcome.failedAdapter = adapter;
      return fail(request.id, `Adapter execution failed: ${buildRequestError(e).message}`);
    }

    let parsed: unknown = raw;
    if (typeof raw === "string") {
      try { parsed = JSON.parse(raw); } catch { parsed = raw; }
    }

    // Adapters signal failure by returning an { error } object.
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && "error" in parsed) {
      const eo = parsed as { error?: unknown; hint?: unknown };
      const error = String(eo.error ?? "adapter error");
      outcome.failedAdapter = adapter;
      // Only an authentication failure gets the login advice; the adapter's own hint wins otherwise.
      if (adapter.domain && isAuthFailure(error)) {
        return errorResponse(request.id, "login_required", error,
          `在 ma-browser 用的浏览器里打开 https://${adapter.domain}，确认已经登录，再重试。`, `ma-browser open ${shellArg(`https://${adapter.domain}`)}`);
      }
      const hint = typeof eo.hint === "string" && eo.hint ? eo.hint : "adapter 在页面里报了错，原因见 error。";
      return errorResponse(request.id, "adapter_error", error, hint);
    }

    return ok(request.id, parsed as unknown as ExtResponseData);
  });
}

/** An adapter error that means the site wants a login (401/403 and their wording). */
export function isAuthFailure(error: string): boolean {
  return /\b40[13]\b|unauthori[sz]ed|forbidden|not.?logged|login.?required|sign.?in required/i.test(error);
}

const compiles = (code: string): boolean => {
  try {
    new Script(code); // compile only, never run
    return true;
  } catch {
    return false;
  }
};

/**
 * Let eval take statements as well as expressions. An expression is sent as is;
 * `await x` runs in an async arrow; statements (const, if, return, several lines)
 * run as the body of an async IIFE, so `return` works and declarations stay local
 * instead of clashing on the next eval. Code that compiles no way is sent as is,
 * so the page reports the real syntax error.
 */
export function wrapEvalScript(script: string): string {
  const expr = script.trim().replace(/;+$/, "");
  if (compiles(`(${expr}\n)`)) return script;
  if (compiles(`(async () => (${expr}\n))`)) return `(async () => (${expr}\n))()`;
  if (compiles(`(async () => {\n${script}\n})`)) return `(async () => {\n${script}\n})()`;
  return script;
}

export async function dispatchRequest(
  cdp: BrowserPool,
  request: Request,
  session?: AgentSession,
  ctx?: DispatchContext,
): Promise<Response> {
  try {
    return await dispatchUnchecked(cdp, request, session, ctx);
  } catch (error) {
    if (isHinted(error)) return fail(request.id, error);
    throw error;
  }
}

/** Everything a tab is opened with that can be checked before a tab exists. */
function newTabSettings(request: Request): { viewport?: ViewportSettings; group?: string } {
  const group = request.group?.trim().slice(0, MAX_GROUP_NAME);
  if (request.group !== undefined && !group && !request.groupIsDefault) {
    throw new HintedError("bad_request", "The tab group name is empty", "标签组名不能为空，例如 `ma-browser open <网址> --group my-app`。", "");
  }
  return { viewport: hasViewportSpec(request.viewport) ? resolveViewport(request.viewport) : undefined, group: group || undefined };
}

/** Read a snapshot file named on the command line; a bad one is the caller's mistake. */
function snapshotFile(file: string | undefined, usage: string): TabSnapshot {
  if (!file) throw new HintedError("bad_request", "Missing argument: snapshot file", `要给快照文件路径，快照存在 ~/.bb-browser/backups/<日期>/ 下。用法：${usage}`, "ma-browser tab snapshot");
  try {
    return loadTabSnapshot(file);
  } catch (err) {
    throw new HintedError("bad_request", `Cannot read snapshot ${file}: ${err instanceof Error ? err.message : String(err)}`, "这不是一个能读的标签快照文件。快照存在 ~/.bb-browser/backups/<日期>/ 下。", "ma-browser tab snapshot");
  }
}

/** tab_snapshot: save what the browser shows, put it back as a snapshot shows, or compare two snapshots. */
async function tabSnapshot(cdp: BrowserPool, request: Request): Promise<Response> {
  const command = request.snapshotCommand ?? "save";
  if (command === "compare") {
    const usage = "ma-browser tab compare <重启前的快照> <重启后的快照>";
    const before = snapshotFile(request.files?.[0], usage);
    const after = snapshotFile(request.files?.[1], usage);
    return ok(request.id, { snapshotReport: compareTabSnapshots(before, after) });
  }
  if (command === "restore") {
    const snapshot = snapshotFile(request.path, "ma-browser tab restore <快照文件>");
    const { result, after, report } = await cdp.restoreTabSnapshot(snapshot, request.browser);
    const { targets: _targets, ...restored } = result;
    return ok(request.id, { snapshotFile: request.path, snapshotAfterFile: after, restored, snapshotReport: report });
  }
  const { snapshot, file } = await cdp.saveTabSnapshot("manual", request.browser);
  return ok(request.id, {
    snapshotFile: file,
    snapshotCounts: { windows: snapshot.windows.length, tabs: snapshot.windows.reduce((n, w) => n + w.tabs.length, 0), groups: snapshot.groups.length },
  });
}

/** Group a tab and bring it to the front, as `open` was asked to. A failed grouping is reported, not fatal. */
async function placeTab(cdp: BrowserPool, targetId: string, request: Request, group: string | undefined): Promise<ExtResponseData> {
  if (request.front) await cdp.activateTarget(targetId);
  if (!group) return {};
  const problem = await cdp.groupTab(targetId, group);
  if (!problem) return { group };
  // Nobody asked for the default group, so there is nothing to warn about.
  return request.groupIsDefault ? {} : { groupWarning: problem };
}

/** What `viewport` and `open --viewport` report: the settings, and what the page really sees. */
function viewportInfo(settings: ViewportSettings | undefined, page?: PageViewport): NonNullable<ResponseData["viewport"]> {
  if (!settings) return { emulated: false, ...(page ? { page } : {}) };
  const { userAgentMetadata: _hints, ...shown } = settings;
  return { emulated: true, ...shown, ...(page ? { page } : {}) };
}

async function dispatchUnchecked(
  cdp: BrowserPool,
  request: Request,
  session?: AgentSession,
  ctx?: DispatchContext,
): Promise<Response> {
  const bindingStore = ctx?.bindingStore;
  const scratchpadManager = ctx?.scratchpadManager;
  // Snapshots write refs as @12; accept them as written.
  if (typeof request.ref === "string" && request.ref.startsWith("@")) request.ref = request.ref.slice(1);
  // Scope enforcement — fast-fail before any CDP work.
  if (session?.scope === "read-only") {
    const readsViewport = request.action === "viewport" && (request.viewportCommand === "status" || request.viewportCommand === "devices");
    if (!READ_ONLY_ALLOWED.has(request.action) && !readsViewport) {
      return fail(request.id, `Action '${request.action}' is not allowed in read-only scope`);
    }
  } else if (session?.scope === "no-eval") {
    if (isEvalLike(request)) {
      return errorResponse(
        request.id,
        "permission",
        `Action '${request.action}' requires eval permission (session scope: no-eval)`,
        "该会话不能执行页面 JavaScript（eval、site run、trace start），MCP 会话默认如此。" +
          "需要时请用户在 MCP server 的环境变量里设置 BB_SESSION_SCOPE=full，然后重启 MCP server。",
        "",
      );
    }
  }

  // Resolve target from request.tabId (supports short IDs)
  const tabRef = request.tabId;

  // tab_new and tab_list must work even when there are no existing tabs (or
  // when all open tabs are non-page targets), so handle them before
  // ensurePageTarget() which would throw "No page target found".
  if (request.action === "tab_list") {
    const targets = (await cdp.getTargets(request.browser)).filter((t) => t.type === "page");
    const tabs = targets.map((t, index) => {
      const tState = cdp.tabManager.getTab(t.id);
      const recentActivity = tState ? scratchpadManager?.getRecent(tState.bbTabId) : undefined;
      return {
        index,
        url: t.url,
        title: t.title,
        active: t.id === session?.currentTargetId,
        tabId: t.id,
        tab: tState?.shortId ?? t.id.slice(-4).toLowerCase(),
        browser: t.browserId,
        owner: tState?.leaseOwner,
        lease: tState?.leaseMode === "exclusive" ? "exclusive" : undefined,
        ...(tState?.crashed ? { crashed: true } : {}),
        ...(tState?.unresponsive ? { unresponsive: true, ...(tState.unresponsiveReason ? { unresponsiveReason: tState.unresponsiveReason } : {}) } : {}),
        ...(recentActivity ? { recentActivity } : {}),
      };
    });
    return ok(request.id, {
      tabs,
      activeIndex: tabs.findIndex((t) => t.active),
    });
  }

  if (request.action === "tab_snapshot") return tabSnapshot(cdp, request);

  if (request.action === "tab_new") {
    const url = request.url ?? "about:blank";
    const { viewport, group } = newTabSettings(request);
    const targetId = await cdp.createTarget(url, request.browser, session, { viewport });
    if (session) session.currentTargetId = targetId;
    const newTab = cdp.tabManager.getTab(targetId);
    const placed = await placeTab(cdp, targetId, request, group);
    return ok(request.id, {
      tabId: targetId,
      url,
      tab: newTab?.shortId ?? targetId.slice(-4).toLowerCase(),
      browser: newTab?.browserId,
      seq: newTab?.recordAction(),
      ...placed,
      ...(viewport ? { viewport: viewportInfo(viewport) } : {}),
    });
  }

  if (request.action === "viewport" && request.viewportCommand === "devices") {
    return ok(request.id, {
      devices: Object.values(DEVICE_PRESETS).map(({ userAgentMetadata: _hints, ...preset }) => preset),
    });
  }

  // open without --tab always makes a new background tab, so it needs no
  // current tab (a new session's first command is usually open).
  if (request.action === "open" && tabRef === undefined) {
    if (!request.url) return fail(request.id, "Missing url parameter");
    const { viewport, group } = newTabSettings(request);
    const created = await cdp.createTarget(request.url, request.browser, session, { viewport });
    // Grouping does not have to wait for the page, nor the page for the group.
    const placing = placeTab(cdp, created, request, group);
    placing.catch(() => {});
    const newTarget = await cdp.ensurePageTarget(created, session);
    const newTab = cdp.tabManager.getTab(newTarget.id);
    // createTarget starts at about:blank; waitForLoad only accepts the target page.
    const page = await waitForLoad(cdp, newTarget.id, request.url);
    return ok(request.id, {
      ...openResult(page, request.url),
      tabId: newTarget.id,
      tab: newTab?.shortId ?? newTarget.id.slice(-4).toLowerCase(),
      browser: newTarget.browserId,
      seq: newTab?.recordAction(),
      ...(await placing),
      ...(viewport ? { viewport: viewportInfo(viewport) } : {}),
    });
  }

  // Site adapters. Discovery (list/search/info) needs no page target; site_run
  // resolves/creates its own domain-matched tab, so all are handled before
  // ensurePageTarget() (which would throw when no page exists yet).
  if (request.action === "site_list") {
    return ok(request.id, listAdapters() as unknown as ExtResponseData);
  }
  if (request.action === "site_search") {
    return ok(
      request.id,
      searchAdapters(request.query, request.domain) as unknown as ExtResponseData,
    );
  }
  if (request.action === "site_info") {
    if (!request.name) return fail(request.id, "Missing 'name' parameter for site_info");
    const found = lookupAdapter(request.name);
    if ("notFound" in found) {
      const { error, hint, action } = found.notFound;
      return errorResponse(request.id, "adapter_not_found", error, hint, action);
    }
    return ok(request.id, found.adapter as unknown as ExtResponseData);
  }
  if (request.action === "site_run") {
    return handleSiteRun(cdp, request, session);
  }
  if (request.action === "site_update") {
    const result = updateAdapters();
    if ("error" in result) return errorResponse(request.id, "site_update_failed", result.error, "没能更新社区 adapter 库，可以运行下面的命令手动安装。", result.action);
    return ok(request.id, result as unknown as ExtResponseData);
  }

  // Never guess which tab to switch to: the first tab is usually the user's own.
  if (request.action === "tab_select" && tabRef === undefined && request.index === undefined) {
    return errorResponse(
      request.id,
      "tab_required",
      "tab_select got no tab or index; nothing was selected",
      "没有指定要切换到哪个标签，ma-browser 不会默认选第 1 个。先用 tab list 查看标签，再把短 ID 作为 `tab` 参数传入（CLI 写作 tab select <短ID>）",
      "ma-browser tab list",
    );
  }

  // An explicit index for tab select/close is the caller's own choice, so it
  // needs no current tab; it does not move the session's current tab either.
  const byIndex = tabRef === undefined && request.index !== undefined &&
    (request.action === "tab_select" || request.action === "tab_close");
  let target: PoolTarget;
  try {
    target = byIndex
      ? await cdp.ensurePageTarget(request.index, undefined, request.browser)
      : await cdp.ensurePageTarget(
        tabRef !== undefined ? String(tabRef) : undefined,
        session,
        tabRef === undefined ? request.browser : undefined,
      );
  } catch (err) {
    if (err instanceof TabAttachTimeoutError) {
      const hungTab = cdp.tabManager.getTab(err.targetId);
      if (hungTab && !CRASH_SAFE_ACTIONS.has(request.action)) {
        return unresponsiveResponse(request.id, hungTab, session);
      }
      if (hungTab) {
        const targets = await cdp.getTargets(request.browser).catch(() => []);
        const found = targets.find((t) => t.id === err.targetId);
        if (found) target = found;
        else throw err;
      } else {
        throw err;
      }
    } else {
      throw err;
    }
  }

  const response = await cdp.runOnTab(target.id, async () => {
  const tab = cdp.tabManager.getTab(target.id);
  if (!tab) throw new Error("Internal error: tab state not found");
  // A dialog the user left open on their own tab blocks the page; do not answer it for them.
  if (tab.pendingDialog && request.action !== "tab_close" && request.action !== "close") {
    return errorResponse(
      request.id,
      "dialog_open",
      `dialog_open: tab ${tab.shortId} has an open ${tab.pendingDialog.type} (${JSON.stringify(tab.pendingDialog.message.slice(0, 80))}) that belongs to the user; nothing was done`,
      "这个标签上有用户的对话框还没处理，ma-browser 不会替用户关掉。请让用户先处理它，或用 `ma-browser open <网址>` 换到你自己的标签上工作",
      "",
    );
  }
  tab.agentCommands++;
  try {
    return await runOnTabState(tab);
  } finally {
    tab.agentCommands--;
  }
  });

  // Record write actions against the actual tab that was operated on.
  if (scratchpadManager) {
    const tabState = cdp.tabManager.getTab(target.id);
    if (tabState) scratchpadManager.record(tabState.bbTabId, request.action, session?.agentId);
  }
  return response;

  async function runOnTabState(tab: TabState): Promise<Response> {

  // Exclusive lease enforcement: block non-owners from operating on claimed tabs.
  // tab_release is exempt so the owner can always release.
  if (
    request.action !== "tab_release" &&
    tab.leaseMode === "exclusive" &&
    tab.leaseOwner &&
    tab.leaseOwner !== session?.id
  ) {
    return fail(request.id, `Tab ${tab.shortId} is exclusively held by another session`);
  }

  // A crashed tab answers nothing; fail at once. Navigating or reloading it
  // brings it back, and closing, claiming or releasing it still works.
  // Only the session that opened or claimed the tab is told to close it.
  if (tab.crashed && !CRASH_SAFE_ACTIONS.has(request.action)) {
    const own = isOwnTab(tab, session?.id);
    return errorResponse(
      request.id,
      "tab_crashed",
      `Tab ${tab.shortId} crashed (tab_crashed)`,
      own
        ? "这个标签页的渲染进程崩溃了，页面已不可用；刷新或重新打开网址可恢复，不需要时直接关闭"
        : "这个标签页的渲染进程崩溃了，页面已不可用。这个标签不是当前会话打开的，可能是用户的页面，不要关闭它；告诉用户",
      own ? `ma-browser tab close --id ${tab.shortId}` : "",
    );
  }

  // A renderer that already let a whole command budget pass without a word:
  // re-check it (two seconds at most) before sending this command, instead
  // of letting this one wait out its budget too.
  if (tab.unresponsive && !CRASH_SAFE_ACTIONS.has(request.action)) {
    if (!(await cdp.isResponsive(target.id))) return unresponsiveResponse(request.id, tab, session);
    tab.unresponsive = false;
    tab.unresponsiveReason = undefined;
  }

  const shortId = tab.shortId;
  // Refs belong to the session that took the snapshot.
  const refKey = session?.id ?? "";
  const refInfo = (ref: string) => tab.refs.get(refKey)?.refs[ref];
  /** A phone viewport may only be put on, or taken off, a tab this session works with. */
  const mayEmulate = (t: TabState) => isOwnTab(t, session?.id) || cdp.viewportOf(target.id)?.owner === session?.id;

  switch (request.action) {
    // -----------------------------------------------------------------------
    // Navigation
    // -----------------------------------------------------------------------
    case "open": {
      if (!request.url) return fail(request.id, "Missing url parameter");
      const { viewport, group } = newTabSettings(request);
      if (viewport && !mayEmulate(tab)) return notOwnTabViewportResponse(request.id, tab);
      const seq = tab.recordAction();
      const marker = `__maOpen${Date.now()}`;
      // A crashed or hung renderer never answers the marker: ask it for
      // OPEN_PROBE_MS at most, so open cannot wait out its budget before navigating.
      const hung = await stopIfHung(cdp, target.id, tab, `window[${JSON.stringify(marker)}] = true; undefined`);
      if (viewport) await cdp.setViewport(target.id, viewport, session?.id ?? "");
      // The tab stays in the group it is in unless the caller names one.
      const placing = placeTab(cdp, target.id, request, request.groupIsDefault ? undefined : group);
      placing.catch(() => {});
      const nav = await cdp.pageCommand<{ loaderId?: string; errorText?: string }>(target.id, "Page.navigate", { url: request.url });
      if (nav.errorText) {
        // chrome://crash in a sandboxed renderer reports ERR_ABORTED and leaves
        // the renderer hung, with no crash event. Probe it now so the next
        // command fails in seconds instead of waiting out its budget.
        if (!(await cdp.isResponsive(target.id))) tab.unresponsive = true;
        return errorResponse(request.id, "navigation_failed", `Navigation to ${request.url} failed: ${nav.errorText}`, "页面没能打开，请检查网址和网络后重试。");
      }
      // A same-document navigation (only the #hash changes) keeps the old window.
      const page = await waitForLoad(cdp, target.id, request.url, nav.loaderId && !hung ? marker : undefined, hung);
      // Nothing answered from the tab at all: mark it, so the next command
      // re-probes for 2 s instead of waiting out its budget.
      if (hung && !page.loaded && !page.answered) {
        tab.unresponsive = true;
        return openStuckResponse(request.id, tab, "新页面");
      }
      return ok(request.id, {
        ...openResult(page, request.url),
        tabId: target.id,
        tab: shortId,
        seq,
        ...(await placing),
        ...(viewport ? { viewport: viewportInfo(viewport) } : {}),
      });
    }

    case "back": {
      const seq = tab.recordAction();
      await cdp.evaluate(target.id, "history.back(); undefined");
      return ok(request.id, { tab: shortId, seq });
    }

    case "forward": {
      const seq = tab.recordAction();
      await cdp.evaluate(target.id, "history.forward(); undefined");
      return ok(request.id, { tab: shortId, seq });
    }

    case "refresh": {
      const seq = tab.recordAction();
      // A hung page's renderer runs the reload itself: stop its stuck script
      // first, then make sure the reloaded page answers before reporting success.
      const hung = await stopIfHung(cdp, target.id, tab, "0");
      await cdp.sessionCommand(target.id, "Page.reload", { ignoreCache: false });
      if (hung) {
        const page = await waitForLoad(cdp, target.id, "about:", undefined, true);
        if (!page.loaded && !page.answered) {
          tab.unresponsive = true;
          return openStuckResponse(request.id, tab, "重新加载的页面");
        }
      }
      return ok(request.id, { tab: shortId, seq });
    }

    case "close": {
      if (request.tabId === undefined && !isOwnTab(tab, session?.id)) return notOwnTabCloseResponse(request.id, tab);
      const seq = tab.recordAction();
      await cdp.closeTarget(target.id);
      return ok(request.id, { tab: shortId, seq });
    }

    // -----------------------------------------------------------------------
    // Snapshot / observation
    // -----------------------------------------------------------------------
    case "snapshot": {
      const snapshotData = await buildSnapshot(cdp, target.id, tab, refKey, request);
      const recentActivity = scratchpadManager?.getRecent(tab.bbTabId) ?? undefined;
      return ok(request.id, {
        untrusted: UNTRUSTED_NOTICE,
        title: target.title,
        url: target.url,
        snapshotData,
        tab: shortId,
        ...(recentActivity ? { recentActivity } : {}),
      });
    }

    case "screenshot": {
      await cdp.evaluate(target.id, CLEANUP_HIGHLIGHTS_SCRIPT, true).catch(() => {});
      // A page that is not on screen (background tab, minimised window, another
      // workspace) renders no frames, and Chrome then holds every other capture
      // for 15 s or forever: keep it drawing meanwhile. What still has no frame
      // after the deadline (the screen is off or locked) gives up instead of
      // wedging the tab.
      let result: { data: string };
      try {
        result = await cdp.withFrames(target.id, () => cdp.sessionCommand<{ data: string }>(
          target.id,
          "Page.captureScreenshot",
          { format: "png", fromSurface: true },
          SCREENSHOT_CAPTURE_TIMEOUT_MS,
        ));
      } catch (err) {
        if (!(err instanceof CdpCallTimeoutError)) throw err;
        return errorResponse(
          request.id,
          "screenshot_timeout",
          `screenshot_timeout: the browser produced no frame for tab ${shortId} within ${SCREENSHOT_CAPTURE_TIMEOUT_MS / 1000}s`,
          "浏览器没有在限时内画出这个标签。后台标签本来就能直接截图，把标签切到前台没有用；常见原因是屏幕熄灭或锁屏、窗口被同工作区的全屏窗口盖住，或页面正忙。过几秒重试；一直不行就告诉用户点亮屏幕或把窗口移到别的工作区。要读页面内容可以用 `snapshot`。",
          `ma-browser screenshot --tab ${shortId}`,
        );
      }
      const dataDir = path.join(process.env.BB_BROWSER_HOME || path.join(os.homedir(), ".bb-browser"), "screenshots");
      mkdirSync(dataDir, { recursive: true });
      const filename = `${Date.now()}.png`;
      writeFileSync(path.join(dataDir, filename), Buffer.from(result.data, "base64"));
      const data: Record<string, unknown> = {
        path: path.join(dataDir, filename),
        tab: shortId,
      };
      if (request.includeBase64) {
        data.dataUrl = `data:image/png;base64,${result.data}`;
      }
      return ok(request.id, data);
    }

    // -----------------------------------------------------------------------
    // Element interaction
    // -----------------------------------------------------------------------
    case "click":
    case "hover": {
      if (!request.ref && !request.selector) return fail(request.id, "Missing ref or selector parameter");
      const seq = tab.recordAction();
      const backendNodeId = await resolveTargetNode(cdp, target.id, tab, refKey, request);
      const point = await getInteractablePoint(cdp, target.id, backendNodeId);
      let openedTabs: OpenedTab[] = [];
      if (request.action === "hover") {
        await cdp.withFrames(target.id, () => cdp.sessionCommand(target.id, "Input.dispatchMouseEvent", {
          type: "mouseMoved", x: point.x, y: point.y, button: "none",
        }));
      } else if (point.coveredBy) {
        // A real click would land on the overlay (a modal, a cookie banner, a
        // CAPTCHA). Clicking the element through it with JS would bypass what
        // the page put in the way, so refuse and let the caller deal with it.
        const asked = request.ref ? `ref ${request.ref}` : `selector ${JSON.stringify(request.selector)}`;
        throw new HintedError(
          "target_covered",
          `target_covered: ${asked} is covered by <${point.coveredBy}>; nothing was clicked`,
          "目标被遮罩、弹窗或验证码挡住了，ma-browser 不会穿透点击。请先关掉遮挡物（或请用户处理验证码），然后重新 snapshot 再点击",
          `ma-browser snapshot -i --tab ${shortId}`,
        );
      } else if (request.allowOpener) {
        await cdp.newTabGuard.stop(target.id);
        await cdp.withFrames(target.id, () => mouseClick(cdp, target.id, point.x, point.y));
      } else {
        openedTabs = await cdp.newTabGuard.run(target.id, tab, session,
          () => cdp.withFrames(target.id, () => mouseClick(cdp, target.id, point.x, point.y)), { backendNodeId });
      }
      const ref = request.ref ? refInfo(request.ref) : undefined;
      return ok(request.id, { tab: shortId, seq, role: ref?.role, name: ref?.name, ...reportOpened(openedTabs) });
    }

    case "fill":
    case "type": {
      if (!request.ref && !request.selector) return fail(request.id, "Missing ref or selector parameter");
      if (request.text == null) return fail(request.id, "Missing text parameter");
      const seq = tab.recordAction();
      const backendNodeId = await resolveTargetNode(cdp, target.id, tab, refKey, request);
      await insertTextIntoNode(cdp, target.id, backendNodeId, request.text, request.action === "fill");
      const ref = request.ref ? refInfo(request.ref) : undefined;
      return ok(request.id, {
        value: request.text,
        tab: shortId,
        seq,
        role: ref?.role,
        name: ref?.name,
      });
    }

    case "check":
    case "uncheck": {
      if (!request.ref) return fail(request.id, "Missing ref parameter");
      const seq = tab.recordAction();
      const desired = request.action === "check";
      const backendNodeId = await parseRef(cdp, target.id, tab, refKey, request.ref);
      const resolved = await cdp.sessionCommand<{ object: { objectId: string } }>(
        target.id,
        "DOM.resolveNode",
        { backendNodeId },
      );
      const priorState = await cdp.sessionCommand<{ result: { value: boolean } }>(target.id, "Runtime.callFunctionOn", {
        objectId: resolved.object.objectId,
        functionDeclaration: `function() { const was = this.checked; this.checked = ${desired}; this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true })); return was; }`,
        returnByValue: true,
      });
      const wasChecked = priorState?.result?.value ?? false;
      const ref = refInfo(request.ref);
      return ok(request.id, {
        tab: shortId,
        seq,
        role: ref?.role,
        name: ref?.name,
        ...(desired ? { wasAlreadyChecked: wasChecked } : { wasAlreadyUnchecked: !wasChecked }),
      });
    }

    case "select": {
      if (!request.ref || request.value == null) return fail(request.id, "Missing ref or value parameter");
      const seq = tab.recordAction();
      const backendNodeId = await parseRef(cdp, target.id, tab, refKey, request.ref);
      const resolved = await cdp.sessionCommand<{ object: { objectId: string } }>(
        target.id,
        "DOM.resolveNode",
        { backendNodeId },
      );
      const labelResult = await cdp.sessionCommand<{ result: { value: string | null } }>(target.id, "Runtime.callFunctionOn", {
        objectId: resolved.object.objectId,
        functionDeclaration: `function() { this.value = ${JSON.stringify(request.value)}; this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true })); return this.options && this.selectedIndex >= 0 ? this.options[this.selectedIndex].text : null; }`,
        returnByValue: true,
      });
      const ref = refInfo(request.ref);
      return ok(request.id, {
        value: request.value,
        tab: shortId,
        seq,
        role: ref?.role,
        name: ref?.name,
        selectedValue: request.value,
        ...(labelResult?.result?.value != null ? { selectedLabel: labelResult.result.value } : {}),
      });
    }

    case "upload": {
      if (!request.ref && !request.selector) return fail(request.id, "Missing ref or selector parameter");
      const seq = tab.recordAction();
      let result: Awaited<ReturnType<typeof uploadFiles>>;
      // No private timeout: the per-action budget in http-server classifies a
      // hung DOM.setFileInputFiles as kind=cdp and feeds /status health.
      try {
        // Bytes from a client on another machine: write them here first.
        if (request.fileData?.length) request.files = writeUploadedBytes(request.fileData);
        result = await uploadFiles(cdp, target.id, tab, refKey, request);
      } catch (error) {
        // Return a plain error response instead of an HTTP 400 wrapper.
        return fail(request.id, error);
      }
      const ref = request.ref ? refInfo(request.ref) : undefined;
      return ok(request.id, { tab: shortId, seq, role: ref?.role, name: ref?.name, ...result });
    }

    case "download": {
      if (!request.ref && !request.selector) return fail(request.id, "Missing ref or selector parameter");
      const seq = tab.recordAction();
      const download = await downloadViaClick(cdp, target.id, tab, refKey, request, session);
      const ref = request.ref ? refInfo(request.ref) : undefined;
      return ok(request.id, { tab: shortId, seq, role: ref?.role, name: ref?.name, download });
    }

    case "get": {
      if (!request.attribute) return fail(request.id, "Missing attribute parameter");
      if (request.attribute === "url" && !request.ref) {
        return ok(request.id, {
          untrusted: UNTRUSTED_NOTICE,
          value: await cdp.evaluate<string>(target.id, "location.href", true),
          tab: shortId,
        });
      }
      if (request.attribute === "title" && !request.ref) {
        return ok(request.id, {
          untrusted: UNTRUSTED_NOTICE,
          value: await cdp.evaluate<string>(target.id, "document.title", true),
          tab: shortId,
        });
      }
      if (!request.ref) return fail(request.id, "Missing ref parameter");
      const value = await getAttributeValue(
        cdp,
        target.id,
        await parseRef(cdp, target.id, tab, refKey, request.ref),
        request.attribute,
      );
      return ok(request.id, { untrusted: UNTRUSTED_NOTICE, value, tab: shortId });
    }

    case "press": {
      // The same events a real keyboard sends, so the browser's own editing and default actions run.
      const plan = keyPressPlan(request.key ?? "", request.modifiers ?? []);
      if (!Array.isArray(plan)) return errorResponse(request.id, "bad_request", plan.error, plan.hint, plan.action);
      const seq = tab.recordAction();
      const type = () => cdp.withFrames(target.id, async () => {
        for (const event of plan) await cdp.sessionCommand(target.id, "Input.dispatchKeyEvent", { ...event });
      });
      // Enter follows the focused link, Enter and Space press the focused button.
      if (!/^(enter|return|space| )$/i.test(request.key ?? "")) {
        await type();
        return ok(request.id, { tab: shortId, seq });
      }
      if (request.allowOpener) {
        await cdp.newTabGuard.stop(target.id);
        await type();
        return ok(request.id, { tab: shortId, seq });
      }
      return ok(request.id, { tab: shortId, seq, ...reportOpened(await cdp.newTabGuard.run(target.id, tab, session, type)) });
    }

    case "scroll": {
      const seq = tab.recordAction();
      const pixels = request.pixels ?? 300;
      let deltaX = 0;
      let deltaY = 0;
      switch (request.direction) {
        case "up": deltaY = -pixels; break;
        case "down": deltaY = pixels; break;
        case "left": deltaX = -pixels; break;
        case "right": deltaX = pixels; break;
      }
      await cdp.withFrames(target.id, async () => {
        const watch = await watchScrolling(cdp, target.id);
        await cdp.sessionCommand(target.id, "Input.dispatchMouseEvent", {
          type: "mouseWheel", x: 0, y: 0, deltaX, deltaY,
        });
        await watch?.settled();
      });
      return ok(request.id, { tab: shortId, seq });
    }

    // -----------------------------------------------------------------------
    // Phone viewport
    // -----------------------------------------------------------------------
    case "viewport": {
      const command = request.viewportCommand ?? "set";
      if (command === "status") {
        return ok(request.id, { tab: shortId, viewport: viewportInfo(cdp.viewportOf(target.id)?.settings, await cdp.pageViewport(target.id)) });
      }
      if (command !== "set" && command !== "reset") {
        return errorResponse(request.id, "bad_request", `Unknown viewport command ${JSON.stringify(command)}`, "viewport 只有设置、`status`、`reset` 和 `devices` 几种用法。", "ma-browser viewport status");
      }
      // Checked first: a wrong size is worth knowing about on any tab.
      const settings = command === "set" ? resolveViewport(request.viewport ?? {}) : undefined;
      if (!mayEmulate(tab)) return notOwnTabViewportResponse(request.id, tab);
      const seq = tab.recordAction();
      if (settings) await cdp.setViewport(target.id, settings, session?.id ?? "");
      else await cdp.resetViewport(target.id);
      // The page lays itself out again before its new size can be read.
      const page = await cdp.withFrames(target.id, () => cdp.pageViewport(target.id));
      return ok(request.id, { tab: shortId, seq, viewport: viewportInfo(settings, page) });
    }

    case "wait": {
      if (!request.ref && !request.selector) {
        await sleep(request.ms ?? 1000);
        return ok(request.id, { tab: shortId });
      }
      const waitRef = request.ref?.replace(/^@/, "");
      const label = waitRef ? `@${waitRef}` : JSON.stringify(request.selector);
      // A ref waits on the exact element this session's snapshot saw (unknown_ref /
      // stale_ref as for click); while it is detached or hidden it is not shown,
      // so a removed element times out. A selector is looked up on each poll.
      let shown: () => Promise<boolean>;
      if (waitRef) {
        const fn = `function() { return ${isShownScript("this")}; }`;
        shown = async () => {
          const objectId = await refElement(cdp, target.id, tab, refKey, waitRef, false);
          try {
            const call = await cdp.sessionCommand<{ result: { value?: boolean } }>(target.id, "Runtime.callFunctionOn", { objectId, functionDeclaration: fn, returnByValue: true });
            return call.result.value === true;
          } catch (error) {
            if (error instanceof CommandCancelledError) throw error;
            return false;
          } finally {
            await cdp.sessionCommand(target.id, "Runtime.releaseObject", { objectId }).catch(() => {});
          }
        };
      } else {
        const locate = `document.querySelector(${JSON.stringify(request.selector)})`;
        shown = async () => await cdp.evaluate<boolean>(target.id, isShownScript(locate), true).catch(rethrowCancel(false)) === true;
      }
      const timeoutMs = request.ms ?? WAIT_ELEMENT_DEFAULT_MS;
      const started = Date.now();
      for (;;) {
        if (await shown()) {
          return ok(request.id, { tab: shortId, waitedMs: Date.now() - started });
        }
        if (Date.now() - started >= timeoutMs) {
          return errorResponse(
            request.id,
            "wait_timeout",
            `wait_timeout: ${label} did not appear within ${Math.round(timeoutMs / 1000)}s`,
            "等待的元素在超时前没有出现（不存在、被隐藏或大小为 0）。请重新 snapshot 看页面现状，或加长等待时间。",
            `ma-browser snapshot -i --tab ${shortId}`,
          );
        }
        await sleep(WAIT_POLL_MS);
      }
    }

    case "eval": {
      if (!request.script) return fail(request.id, "Missing script parameter");
      const seq = tab.recordAction();
      const evaluated = await cdp.sessionCommand<{
        result: { type?: string; value?: unknown; description?: string };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      }>(target.id, "Runtime.evaluate", { expression: wrapEvalScript(request.script), awaitPromise: true, returnByValue: true });
      if (evaluated.exceptionDetails) {
        const message = evaluated.exceptionDetails.exception?.description || evaluated.exceptionDetails.text || "Runtime.evaluate failed";
        return errorResponse(
          request.id,
          "eval_error",
          message.split("\n")[0],
          "脚本在页面里抛出了异常（或有语法错误）。多行代码可以直接写语句，用 return 返回结果。",
          "",
        );
      }
      const noReturnValue = evaluated.result.type === "undefined";
      return ok(request.id, {
        untrusted: UNTRUSTED_NOTICE,
        result: noReturnValue ? undefined : evaluated.result.value ?? evaluated.result.description ?? null,
        ...(noReturnValue ? { noReturnValue: true } : {}),
        tab: shortId,
        seq,
      });
    }

    // -----------------------------------------------------------------------
    // Tab management
    // -----------------------------------------------------------------------
    // tab_list and tab_new are handled before ensurePageTarget() above.

    case "tab_select": {
      const targets = (await cdp.getTargets(request.browser)).filter((t) => t.type === "page");
      let selected: PoolTarget | undefined;

      if (request.tabId !== undefined) {
        selected = cdp.findPageTarget(targets, String(request.tabId));
      } else if (request.index !== undefined) {
        selected = targets[request.index];
      }

      if (!selected) return fail(request.id, `Tab not found: ${request.tabId ?? `#${request.index ?? 0}`}`);
      if (session) session.currentTargetId = selected.id;
      await cdp.attachAndEnable(selected.id).catch((err) => {
        if (!(err instanceof TabAttachTimeoutError)) throw err;
      });
      // Bring the tab (and its window) to the front, as a user switching tabs would see it.
      await cdp.activateTarget(selected.id);
      const selTab = cdp.tabManager.getTab(selected.id);
      return ok(request.id, {
        tabId: selected.id,
        url: selected.url,
        title: selected.title,
        tab: selTab?.shortId,
      });
    }

    case "tab_close": {
      const targets = (await cdp.getTargets(request.browser)).filter((t) => t.type === "page");
      let selected: PoolTarget | undefined;

      if (request.tabId !== undefined) {
        selected = cdp.findPageTarget(targets, String(request.tabId));
      } else if (request.index !== undefined) {
        selected = targets[request.index];
      } else {
        // No tab named: close this session's current tab (resolved above), never targets[0],
        // and only when this session opened or claimed it.
        if (!isOwnTab(tab, session?.id)) return notOwnTabCloseResponse(request.id, tab);
        selected = targets.find((t) => t.id === target.id);
      }

      if (!selected) return fail(request.id, `Tab not found: ${request.tabId ?? `#${request.index ?? 0}`}`);
      const closedTab = cdp.tabManager.getTab(selected.id);
      const closedShort = closedTab?.shortId;
      await cdp.closeTarget(selected.id);
      if (session?.currentTargetId === selected.id) {
        session.currentTargetId = undefined;
      }
      return ok(request.id, {
        tabId: selected.id,
        tab: closedShort,
      });
    }

    // -----------------------------------------------------------------------
    // Tab lease
    // -----------------------------------------------------------------------
    case "tab_claim": {
      // The previous session's phone viewport does not come with the tab.
      if (cdp.viewportOf(target.id) && cdp.viewportOf(target.id)?.owner !== (session?.id ?? "")) await cdp.dropViewport(target.id);
      tab.leaseOwner = session?.id;
      tab.leaseMode = (request.leaseMode ?? "exclusive") as "shared" | "exclusive";
      if (request.intent && session?.agentId && bindingStore) {
        bindingStore.upsert({
          bbTabId: tab.bbTabId,
          agentId: session.agentId,
          anchorUrl: target.url,
          intent: request.intent,
          claimedAt: Date.now(),
          updatedAt: Date.now(),
        });
      }
      return ok(request.id, { tab: shortId, lease: tab.leaseMode, owner: tab.leaseOwner, bbTabId: tab.bbTabId });
    }

    case "tab_release": {
      if (tab.leaseOwner && tab.leaseOwner !== session?.id) {
        if (!request.force) {
          return errorResponse(
            request.id,
            "lease_conflict",
            `Tab ${shortId} is claimed by session ${tab.leaseOwner}, not this session`,
            "如果那个会话已经不在了（例如 agent 重启换了会话 ID），可以强制释放；它闲置 30 分钟后也会自动释放",
            `ma-browser tab release --id ${shortId} --force`,
          );
        }
        console.error(`[Daemon] Session ${session?.id ?? "default"} force-released tab ${shortId} from ${tab.leaseOwner}`);
      }
      // Whoever gives the tab up (or takes it away) leaves it as the browser shows it.
      if (tab.leaseOwner || cdp.viewportOf(target.id)?.owner === (session?.id ?? "")) await cdp.dropViewport(target.id);
      tab.leaseOwner = undefined;
      tab.leaseMode = "shared";
      // A released tab is the user's now: no agent owns it, so session expiry never
      // closes it, and the group the daemon put it in does not outlive the agent's use.
      tab.openedBy = undefined;
      await cdp.ungroupReleasedTab(target.id);
      bindingStore?.remove(tab.bbTabId);
      return ok(request.id, { tab: shortId, released: true });
    }

    case "task_update": {
      if (request.progress == null) return fail(request.id, "Missing progress parameter");
      if (!bindingStore) return fail(request.id, "Binding store not available");
      const updated = bindingStore.updateProgress(tab.bbTabId, request.progress);
      if (!updated) {
        return fail(request.id, new HintedError(
          "not_bound",
          `Tab ${shortId} has no persistent binding`,
          `这个标签还没绑定任务。先用 \`ma-browser tab claim --id ${shortId} --intent <任务说明>\` 认领它，再更新进度。`,
          "",
        ));
      }
      return ok(request.id, { tab: shortId, bbTabId: tab.bbTabId, progress: request.progress });
    }

    // -----------------------------------------------------------------------
    // Frame navigation
    // -----------------------------------------------------------------------
    case "frame":
    case "frame_main":
      // Switching frames never reached snapshot, eval or click; say so instead of reporting a switch.
      return errorResponse(
        request.id,
        "unsupported",
        `${request.action} is not supported: commands always run in the main frame`,
        "ma-browser 不能切换 iframe 上下文。snapshot 已经包含同源 iframe 里的元素，直接用它们的 ref 操作。",
        "ma-browser snapshot -i",
      );

    // -----------------------------------------------------------------------
    // Dialog
    // -----------------------------------------------------------------------
    case "dialog": {
      const seq = tab.recordAction();
      tab.dialogHandler = {
        accept: request.dialogResponse !== "dismiss",
        ...(request.promptText !== undefined ? { promptText: request.promptText } : {}),
      };
      await cdp.sessionCommand(target.id, "Page.enable");
      return ok(request.id, {
        dialogInfo: {
          type: "armed",
          message: `Dialog handler armed: ${request.dialogResponse ?? "accept"}`,
          handled: false,
        },
        tab: shortId,
        seq,
      });
    }

    // -----------------------------------------------------------------------
    // Network observation
    // -----------------------------------------------------------------------
    case "network": {
      const subCommand = request.networkCommand ?? "requests";
      switch (subCommand) {
        case "requests": {
          // Request and response bodies can carry another agent's or the
          // user's private data (login forms, API responses). Only the session
          // that opened or claimed the tab sees them, and only with --with-body.
          const ownTab = isOwnTab(tab, session?.id);
          if (request.withBody && !ownTab) {
            return errorResponse(
              request.id,
              "permission",
              `--with-body is only allowed on tabs this session opened or claimed; tab ${shortId} is not one of them`,
              "请求体和响应体只对打开或认领该标签的会话可见。请在自己的标签里打开页面（ma-browser open <url>）再抓包。",
              "",
            );
          }
          const queryResult = tab.getNetworkRequests({
            since: request.since,
            filter: request.filter,
            method: request.method,
            status: request.status,
            limit: request.limit,
          });

          // Work on copies: fetched bodies must never land in the shared tab
          // buffer, where a later query by another session could read them.
          const items: typeof queryResult.items = queryResult.items.map((item) => {
            const {
              requestBody, requestBodyTruncated, responseBody, responseBodyBase64, responseBodyTruncated, bodyError,
              ...meta
            } = item;
            const out = { ...meta, requestHeaders: redactHeaders(item.requestHeaders), responseHeaders: redactHeaders(item.responseHeaders) };
            return request.withBody
              ? { ...out, requestBody, requestBodyTruncated, responseBody, responseBodyBase64, responseBodyTruncated, bodyError }
              : out;
          });
          if (request.withBody) {
            await Promise.all(
              items.map(async (item) => {
                if (item.failed || item.responseBody !== undefined || item.bodyError !== undefined) return;
                try {
                  const body = await cdp.sessionCommand<{ body: string; base64Encoded: boolean }>(
                    target.id,
                    "Network.getResponseBody",
                    { requestId: item.requestId },
                  );
                  item.responseBody = body.body;
                  item.responseBodyBase64 = body.base64Encoded;
                } catch (error) {
                  item.bodyError = error instanceof Error ? error.message : String(error);
                }
              }),
            );
          }

          return ok(request.id, {
            networkRequests: items,
            tab: shortId,
            cursor: queryResult.cursor,
          });
        }
        case "route":
        case "unroute":
          // Never implemented: say so instead of reporting a rule that does nothing.
          return errorResponse(
            request.id,
            "unsupported",
            `network ${subCommand} is not supported: request interception is not implemented`,
            "ma-browser 还不能拦截或 mock 请求，这个命令不会生效。只读查看请求可用 network requests。",
            "ma-browser network requests",
          );
        case "clear":
          tab.clearNetwork();
          return ok(request.id, { tab: shortId });
        default:
          return fail(request.id, `Unknown network subcommand: ${subCommand}`);
      }
    }

    // -----------------------------------------------------------------------
    // Console observation
    // -----------------------------------------------------------------------
    case "console": {
      const subCommand = request.consoleCommand ?? "get";
      switch (subCommand) {
        case "get": {
          const queryResult = tab.getConsoleMessages({
            since: request.since,
            filter: request.filter,
            limit: request.limit,
          });
          return ok(request.id, {
            consoleMessages: queryResult.items,
            tab: shortId,
            cursor: queryResult.cursor,
          });
        }
        case "clear":
          tab.clearConsole();
          return ok(request.id, { tab: shortId });
        default:
          return fail(request.id, `Unknown console subcommand: ${subCommand}`);
      }
    }

    // -----------------------------------------------------------------------
    // JS Errors observation
    // -----------------------------------------------------------------------
    case "errors": {
      const subCommand = request.errorsCommand ?? "get";
      switch (subCommand) {
        case "get": {
          const queryResult = tab.getJSErrors({
            since: request.since,
            filter: request.filter,
            limit: request.limit,
          });
          return ok(request.id, {
            jsErrors: queryResult.items,
            tab: shortId,
            cursor: queryResult.cursor,
          });
        }
        case "clear":
          tab.clearErrors();
          return ok(request.id, { tab: shortId });
        default:
          return fail(request.id, `Unknown errors subcommand: ${subCommand}`);
      }
    }

    // -----------------------------------------------------------------------
    // Trace
    // -----------------------------------------------------------------------
    case "trace": {
      const subCommand = request.traceCommand ?? "status";
      switch (subCommand) {
        case "start":
          tab.traceRecording = true;
          tab.clearTrace();
          await cdp.startTraceInjection(target.id);
          return ok(request.id, {
            traceStatus: { recording: true, eventCount: 0 } satisfies TraceStatus,
            tab: shortId,
          });
        case "stop": {
          tab.traceRecording = false;
          await cdp.stopTraceInjection(target.id);
          const traceResult = tab.getTraceEvents();
          return ok(request.id, {
            traceEvents: traceResult.items,
            traceStatus: { recording: false, eventCount: traceResult.items.length } satisfies TraceStatus,
            tab: shortId,
          });
        }
        case "status": {
          const count = tab.traceEvents.size;
          return ok(request.id, {
            traceStatus: { recording: tab.traceRecording, eventCount: count } satisfies TraceStatus,
            tab: shortId,
          });
        }
        case "events": {
          const traceResult = tab.getTraceEvents({ since: request.since });
          return ok(request.id, {
            traceEvents: traceResult.items,
            traceStatus: { recording: tab.traceRecording, eventCount: tab.traceEvents.size } satisfies TraceStatus,
            tab: shortId,
            cursor: traceResult.cursor,
          });
        }
        default:
          return fail(request.id, `Unknown trace subcommand: ${subCommand}`);
      }
    }

    // -----------------------------------------------------------------------
    // History (not implemented in daemon yet)
    // -----------------------------------------------------------------------
    case "history": {
      return fail(request.id, "History command is not supported in daemon mode");
    }

    default:
      return fail(request.id, `Unknown action: ${request.action}`);
  }
  } // end runOnTabState
}
