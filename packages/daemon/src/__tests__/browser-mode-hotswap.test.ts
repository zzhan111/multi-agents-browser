/**
 * Contract tests for daemon-managed browser mode switching:
 *   1. Windows Stealth mode: zero-restart instant toggle (`restarted: false`),
 *      preserving CDP socket, DOM state, short tab IDs, leases, and `seq`.
 *   2. Fallback Hot-Swap mode (e.g. migrating out of a native `--headless=new`
 *      browser): daemon stays alive, missing CDP background tabs are backfilled,
 *      existing `--tab <shortId>` and `tab_claim` leases survive across the
 *      browser restart, and concurrent commands wait on the swap barrier.
 */

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type WebSocket from "ws";
import { WebSocketServer } from "ws";
import type { WindowModeDriver } from "@ma-browser/shared";
import { BrowserPool } from "../browser-pool.js";
import { CdpConnection } from "../cdp-connection.js";
import { HttpServer } from "../http-server.js";
import { TabStateManager } from "../tab-state.js";
import { freePort } from "./free-port.js";

type Json = Record<string, unknown>;

interface FakeTarget {
  targetId: string;
  type: string;
  title: string;
  url: string;
  pinned?: boolean;
  active?: boolean;
  /** Index into the fake's `groups`. */
  group?: number | null;
}

interface FakeCdpHandle {
  port: number;
  targets: FakeTarget[];
  createdUrls: string[];
  closedUrls: string[];
  browserClosedCount: number;
  requests: Array<{ method: string; expression?: string; targetId?: string }>;
  close: () => Promise<void>;
}

const EXTENSION_WORKER = "chrome-extension://fakeext/sw.js";

/**
 * A browser on the debugging port. Unless `extension` is false it also plays
 * the tab-group extension (extension/sw.js) the daemon loads: one window
 * holding the page targets, snapshot and reconcile as the real one does them,
 * without groups.
 */
function startFakeBrowser(opts: {
  userAgent: string;
  initialTargets: FakeTarget[];
  extension?: boolean;
  groups?: Array<{ title: string; color: string; collapsed: boolean }>;
  /** Called on each snapshot read, before it is answered (a page that changes its title). */
  onSnapshot?: (targets: FakeTarget[]) => void;
}): Promise<FakeCdpHandle> {
  return new Promise((resolve) => {
    const targets: FakeTarget[] = opts.initialTargets.map((t) => ({ ...t }));
    const createdUrls: string[] = [];
    const closedUrls: string[] = [];
    let socket: WebSocket | undefined;
    const pages = () => targets.filter((t) => t.type === "page");
    const create = (url: string, like: Partial<FakeTarget> = {}) => {
      const targetId = `CREATED_${nextTargetSeq++}_${Math.random().toString(16).slice(2, 6).toUpperCase()}`;
      createdUrls.push(url);
      targets.push({ title: url, ...like, targetId, type: "page", url });
      return targetId;
    };
    const extensionCall = (method: string, args: Json[]): unknown => {
      if (method === "snapshot") {
        opts.onSnapshot?.(targets);
        const tabs = pages().map((t) => ({ url: t.url, title: t.title, pinned: Boolean(t.pinned), active: Boolean(t.active), group: t.group ?? null, targetId: t.targetId }));
        // As in Chrome, a window always shows one of its tabs.
        if (tabs.length && !tabs.some((t) => t.active)) tabs[0].active = true;
        return { windows: [{ type: "normal", state: "normal", focused: true, tabs }], groups: structuredClone(opts.groups ?? []) };
      }
      if (method === "reconcile") {
        const snap = args[0] as { windows: Array<{ tabs: Array<{ url: string; title: string; pinned: boolean; active: boolean; group: number | null }> }> };
        // As extension/sw.js does: every snapshot tab opens anew, then every tab open before closes.
        const extra = pages();
        const ids = snap.windows.map((w) => w.tabs.map(({ url, title, pinned, active, group }) => create(url, { title, pinned, active, group })));
        for (const t of extra) {
          closedUrls.push(t.url);
          targets.splice(targets.indexOf(t), 1);
          socket?.send(JSON.stringify({ method: "Target.targetDestroyed", params: { targetId: t.targetId } }));
        }
        return { targets: ids, windowsCreated: snap.windows.length, created: ids.flat().length, grouped: 0, closed: extra.length };
      }
      return { groupId: 1, reused: false };
    };
    const requests: FakeCdpHandle["requests"] = [];
    const sessions = new Map<string, string>();
    let browserClosedCount = 0;
    let nextTargetSeq = 1;
    let nextSessionSeq = 1;

    const server: Server = createServer((_req, res) => {
      const { port } = server.address() as AddressInfo;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          Browser: opts.userAgent,
          "User-Agent": opts.userAgent,
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/fake`,
        }),
      );
    });

    const wss = new WebSocketServer({ server });
    wss.on("connection", (ws) => {
      socket = ws;
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as Json;
        requests.push({
          method: String(msg.method),
          expression: (msg.params as Json)?.expression as string | undefined,
          targetId: sessions.get(String(msg.sessionId)),
        });
        const reply = (result: Json) =>
          ws.send(
            JSON.stringify({
              id: msg.id,
              ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
              result,
            }),
          );

        switch (msg.method) {
          case "Target.getTargets":
            return reply({ targetInfos: targets });
          case "Target.attachToTarget": {
            const sessionId = `S_${nextSessionSeq++}`;
            sessions.set(sessionId, String((msg.params as Json).targetId));
            return reply({ sessionId });
          }
          case "Target.createTarget":
            return reply({ targetId: create(String((msg.params as Json)?.url ?? "about:blank")) });
          case "Extensions.loadUnpacked": {
            if (opts.extension === false) {
              return ws.send(JSON.stringify({ id: msg.id, error: { code: -32000, message: "Method not available." } }));
            }
            if (!targets.some((t) => t.url === EXTENSION_WORKER)) targets.push({ targetId: "SW_EXT", type: "service_worker", title: "sw", url: EXTENSION_WORKER });
            return reply({ id: "fakeext" });
          }
          case "Browser.close": {
            browserClosedCount += 1;
            // Emit targetDestroyed like real Chrome does during shutdown!
            for (const t of targets) {
              ws.send(JSON.stringify({ method: "Target.targetDestroyed", params: { targetId: t.targetId } }));
            }
            reply({});
            setTimeout(() => {
              try { ws.close(); } catch {}
            }, 10);
            return;
          }
          case "Runtime.evaluate": {
            const expr = String((msg.params as Json)?.expression ?? "");
            const target = targets.find((t) => t.targetId === sessions.get(String(msg.sessionId)));
            const call = target?.url === EXTENSION_WORKER ? /maTabGroups\["(\w+)"\]\(\.\.\.(.*)\);\n/s.exec(expr) : null;
            if (call) return reply({ result: { type: "object", value: extensionCall(call[1], JSON.parse(call[2]) as Json[]) } });
            return reply({ result: { type: "string", value: expr === "location.href" ? target?.url : `eval:${expr}` } });
          }
          default:
            return reply({});
        }
      });
    });

    const close = async () => {
      for (const client of wss.clients) {
        try { client.terminate(); } catch {}
      }
      await new Promise<void>((r) => wss.close(() => r()));
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    };

    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: (server.address() as AddressInfo).port,
        get targets() { return targets; },
        get createdUrls() { return createdUrls; },
        get closedUrls() { return closedUrls; },
        get browserClosedCount() { return browserClosedCount; },
        requests,
        close,
      });
    });
  });
}

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

async function eventually(check: () => boolean | Promise<boolean>, message: string): Promise<void> {
  const deadline = Date.now() + 2500;
  while (!(await check())) {
    assert.ok(Date.now() < deadline, message);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function page(targetId: string, url: string): FakeTarget {
  return { targetId, type: "page", title: url, url };
}

const windowDriver: WindowModeDriver = {
  async status() { return { trayRunning: true, windowCount: 1, stealth: false }; },
  async hide() { return { trayRunning: true, affectedCount: 1 }; },
  async show() { return { trayRunning: true, affectedCount: 1 }; },
};

describe("Daemon browser_mode: stealth zero-restart & hot-swap continuity", () => {
  const savedHome = process.env.BB_BROWSER_HOME;
  const savedNoLaunch = process.env.MA_BROWSER_NO_LAUNCH;
  let testHome = "";

  before(() => {
    const scratch = resolve(fileURLToPath(new URL("../../../../", import.meta.url)), ".alma");
    mkdirSync(scratch, { recursive: true });
    testHome = mkdtempSync(join(scratch, "ma-daemon-mode-"));
    process.env.BB_BROWSER_HOME = testHome;
    process.env.MA_BROWSER_NO_LAUNCH = "1";
  });

  after(() => {
    if (savedHome === undefined) delete process.env.BB_BROWSER_HOME;
    else process.env.BB_BROWSER_HOME = savedHome;
    if (savedNoLaunch === undefined) delete process.env.MA_BROWSER_NO_LAUNCH;
    else process.env.MA_BROWSER_NO_LAUNCH = savedNoLaunch;
    rmSync(testHome, { recursive: true, force: true });
  });

  async function fixture(opts: {
    extension?: boolean;
    targets?: FakeTarget[];
    restored?: FakeTarget[];
    groups?: Array<{ title: string; color: string; collapsed: boolean }>;
    onSnapshot?: (targets: FakeTarget[]) => void;
    forceManaged?: boolean;
    native?: boolean;
    driver?: WindowModeDriver;
    launchGate?: ReturnType<typeof deferred>;
  } = {}) {
    const browserDir = join(testHome, "browser");
    mkdirSync(browserDir, { recursive: true });
    const original = opts.targets ?? [page("OLD_A111", "https://app.example.com/a")];
    const oldBrowser = await startFakeBrowser({
      userAgent: opts.native ? "HeadlessChrome/131" : "Chrome/131",
      initialTargets: original,
      extension: opts.extension,
      groups: opts.groups,
      onSnapshot: opts.onSnapshot,
    });
    writeFileSync(join(browserDir, "browser-pid"), String(process.pid));
    writeFileSync(join(browserDir, "cdp-port"), String(oldBrowser.port));
    const replacements: FakeCdpHandle[] = [];
    const tabManager = new TabStateManager();
    const cdp = new CdpConnection("127.0.0.1", oldBrowser.port, tabManager);
    const pool = new BrowserPool(cdp, undefined, {
      platform: "win32",
      forceManaged: opts.forceManaged ?? true,
      windowDriver: opts.driver ?? windowDriver,
      launcher: async () => {
        await opts.launchGate?.promise;
        const replacement = await startFakeBrowser({
          userAgent: "Chrome/131",
          initialTargets: opts.restored ?? original.map((t, i) => ({ ...t, targetId: `NEW_${9000 + i}` })),
          groups: opts.groups,
        });
        replacements.push(replacement);
        writeFileSync(join(browserDir, "cdp-port"), String(replacement.port));
        return { host: "127.0.0.1", port: replacement.port };
      },
    });
    const port = await freePort();
    const http = new HttpServer({ host: "127.0.0.1", port, token: "fixture", cdp: pool });
    await http.start();
    await cdp.connect();
    const post = async (body: Json, session = "agent-1") => {
      const response = await fetch(`http://127.0.0.1:${port}/command`, {
        method: "POST",
        headers: { Authorization: "Bearer fixture", "Content-Type": "application/json", "X-BB-Session": session },
        body: JSON.stringify({ id: `test-${Math.random()}`, ...body }),
      });
      return await response.json() as { success: boolean; data?: Json; error?: string };
    };
    const scheduler = async () => {
      const response = await fetch(`http://127.0.0.1:${port}/status`, { headers: { Authorization: "Bearer fixture" } });
      return (await response.json() as { scheduler: { globalInFlight: number; queueDepth: number } }).scheduler;
    };
    return {
      oldBrowser, replacements, pool, cdp, tabManager, post, scheduler, browserDir,
      async close() {
        opts.launchGate?.release();
        pool.disconnectAll();
        await http.stop();
        await oldBrowser.close();
        for (const replacement of replacements) await replacement.close();
      },
    };
  }

  for (const mismatch of ["different managed port", "remote host with same port"] as const) {
    it(`Rejects external main with ${mismatch} despite a live managed PID`, async () => {
      let hideCalls = 0;
      let showCalls = 0;
      const f = await fixture({ forceManaged: false, driver: {
        ...windowDriver,
        async hide(pid) { hideCalls++; return windowDriver.hide(pid); },
        async show(pid, focus) { showCalls++; return windowDriver.show(pid, focus); },
      } });
      const managedA = await startFakeBrowser({ userAgent: "Chrome/131", initialTargets: [] });
      try {
        if (mismatch === "different managed port") {
          writeFileSync(join(f.browserDir, "cdp-port"), String(managedA.port));
        } else {
          // Keep the fake local WebSocket; change only the public endpoint identity.
          f.cdp.host = "192.0.2.1";
        }
        const rejected = await f.post({ action: "browser_mode", modeAction: "headless" });
        assert.equal(rejected.success, false, JSON.stringify(rejected));
        const headed = await f.post({ action: "browser_mode", modeAction: "headed", focus: true });
        assert.equal(headed.success, false, JSON.stringify(headed));
        assert.equal(hideCalls, 0);
        assert.equal(showCalls, 0);
        assert.equal(f.oldBrowser.browserClosedCount, 0);
        assert.equal(managedA.browserClosedCount, 0);
        const status = await f.post({ action: "browser_mode", modeAction: "status" });
        assert.equal(status.success, true);
        const mode = status.data?.browserMode as Json;
        assert.equal(mode.mode, null);
        assert.equal(mode.backend, null);
      } finally {
        await f.close();
        await managedA.close();
      }
    });
  }

  it("Serializes mode requests before asynchronous ownership checks and releases the lock after rejection", async () => {
    const f = await fixture();
    const gate = deferred();
    let calls = 0;
    // Isolate the private ownership seam so no real process discovery runs.
    const ownership = f.pool as unknown as { isMainManaged(): Promise<boolean> };
    const original = ownership.isMainManaged;
    ownership.isMainManaged = async () => { calls++; await gate.promise; return false; };
    let first: ReturnType<typeof f.post> | undefined;
    let second: ReturnType<typeof f.post> | undefined;
    try {
      first = f.post({ action: "browser_mode", modeAction: "headless" });
      await eventually(() => calls === 1, "first request must reach ownership check");
      let secondResult: Awaited<ReturnType<typeof f.post>> | undefined;
      second = f.post({ action: "browser_mode", modeAction: "headed" }).then((r) => { secondResult = r; return r; });
      await eventually(() => secondResult !== undefined, "second request must reject without awaiting ownership gate");
      assert.equal(secondResult!.success, false);
      assert.match(secondResult!.error ?? "", /正在执行|切换|in progress/i);
      assert.equal(calls, 1, "second request must not enter ownership check");
      gate.release();
      assert.equal((await first).success, false);
      ownership.isMainManaged = original;
      assert.equal((await f.post({ action: "browser_mode", modeAction: "headless" })).success, true);
      assert.equal(f.oldBrowser.browserClosedCount, 0);
    } finally {
      gate.release();
      await Promise.allSettled([first, second]);
      ownership.isMainManaged = original;
      await f.close();
    }
  });

  for (const limits of ["tab queue", "session limit 1", "global limit 1"] as const) {
    it(`HTTP hot-swap drains wait and queued eval, then admits new eval after rebinding (${limits})`, async () => {
      const savedGlobal = process.env.BB_SCHED_GLOBAL_LIMIT;
      const savedSession = process.env.BB_SCHED_SESSION_LIMIT;
      process.env.BB_SCHED_GLOBAL_LIMIT = limits === "global limit 1" ? "1" : "12";
      process.env.BB_SCHED_SESSION_LIMIT = limits === "session limit 1" ? "1" : "4";
      const launchGate = deferred();
      const f = await fixture({ native: true, launchGate });
      const pending: Array<ReturnType<typeof f.post>> = [];
      try {
        assert.equal((await f.post({ action: "tab_select", tabId: "a111" })).success, true);
        const wait = f.post({ action: "wait", ms: 700, tabId: "a111" });
        pending.push(wait);
        await eventually(async () => (await f.scheduler()).globalInFlight === 1, "wait must be admitted");
        const queued = f.post({ action: "eval", script: "before-swap", tabId: "a111" });
        pending.push(queued);
        await eventually(async () => {
          const stats = await f.scheduler();
          return limits === "tab queue" ? stats.globalInFlight === 2 : stats.queueDepth === 1;
        }, "eval must enter the tab or scheduler queue before switching");
        assert.equal(f.oldBrowser.requests.some((r) => r.expression === "before-swap"), false);
        const switching = f.post({ action: "browser_mode", modeAction: "headed" }, "mode-agent");
        pending.push(switching);
        await eventually(() => f.oldBrowser.browserClosedCount === 1, "switch should close after dispatch drains");
        let midDone = false;
        const mid = f.post({ action: "eval", script: "during-swap", tabId: "a111" }, "mid-agent")
          .then((r) => { midDone = true; return r; });
        pending.push(mid);
        await new Promise((resolve) => setTimeout(resolve, 40));
        assert.equal(midDone, false, "mid-swap eval must wait for replacement");
        launchGate.release();
        const responses = await Promise.all([wait, queued, switching, mid]);
        for (const response of responses) assert.equal(response.success, true, JSON.stringify(response));
        const closeIndex = f.oldBrowser.requests.findIndex((r) => r.method === "Browser.close");
        const evalIndex = f.oldBrowser.requests.findIndex((r) => r.expression === "before-swap");
        // Already admitted dispatches must drain on old Chrome; scheduler waiters may run after rebinding.
        if (limits === "tab queue") assert.ok(evalIndex >= 0 && evalIndex < closeIndex, "queued dispatch must finish before Browser.close");
        assert.equal(responses[3].data?.tab, "a111");
        assert.equal(f.oldBrowser.requests.some((r) => r.expression === "during-swap"), false);
        assert.ok(f.replacements[0].requests.some((r) => r.expression === "during-swap"));
      } finally {
        launchGate.release();
        await Promise.allSettled(pending);
        await f.close();
        if (savedGlobal === undefined) delete process.env.BB_SCHED_GLOBAL_LIMIT;
        else process.env.BB_SCHED_GLOBAL_LIMIT = savedGlobal;
        if (savedSession === undefined) delete process.env.BB_SCHED_SESSION_LIMIT;
        else process.env.BB_SCHED_SESSION_LIMIT = savedSession;
      }
    });
  }

  it("HTTP drain timeout rejects only the switch and leaves the running command and browser alive", async () => {
    const f = await fixture({ native: true });
    let running: ReturnType<typeof f.post> | undefined;
    try {
      assert.equal((await f.post({ action: "tab_select", tabId: "a111" })).success, true);
      running = f.post({ action: "wait", ms: 3800, tabId: "a111" });
      await eventually(async () => (await f.scheduler()).globalInFlight === 1, "wait must be running");
      const switched = await f.post({ action: "browser_mode", modeAction: "headed" }, "mode-agent");
      assert.equal(switched.success, false, "a command exceeding the 3s drain budget must cancel the switch");
      assert.equal(f.oldBrowser.browserClosedCount, 0);
      assert.equal(f.replacements.length, 0);
      assert.equal((await running).success, true);
      const next = await f.post({ action: "eval", script: "after-cancel", tabId: "a111" });
      assert.equal(next.success, true, JSON.stringify(next));
      assert.equal(next.data?.tab, "a111");
      assert.ok(f.oldBrowser.requests.some((r) => r.expression === "after-cancel"));
    } finally {
      await running;
      await f.close();
    }
  });

  it("Hot-swap preserves duplicate blank tabs, newtab URLs, leases and the selected blank session", async () => {
    const f = await fixture({
      native: true,
      targets: [page("OLD_A111", "https://app.example.com/a"), page("OLD_B222", "about:blank"),
        page("OLD_C333", "about:blank"), page("OLD_D444", "chrome://newtab/")],
      restored: [page("NEW_9001", "https://app.example.com/a"), page("NEW_9002", "https://unrelated.example.com/")],
    });
    try {
      const expected = new Map<string, { url: string; bbTabId: unknown }>();
      for (const [shortId, url] of [["a111", "https://app.example.com/a"], ["b222", "about:blank"],
        ["c333", "about:blank"], ["d444", "chrome://newtab/"]]) {
        const claim = await f.post({ action: "tab_claim", tabId: shortId });
        assert.equal(claim.success, true);
        expected.set(shortId, { url, bbTabId: claim.data?.bbTabId });
      }
      assert.equal((await f.post({ action: "tab_select", tabId: "c333" })).success, true);
      const switched = await f.post({ action: "browser_mode", modeAction: "headed" });
      assert.equal(switched.success, true, JSON.stringify(switched));
      // Check selection before explicit evals update the session's current tab.
      const implicit = await f.post({ action: "eval", script: "location.href" });
      assert.equal(implicit.success, true);
      assert.equal(implicit.data?.tab, "c333");
      assert.equal(implicit.data?.result, "about:blank");
      const targetIds = new Set<string>();
      for (const [shortId, before] of expected) {
        const targetId = f.tabManager.resolveShortId(shortId);
        assert.ok(targetId, `missing old shortId ${shortId}`);
        targetIds.add(targetId);
        const state = f.tabManager.getTab(targetId)!;
        assert.equal(state.bbTabId, before.bbTabId);
        assert.equal(state.leaseOwner, "agent-1");
        const readUrl = await f.post({ action: "eval", script: "location.href", tabId: shortId });
        assert.equal(readUrl.success, true, JSON.stringify(readUrl));
        assert.equal(readUrl.data?.result, before.url, `${shortId} must retain its own URL`);
        const intruder = await f.post({ action: "eval", script: "location.href", tabId: shortId }, "agent-2");
        assert.equal(intruder.success, false);
        assert.match(intruder.error ?? "", /exclusively held/);
      }
      assert.equal(targetIds.size, 4, "duplicate blank pages must remain distinct logical tabs");
      // Restore adds only: every snapshot tab opens anew, then every tab Chrome restored closes.
      assert.deepEqual(f.replacements[0].createdUrls.sort(), ["https://app.example.com/a", "about:blank", "about:blank", "chrome://newtab/"].sort());
      assert.deepEqual(f.replacements[0].closedUrls, ["https://app.example.com/a", "https://unrelated.example.com/"]);
      assert.equal(f.tabManager.allTabs().length, 4);
    } finally {
      await f.close();
    }
  });

  // Batch 8 item 3: no restart without a snapshot taken right then.
  for (const action of ["restart", "headed"] as const) {
    it(`mode ${action} refuses to restart when no tab snapshot can be taken, and leaves the browser running`, async () => {
      const f = await fixture({ native: true, extension: false });
      try {
        const refused = await f.post({ action: "browser_mode", modeAction: action }) as { success: boolean; code?: string; error?: string; hint?: string };
        assert.equal(refused.success, false, JSON.stringify(refused));
        assert.equal(refused.code, "snapshot_failed", JSON.stringify(refused));
        assert.match(refused.hint ?? "", /快照/);
        assert.equal(f.oldBrowser.browserClosedCount, 0, "Browser.close never sent");
        assert.equal(f.replacements.length, 0, "nothing launched");
        assert.equal((await f.post({ action: "eval", script: "still-here", tabId: "a111" })).success, true);
      } finally {
        await f.close();
      }
    });
  }

  // closeManagedBrowser: what is on disk at the moment Browser.close is sent, read when the call is
  // made (not when the frame arrives), against what the browser being closed shows.
  const WORK = [{ title: "work", color: "blue", collapsed: false }];
  const layout = (): FakeTarget[] => [
    { ...page("OLD_A111", "https://app.example.com/a"), title: "Inbox", pinned: true },
    { ...page("OLD_B222", "https://app.example.com/b"), title: "Board", active: true, group: 0 },
    { ...page("OLD_C333", "https://app.example.com/c"), title: "Chat", group: 0 },
  ];
  /** Each Browser.close call: "ok", or what was wrong with the newest before-restart file then. */
  function watchCloses(f: Awaited<ReturnType<typeof fixture>>, since: () => number, closing: () => FakeCdpHandle): string[] {
    const seen: string[] = [];
    const send = f.cdp.browserCommand.bind(f.cdp);
    f.cdp.browserCommand = ((method: string, ...rest: unknown[]) => {
      if (method === "Browser.close") {
        try {
          const dir = join(testHome, "backups");
          const files = existsSync(dir) ? readdirSync(dir).flatMap((d) => readdirSync(join(dir, d)).filter((n) => n.endsWith("-before-restart.json")).map((n) => join(dir, d, n))).sort() : [];
          assert.ok(files.length, "no before-restart snapshot on disk");
          const file = JSON.parse(readFileSync(files.at(-1)!, "utf8")) as { version: number; takenAt: string; browser: string; windows: Array<{ type: string; state: string; tabs: FakeTarget[] }>; groups: typeof WORK };
          assert.equal(file.version, 1);
          assert.ok(Date.parse(file.takenAt) >= since(), `taken at ${file.takenAt}, before the command`);
          assert.equal(file.browser, f.cdp.browserId);
          const shown = (groups: typeof WORK, tabs: FakeTarget[]) => tabs.map((t) => [t.url, t.title, Boolean(t.pinned), Boolean(t.active), t.group === null || t.group === undefined ? null : groups[t.group] ?? `missing group ${t.group}`]);
          assert.deepEqual(file.windows.map((w) => [w.type, w.state]), [["normal", "normal"]]);
          assert.deepEqual(shown(file.groups, file.windows[0].tabs), shown(WORK, closing().targets.filter((t) => t.type === "page")));
          seen.push("ok");
        } catch (err) {
          seen.push(err instanceof Error ? err.message : String(err));
        }
      }
      return send(method, ...(rest as []));
    }) as typeof f.cdp.browserCommand;
    return seen;
  }

  it("closes the browser only once a fresh snapshot of what it shows is on disk, restart after restart", async () => {
    const f = await fixture({ native: true, targets: layout(), groups: WORK });
    let t0 = 0;
    const closes = watchCloses(f, () => t0, () => f.replacements.at(-1) ?? f.oldBrowser);
    try {
      t0 = Date.now();
      const first = await f.post({ action: "browser_mode", modeAction: "restart" });
      assert.equal(first.success, true, JSON.stringify(first));
      // Chrome's own restore showed the snapshot: nothing is reopened or closed, nothing is lost.
      const report = (first.data?.browserMode as Json).restartReport as Json;
      assert.equal(report.restoredBy, "chrome", JSON.stringify(report));
      assert.deepEqual([report.lost, report.confirm], [undefined, undefined]);
      assert.deepEqual([f.replacements[0].createdUrls, f.replacements[0].closedUrls], [[], []]);
      // The browser changed before the next restart: its snapshot must show the change.
      const now = f.replacements[0].targets.filter((t) => t.type === "page");
      now[1].title = "Board (3)";
      [now[1].active, now[2].active] = [false, true];
      t0 = Date.now();
      const second = await f.post({ action: "browser_mode", modeAction: "restart" });
      assert.equal(second.success, true, JSON.stringify(second));
      assert.deepEqual(closes, ["ok", "ok"]);
      assert.deepEqual([f.oldBrowser.browserClosedCount, f.replacements[0].browserClosedCount], [1, 1]);
    } finally {
      await f.close();
    }
  });

  it("leaves the browser running when its snapshot never matches a second reading", async () => {
    let reads = 0;
    const f = await fixture({ native: true, targets: layout(), groups: WORK, onSnapshot: (t) => { t[0].title = `Inbox (${++reads})`; } });
    const dir = join(testHome, "backups");
    const kept = () => existsSync(dir) ? readdirSync(dir).flatMap((d) => readdirSync(join(dir, d)).filter((n) => n.endsWith("-before-restart.json"))) : [];
    const earlier = kept();
    try {
      const refused = await f.post({ action: "browser_mode", modeAction: "restart" }) as { success: boolean; code?: string; error?: string };
      assert.equal(refused.success, false, JSON.stringify(refused));
      assert.equal(refused.code, "snapshot_failed", JSON.stringify(refused));
      assert.match(refused.error ?? "", /Inbox \(\d\)/);
      assert.deepEqual([f.oldBrowser.browserClosedCount, f.replacements.length], [0, 0]);
      assert.deepEqual(kept(), earlier, "a file that does not show the browser is not kept as its snapshot");
    } finally {
      await f.close();
    }
  });

  it("tab restore refuses a broken snapshot before it changes anything", async () => {
    const f = await fixture({ native: true, targets: layout(), groups: WORK });
    const good = { version: 1, takenAt: new Date().toISOString(), browser: f.cdp.browserId, groups: WORK, windows: [{ type: "normal", state: "normal", focused: true, tabs: [
      { url: "https://app.example.com/a", title: "Inbox", pinned: true, active: false, group: null },
      { url: "https://app.example.com/b", title: "Board", pinned: false, active: true, group: 0 },
    ] }] };
    type Tab = (typeof good)["windows"][0]["tabs"][0];
    const tabOf = (url: string, group: number | null, active = false): Tab => ({ url, title: url, pinned: false, active, group });
    // B8r6 item 2: a tab strip Chrome cannot have, or a URL restore must not open; each with the reason it gives.
    const impossible: Array<[string, (s: typeof good) => void, RegExp]> = [
      ["a javascript: URL", (s) => { s.windows[0].tabs[0].url = "javascript:alert(1)"; }, /URL "javascript:alert\(1\)", which restore does not open/],
      ["a data: URL", (s) => { s.windows[0].tabs[0].url = "data:text/html,hi"; }, /URL "data:text\/html,hi", which restore does not open/],
      ["a blob: URL", (s) => { s.windows[0].tabs[0].url = "blob:https://app.example.com/0b1e"; }, /URL "blob:https:\/\/app\.example\.com\/0b1e", which restore does not open/],
      ["a view-source: URL", (s) => { s.windows[0].tabs[0].url = "view-source:https://app.example.com/"; }, /which restore does not open/],
      ["a pinned tab in a group", (s) => { (s.windows[0].tabs[0] as { group: number | null }).group = 0; }, /is pinned and in group 0/],
      ["a group spanning two windows", (s) => { s.windows.push({ type: "normal", state: "normal", focused: false, tabs: [tabOf("https://app.example.com/c", 0, true)] }); }, /group 0 spans windows 1 and 2/],
      ["a group split by a loose tab", (s) => { s.windows[0].tabs.push(tabOf("https://app.example.com/c", null), tabOf("https://app.example.com/d", 0)); }, /group 0 is split in window 1/],
      ["a window with no active tab", (s) => { s.windows[0].tabs[1].active = false; }, /window 1 has 0 active tabs/],
      ["a panel window", (s) => { s.windows[0].type = "panel"; }, /window 1 has type "panel"/],
    ];
    const broken: Array<[string, (s: typeof good) => void, RegExp?]> = [
      ...impossible,
      ["a tab outside every group written as Chrome's -1", (s) => { (s.windows[0].tabs[0] as { group: number | null }).group = -1; }],
      ["a group index past the groups", (s) => { (s.windows[0].tabs[0] as { group: number | null }).group = 99; }],
      ["takenAt that is no time", (s) => { s.takenAt = "invalid"; }],
      ["no browser", (s) => { s.browser = ""; }],
      ["a window state Chrome has not", (s) => { s.windows[0].state = "broken"; }],
      ["two active tabs", (s) => { s.windows[0].tabs[0].active = true; }],
      ["a tab without its title", (s) => { delete (s.windows[0].tabs[1] as { title?: string }).title; }],
      ["version 99", (s) => { (s as { version: number }).version = 99; }],
    ];
    try {
      for (const [what, breakIt, reason] of broken) {
        const snap = structuredClone(good);
        breakIt(snap);
        const file = join(testHome, `broken-${broken.findIndex(([w]) => w === what)}.json`);
        writeFileSync(file, JSON.stringify(snap));
        const r = await f.post({ action: "tab_snapshot", snapshotCommand: "restore", path: file }) as { success: boolean; error?: string };
        assert.equal(r.success, false, `${what}: ${JSON.stringify(r)}`);
        if (reason) assert.match(String(r.error), reason, what);
      }
      assert.equal(f.oldBrowser.requests.filter((q) => q.expression?.includes('maTabGroups["reconcile"]')).length, 0, "nothing reconciled");
      assert.deepEqual(f.oldBrowser.requests.filter((q) => /^Target\.(create|close)Target$/.test(q.method)), [], "no tab opened or closed");
      const file = join(testHome, "good.json");
      writeFileSync(file, JSON.stringify(good));
      const r = await f.post({ action: "tab_snapshot", snapshotCommand: "restore", path: file });
      assert.equal(r.success, true, `the unbroken snapshot restores: ${JSON.stringify(r)}`);
      // A local file and an extension's page are restored too.
      const local = structuredClone(good);
      local.windows[0].tabs.push({ url: "file:///home/user/notes.html", title: "notes", pinned: false, active: false, group: null });
      local.windows[0].tabs.push({ url: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/options.html", title: "options", pinned: false, active: false, group: null });
      const localFile = join(testHome, "local.json");
      writeFileSync(localFile, JSON.stringify(local));
      const rl = await f.post({ action: "tab_snapshot", snapshotCommand: "restore", path: localFile });
      assert.equal(rl.success, true, `file: and chrome-extension: tabs restore: ${JSON.stringify(rl)}`);
    } finally {
      await f.close();
    }
  });

  it("mode restart restarts in the same mode, puts the tabs back and keeps their short IDs", async () => {
    const f = await fixture({
      native: true,
      targets: [page("OLD_A111", "https://app.example.com/a"), page("OLD_B222", "https://app.example.com/b")],
      restored: [page("NEW_9001", "https://app.example.com/b")],
    });
    try {
      const restarted = await f.post({ action: "browser_mode", modeAction: "restart" });
      assert.equal(restarted.success, true, JSON.stringify(restarted));
      const mode = restarted.data?.browserMode as Json;
      assert.deepEqual([mode.mode, mode.restarted, f.oldBrowser.browserClosedCount], ["headless", true, 1]);
      assert.deepEqual(f.replacements[0].createdUrls, ["https://app.example.com/a", "https://app.example.com/b"], "every snapshot tab is opened anew");
      assert.deepEqual(f.replacements[0].closedUrls, ["https://app.example.com/b"], "the tab Chrome restored is closed");
      // Chrome's own restore missed tab a: the fallback reopened both and says what that cost.
      const report = mode.restartReport as Json;
      assert.equal(report.restoredBy, "snapshot");
      assert.deepEqual(report.chromeDifferences, ["窗口 1 少了标签 https://app.example.com/a"]);
      assert.match(String((report.lost as string[])[0]), /按快照重开了 2 个标签：它们的前进\/后退历史没有了/);
      assert.match(String(report.confirm), /前进\/后退历史和窗口状态/);
      for (const [shortId, url] of [["a111", "https://app.example.com/a"], ["b222", "https://app.example.com/b"]]) {
        const read = await f.post({ action: "eval", script: "location.href", tabId: shortId });
        assert.equal(read.data?.result, url, JSON.stringify(read));
      }
    } finally {
      await f.close();
    }
  });

  it("mode restart puts file: and chrome-extension: tabs back", async () => {
    const urls = ["file:///home/user/notes.html", "chrome-extension://abcdefghijklmnopabcdefghijklmnop/options.html"];
    const f = await fixture({
      native: true,
      targets: [page("OLD_A111", "https://app.example.com/a"), page("OLD_F666", urls[0]), page("OLD_E777", urls[1])],
      restored: [page("NEW_9001", "https://app.example.com/a")],
    });
    try {
      const restarted = await f.post({ action: "browser_mode", modeAction: "restart" });
      assert.equal(restarted.success, true, JSON.stringify(restarted));
      assert.equal(f.oldBrowser.browserClosedCount, 1);
      assert.deepEqual(f.replacements[0].createdUrls, ["https://app.example.com/a", ...urls], "every snapshot tab is opened anew");
    } finally {
      await f.close();
    }
  });

  it("mode restart refuses while a blob: or javascript: tab is open, names each tab, and closes nothing", async () => {
    const blob = { ...page("OLD_D444", "blob:https://app.example.com/0b1e"), title: "Export" };
    const js = { ...page("OLD_E555", "javascript:void(0)"), title: "Bookmarklet" };
    const f = await fixture({ native: true, targets: [page("OLD_A111", "https://app.example.com/a"), blob, js] });
    try {
      const refused = await f.post({ action: "browser_mode", modeAction: "restart" }) as { success: boolean; code?: string; error?: string; hint?: string; action?: string };
      assert.equal(refused.success, false, JSON.stringify(refused));
      assert.equal(refused.code, "unrestorable_tabs", JSON.stringify(refused));
      assert.match(refused.error ?? "", /tab d444 "Export" \(blob:\)/);
      assert.match(refused.error ?? "", /tab e555 "Bookmarklet" \(javascript:\)/);
      assert.doesNotMatch(refused.error ?? "", /a111/, "a tab that restores is not listed");
      assert.match(refused.hint ?? "", /先关掉这些标签，再重启/);
      assert.equal(refused.action, "ma-browser tab list");
      assert.equal(f.oldBrowser.browserClosedCount, 0, "Browser.close never sent");
      assert.equal(f.replacements.length, 0, "nothing launched");
      assert.equal((await f.post({ action: "eval", script: "still-here", tabId: "a111" })).success, true);
    } finally {
      await f.close();
    }
  });

  it("Windows stealth mode switches without restarting Chrome or losing tab state", async () => {
    const browserDir = join(testHome, "browser");
    mkdirSync(browserDir, { recursive: true });
    writeFileSync(join(browserDir, "browser-pid"), String(process.pid), "utf8");

    const fakeCdp = await startFakeBrowser({
      userAgent: "Mozilla/5.0 Chrome/131.0.0.0",
      initialTargets: [{ targetId: "PAGE_AAA_1001", type: "page", title: "Login", url: "https://xueqiu.com/login" }],
    });
    writeFileSync(join(browserDir, "cdp-port"), String(fakeCdp.port), "utf8");

    let stealthHidden = false;
    let lastFocus = false;
    let hideCalls = 0;
    let showCalls = 0;

    const mockWinDriver: WindowModeDriver = {
      async status() {
        return { trayRunning: true, windowCount: 1, stealth: stealthHidden };
      },
      async hide() {
        hideCalls += 1;
        stealthHidden = true;
        return { trayRunning: true, affectedCount: 1 };
      },
      async show(_pid, focus) {
        showCalls += 1;
        stealthHidden = false;
        lastFocus = Boolean(focus);
        return { trayRunning: true, affectedCount: 1, focused: Boolean(focus) };
      },
    };

    const tabManager = new TabStateManager();
    const cdp = new CdpConnection("127.0.0.1", fakeCdp.port, tabManager);
    const pool = new BrowserPool(cdp, undefined, {
      platform: "win32",
      windowDriver: mockWinDriver,
      forceManaged: true,
    });
    const daemonPort = await freePort();
    const http = new HttpServer({ host: "127.0.0.1", port: daemonPort, token: "tok", cdp: pool });

    await http.start();
    await cdp.connect();

    const post = async (body: Json, headers: Record<string, string> = {}) => {
      const r = await fetch(`http://127.0.0.1:${daemonPort}/command`, {
        method: "POST",
        headers: { Authorization: "Bearer tok", "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ id: `req-${Math.random()}`, ...body }),
      });
      return (await r.json()) as { success: boolean; data?: Json; error?: string; hint?: string; code?: string };
    };

    try {
      // Claim the tab before switching modes
      const claim = await post({ action: "tab_claim", tabId: "1001" }, { "X-BB-Session": "agent-1" });
      assert.equal(claim.success, true);
      assert.equal(claim.data?.tab, "1001");

      // Query initial status -> headed stealth
      const st1 = await post({ action: "browser_mode", modeAction: "status" });
      assert.deepEqual(st1.data?.browserMode, {
        mode: "headed",
        backend: "stealth",
        connected: true,
        trayRunning: true,
      });

      // Read-only session can query status, but cannot switch mode
      const roStatus = await post(
        { action: "browser_mode", modeAction: "status" },
        { "X-BB-Session": "ro-agent", "X-BB-Session-Scope": "read-only" },
      );
      assert.equal(roStatus.success, true);

      const roSwitch = await post(
        { action: "browser_mode", modeAction: "headless" },
        { "X-BB-Session": "ro-agent", "X-BB-Session-Scope": "read-only" },
      );
      assert.equal(roSwitch.success, false);
      assert.match(roSwitch.hint ?? "", /只读/);
      assert.equal(roSwitch.code, "permission");

      // Switch to headless -> zero restart!
      const toHeadless = await post({ action: "browser_mode", modeAction: "headless" });
      assert.equal(toHeadless.success, true);
      assert.deepEqual(toHeadless.data?.browserMode, {
        mode: "headless",
        backend: "stealth",
        connected: true,
        trayRunning: true,
        changed: true,
        restarted: false,
      });
      assert.equal(hideCalls, 1);
      assert.equal(fakeCdp.browserClosedCount, 0, "Chrome must NOT be closed in stealth mode");

      // Tab shortId and exclusive lease remain 100% intact
      const blocked = await post({ action: "eval", script: "1", tabId: "1001" }, { "X-BB-Session": "agent-2" });
      assert.equal(blocked.success, false);
      assert.match(blocked.error ?? "", /exclusively held/);

      const allowed = await post({ action: "eval", script: "1+1", tabId: "1001" }, { "X-BB-Session": "agent-1" });
      assert.equal(allowed.success, true);
      assert.equal(allowed.data?.tab, "1001");

      // One-click pop-up back to headed with focus=true -> zero restart!
      const toHeaded = await post({ action: "browser_mode", modeAction: "headed", focus: true });
      assert.equal(toHeaded.success, true);
      assert.deepEqual(toHeaded.data?.browserMode, {
        mode: "headed",
        backend: "stealth",
        connected: true,
        trayRunning: true,
        changed: true,
        restarted: false,
        windowFocused: true,
      });
      assert.equal(showCalls, 1);
      assert.equal(lastFocus, true);
      assert.equal(fakeCdp.browserClosedCount, 0);
    } finally {
      pool.disconnectAll();
      await http.stop();
      await fakeCdp.close();
    }
  });

  it("Fallback hot-swap preserves daemon, backfills dropped tabs, rebinds shortIds & leases, and queues concurrent commands", async () => {
    const browserDir = join(testHome, "browser");
    mkdirSync(browserDir, { recursive: true });
    writeFileSync(join(browserDir, "browser-pid"), String(process.pid), "utf8");

    // Old browser is a legacy native `--headless=new` instance with 2 tabs:
    //   - Tab A ("a111"): https://app.example.com/dashboard
    //   - Tab B ("b222"): https://app.example.com/background-task (simulates a CDP background tab dropped by Chrome session restore)
    const oldBrowser = await startFakeBrowser({
      userAgent: "Mozilla/5.0 HeadlessChrome/131.0.0.0",
      initialTargets: [
        { targetId: "OLD_T_A111", type: "page", title: "Dashboard", url: "https://app.example.com/dashboard" },
        { targetId: "OLD_T_B222", type: "page", title: "BG Task", url: "https://app.example.com/background-task" },
      ],
    });
    writeFileSync(join(browserDir, "cdp-port"), String(oldBrowser.port), "utf8");

    let newBrowser: FakeCdpHandle | null = null;
    const mockWinDriver: WindowModeDriver = {
      async status() { return { trayRunning: true, windowCount: 1, stealth: false }; },
      async hide() { return { trayRunning: true, affectedCount: 1 }; },
      async show(_pid, focus) { return { trayRunning: true, affectedCount: 1, focused: Boolean(focus) }; },
    };

    const tabManager = new TabStateManager();
    const cdp = new CdpConnection("127.0.0.1", oldBrowser.port, tabManager);
    const pool = new BrowserPool(cdp, undefined, {
      platform: "win32",
      windowDriver: mockWinDriver,
      forceManaged: true,
      launcher: async () => {
        // Simulate 150ms browser restart delay so we can test concurrent command queuing
        await new Promise((r) => setTimeout(r, 150));
        // Replacement GUI browser only restored Tab A (with a BRAND NEW targetId!), dropping Tab B!
        newBrowser = await startFakeBrowser({
          userAgent: "Mozilla/5.0 Chrome/131.0.0.0",
          initialTargets: [
            { targetId: "NEW_T_9999", type: "page", title: "Dashboard", url: "https://app.example.com/dashboard" },
          ],
        });
        writeFileSync(join(browserDir, "cdp-port"), String(newBrowser.port), "utf8");
        return { host: "127.0.0.1", port: newBrowser.port };
      },
    });

    const daemonPort = await freePort();
    const http = new HttpServer({ host: "127.0.0.1", port: daemonPort, token: "tok2", cdp: pool });

    await http.start();
    await cdp.connect();

    const post = async (body: Json, session = "agent-1") => {
      const r = await fetch(`http://127.0.0.1:${daemonPort}/command`, {
        method: "POST",
        headers: {
          Authorization: "Bearer tok2",
          "Content-Type": "application/json",
          "X-BB-Session": session,
        },
        body: JSON.stringify({ id: `req-${Math.random()}`, ...body }),
      });
      return (await r.json()) as { success: boolean; data?: Json; error?: string };
    };

    try {
      // Select Tab B as agent-1's current tab, and claim Tab A exclusively for agent-1
      const selB = await post({ action: "tab_select", tabId: "b222" }, "agent-1");
      assert.equal(selB.success, true);
      const claimA = await post({ action: "tab_claim", tabId: "a111" }, "agent-1");
      assert.equal(claimA.success, true);
      const bbTabIdBefore = claimA.data?.bbTabId;

      const evalBefore = await post({ action: "eval", script: "before", tabId: "a111" }, "agent-1");
      const seqBefore = Number(evalBefore.data?.seq ?? 0);

      // Start mode switch from native headless -> headed, and fire an eval mid-swap!
      const switchPromise = post({ action: "browser_mode", modeAction: "headed", focus: true }, "agent-1");
      await new Promise((r) => setTimeout(r, 40));
      const midSwapEval = post({ action: "eval", script: "during-swap", tabId: "b222" }, "agent-1");

      const [switchRes, midRes] = await Promise.all([switchPromise, midSwapEval]);

      assert.equal(switchRes.success, true);
      const { snapshotBefore, snapshotAfter, restartReport, ...switched } = switchRes.data?.browserMode as Json;
      assert.deepEqual(switched, {
        mode: "headed",
        backend: "stealth",
        connected: true,
        trayRunning: true,
        changed: true,
        restarted: true,
        windowFocused: true,
      });
      // Saved before the restart, and the browser matches it afterwards.
      const saved = JSON.parse(readFileSync(String(snapshotBefore), "utf8")) as { windows: Array<{ tabs: Array<{ url: string }> }> };
      assert.deepEqual(saved.windows[0].tabs.map((t) => t.url), ["https://app.example.com/dashboard", "https://app.example.com/background-task"]);
      assert.ok(String(snapshotBefore).startsWith(join(process.env.BB_BROWSER_HOME!, "backups")), String(snapshotBefore));
      assert.ok(existsSync(String(snapshotAfter)));
      assert.equal((restartReport as { identical: boolean }).identical, true, JSON.stringify(restartReport));

      // Mid-swap command waited on the swap barrier and succeeded on rebound shortId "b222"!
      assert.equal(midRes.success, true, `mid-swap eval failed: ${midRes.error}`);
      assert.equal(midRes.data?.tab, "b222");
      assert.ok(Number(midRes.data?.seq) > seqBefore, "seq remained monotonically increasing");

      // Both tabs open anew, the one Chrome's session restore dropped too.
      assert.ok(newBrowser !== null);
      assert.deepEqual((newBrowser as FakeCdpHandle).createdUrls, ["https://app.example.com/dashboard", "https://app.example.com/background-task"]);

      // Both original shortIds ("a111" and "b222") still resolve cleanly!
      const listAfter = await post({ action: "tab_list" }, "agent-1");
      const shortIds = ((listAfter.data?.tabs as Array<{ tab: string }>) ?? []).map((t) => t.tab).sort();
      assert.deepEqual(shortIds, ["a111", "b222"]);

      // Exclusive lease on "a111" survived the browser restart!
      const blockedOther = await post({ action: "eval", script: "intrude", tabId: "a111" }, "agent-2");
      assert.equal(blockedOther.success, false);
      assert.match(blockedOther.error ?? "", /exclusively held/);

      // Session's currentTargetId (which pointed at OLD_T_B222) was remapped to the new Tab B!
      const implicitTabEval = await post({ action: "eval", script: "implicit-current" }, "agent-1");
      assert.equal(implicitTabEval.success, true);
      assert.equal(implicitTabEval.data?.tab, "b222");

      // bbTabId of "a111" remained identical across the hot-swap
      assert.equal(tabManager.getTab(tabManager.resolveShortId("a111")!)?.bbTabId, bbTabIdBefore);
    } finally {
      pool.disconnectAll();
      await http.stop();
      await oldBrowser.close();
      if (newBrowser) await (newBrowser as FakeCdpHandle).close();
    }
  });
});
