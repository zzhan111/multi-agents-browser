import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { CdpConnection, cdpCallContext } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";
import { BrowserPool } from "../browser-pool.js";

async function fake() {
  let mode: "http-hang" | "init-hang" | "ok" = "ok";
  let pages = ["one"];
  let hung = false;
  const hungTabs = new Set<string>();
  const slowTabs = new Map<string, number>();
  let attachCount = 0;
  let detachCount = 0;
  const server = createServer((_req, res) => {
    if (mode === "http-hang") return;
    const port = (server.address() as AddressInfo).port;
    res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/fake` }));
  });
  const wss = new WebSocketServer({ server });
  wss.on("connection", ws => {
    const sessionToTarget = new Map<string, string>();
    ws.on("message", raw => {
      const msg = JSON.parse(raw.toString()) as { id: number; method: string; params?: { targetId?: string; sessionId?: string }; sessionId?: string };
      const params = msg.params ?? {};
      if (mode === "init-hang" && msg.method === "Target.getTargets") return;
      if (msg.method === "Test.hang") return; // a page call the renderer never answers
      if (hung && msg.sessionId) return; // a hung renderer answers nothing
      const targetForSession = msg.sessionId ? sessionToTarget.get(msg.sessionId) : undefined;
      if (targetForSession && hungTabs.has(targetForSession)) return;
      if (msg.method === "Test.slow") return void setTimeout(() => ws.send(JSON.stringify({ id: msg.id, result: { slow: true } })), 3000);
      // Like Chrome: ack the close at once, but keep listing the tab for a while.
      if (msg.method === "Target.closeTarget") {
        setTimeout(() => { pages = pages.filter((p) => p !== params.targetId); }, 300);
      }
      if (msg.method === "Target.detachFromTarget") {
        detachCount++;
        if (params.sessionId) sessionToTarget.delete(params.sessionId);
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
        return;
      }
      if (msg.method === "Target.attachToTarget") {
        attachCount++;
        const sessionId = `session-${params.targetId}`;
        if (params.targetId) sessionToTarget.set(sessionId, params.targetId);
        ws.send(JSON.stringify({ id: msg.id, result: { sessionId } }));
        return;
      }
      const sendReply = () => {
        const result = msg.method === "Target.getTargets"
          ? { targetInfos: pages.map(targetId => ({ targetId, type: "page", title: "", url: "" })) }
          : {};
        ws.send(JSON.stringify({ id: msg.id, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}), result }));
      };
      const delay = targetForSession ? slowTabs.get(targetForSession) : undefined;
      if (delay && /^(Page|Runtime|Network|DOM)\.enable$/.test(msg.method)) {
        setTimeout(sendReply, delay);
        return;
      }
      sendReply();
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port, wss,
    setMode(value: typeof mode) { mode = value; },
    setPages(value: string[]) { pages = value; },
    setHung(value: boolean) { hung = value; },
    setHungTabs(ids: string[]) { hungTabs.clear(); for (const id of ids) hungTabs.add(id); },
    setSlowTab(id: string, ms: number | null) { if (ms === null) slowTabs.delete(id); else slowTabs.set(id, ms); },
    sessionCounts() { return { attaches: attachCount, detaches: detachCount }; },
    async close() {
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>(resolve => wss.close(() => resolve()));
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

test("deadline covers discovery and initialization, then retries cleanly", async () => {
  const server = await fake();
  // One deadline for the hangs and the clean retry: long enough that a loaded CI
  // machine still connects to the local fake in time (100ms did not, under pnpm test).
  const cdp = new CdpConnection("127.0.0.1", server.port, new TabStateManager(), 1000);
  try {
    server.setMode("http-hang");
    await assert.rejects(cdp.connect(), /timed out/);
    server.setMode("init-hang");
    const connecting = cdp.connect();
    const ready = cdp.waitUntilReady();
    assert.equal(cdp.connected, false);
    assert.equal(cdp.debuggerUrl, null);
    await assert.rejects(connecting, /timed out/);
    await assert.rejects(ready, /timed out/);
    assert.equal(cdp.pendingStats().count, 0);
    server.setMode("ok");
    await cdp.connect();
    await cdp.waitUntilReady();
    assert.equal(cdp.debuggerUrl, `ws://127.0.0.1:${server.port}/devtools/browser/fake`);
    assert.equal(cdp.hasSession("one"), true);
  } finally { cdp.disconnect(); await server.close(); }
});

test("deadline terminates a stalled WebSocket handshake", async () => {
  const server = createServer((_req, res) => {
    const port = (server.address() as AddressInfo).port;
    res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/stall` }));
  });
  server.on("upgrade", (_req, socket) => { socket.on("error", () => {}); socket.on("end", () => socket.destroy()); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const cdp = new CdpConnection("127.0.0.1", (server.address() as AddressInfo).port, new TabStateManager(), 100);
  try {
    await assert.rejects(cdp.connect(), /timed out/);
    assert.equal(cdp.connected, false);
  } finally {
    cdp.disconnect();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("disconnect cancels initialization and stale socket close cannot break retry", async () => {
  const server = await fake();
  // The deadline never fires here (disconnect ends the first attempt); it only bounds the retry.
  const cdp = new CdpConnection("127.0.0.1", server.port, new TabStateManager(), 5000);
  try {
    server.setMode("init-hang");
    const first = cdp.connect();
    // Wait for the fake to observe the initialization command.
    while (cdp.pendingStats().oldestMethod !== "Target.getTargets") await new Promise(resolve => setTimeout(resolve, 5));
    cdp.disconnect();
    server.setMode("ok");
    const retry = cdp.connect();
    await assert.rejects(first, /closed/);
    await retry;
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(cdp.connected, true);
    assert.equal(cdp.hasSession("one"), true);
  } finally { cdp.disconnect(); await server.close(); }
});

test("unexpected close rejects pending calls and allows reconnect", async () => {
  const server = await fake();
  const cdp = new CdpConnection("127.0.0.1", server.port, new TabStateManager(), 500);
  try {
    await cdp.connect();
    let closes = 0;
    cdp.onUnexpectedClose = () => { closes++; };
    server.setMode("init-hang");
    const pending = cdp.browserCommand("Target.getTargets");
    for (const socket of server.wss.clients) socket.terminate();
    await assert.rejects(pending, /closed/);
    assert.equal(closes, 1);
    assert.equal(cdp.pendingStats().count, 0);
    assert.equal(cdp.debuggerUrl, null);
    server.setMode("ok");
    await cdp.connect();
    assert.equal(cdp.connected, true);
  } finally { cdp.disconnect(); await server.close(); }
});

test("reconnect removes only this connection's missing tabs and preserves swap state", async () => {
  const a = await fake();
  const b = await fake();
  b.setPages(["other"]);
  const tabs = new TabStateManager();
  const first = new CdpConnection("127.0.0.1", a.port, tabs, 500);
  const second = new CdpConnection("127.0.0.1", b.port, tabs, 500);
  try {
    await first.connect();
    await second.connect();
    const original = tabs.getTab("one");
    first.disconnect();
    a.setPages(["new"]);
    first.preservingTabsForSwap = true;
    await first.connect();
    assert.equal(tabs.getTab("one"), original);
    first.preservingTabsForSwap = false;
    first.disconnect();
    await first.connect();
    assert.equal(tabs.getTab("one"), undefined);
    assert.ok(tabs.getTab("new"));
    assert.ok(tabs.getTab("other"));
  } finally { first.disconnect(); second.disconnect(); await a.close(); await b.close(); }
});

test("a detached session keeps its TabState; a renderer crash fails its in-flight calls at once", async () => {
  const server = await fake();
  const tabs = new TabStateManager();
  const cdp = new CdpConnection("127.0.0.1", server.port, tabs, 1000);
  const emit = (msg: object) => { for (const ws of server.wss.clients) ws.send(JSON.stringify(msg)); };
  try {
    await cdp.connect();
    const tab = tabs.getTab("one")!;
    tab.leaseOwner = "agent";
    emit({ method: "Target.detachedFromTarget", params: { sessionId: "session-one" } });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(cdp.hasSession("one"), false);
    assert.equal(tabs.getTab("one"), tab, "detach is not close: lease and buffers stay");
    assert.equal(tab.leaseOwner, "agent");

    await cdp.attachAndEnable("one");
    const started = Date.now();
    const call = cdp.sessionCommand("one", "Test.hang");
    await new Promise((r) => setTimeout(r, 50));
    emit({ method: "Inspector.targetCrashed", params: {}, sessionId: "session-one" });
    await assert.rejects(call, /tab_crashed/);
    assert.equal(tab.crashed, true);
    assert.ok(Date.now() - started < 500);
    emit({ method: "Target.targetDestroyed", params: { targetId: "one" } });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(tabs.getTab("one"), undefined, "closing the tab drops its state");
  } finally { cdp.disconnect(); await server.close(); }
});

test("closeTarget returns only once the browser stops listing the tab", async () => {
  const server = await fake();
  server.setPages(["one", "two"]);
  const cdp = new CdpConnection("127.0.0.1", server.port, new TabStateManager(), 1000);
  const pool = new BrowserPool(cdp, undefined, { strictCdp: true });
  try {
    await cdp.connect();
    await pool.closeTarget("two");
    // A site run right after auto-heal closed its probe tab must not pick it.
    assert.deepEqual((await pool.getTargets()).map((t) => t.id), ["one"]);
  } finally { cdp.disconnect(); await server.close(); }
});

test("only a tab that answered nothing for a whole command budget is marked unresponsive", async () => {
  const server = await fake();
  const tabs = new TabStateManager();
  const cdp = new CdpConnection("127.0.0.1", server.port, tabs, 1000);
  try {
    await cdp.connect();
    // A slow call keeps waiting however long it takes; nothing is marked.
    assert.deepEqual(await cdp.sessionCommand("one", "Test.slow"), { slow: true });
    assert.equal(tabs.getTab("one")!.unresponsive, false);

    // Command 1's budget runs out while the tab answers another call: busy, not hung.
    const busy = cdpCallContext.run(1, () => cdp.sessionCommand("one", "Test.hang", {}, 2000)).catch(() => {});
    await cdp.sessionCommand("one", "Runtime.evaluate");
    cdp.markSilentTabs(1);
    assert.equal(tabs.getTab("one")!.unresponsive, false, "a tab that answered meanwhile stays usable");
    await busy;

    // Command 2's budget runs out and the tab said nothing since its call went out.
    server.setHung(true);
    const silent = cdpCallContext.run(2, () => cdp.sessionCommand("one", "Runtime.evaluate", {}, 2000)).catch(() => {});
    await new Promise((r) => setTimeout(r, 100));
    cdp.markSilentTabs(3);
    assert.equal(tabs.getTab("one")!.unresponsive, false, "another command's timeout does not mark it");
    cdp.markSilentTabs(2);
    assert.equal(tabs.getTab("one")!.unresponsive, true);
    await silent;
    assert.equal(await cdp.isResponsive("one"), false);

    server.setHung(false);
    assert.equal(await cdp.isResponsive("one"), true, "a renderer that answers again counts as alive");
  } finally { cdp.disconnect(); await server.close(); }
});

test("one hung tab during connect is isolated, detached without leaking sessions, while slow and normal tabs stay usable (WIN 9dc0)", async () => {
  const server = await fake();
  server.setPages(["hung-a", "normal-b", "slow-c"]);
  server.setHungTabs(["hung-a"]);
  // 1s delay on domain enable must NOT be misclassified as hung under default 4000ms (or 2500ms) attach budget.
  server.setSlowTab("slow-c", 1000);
  const prevAttachTimeout = process.env.BB_CDP_ATTACH_TIMEOUT_MS;
  process.env.BB_CDP_ATTACH_TIMEOUT_MS = "2000";
  const tabs = new TabStateManager();
  const cdp = new CdpConnection("127.0.0.1", server.port, tabs, 10_000);
  try {
    const started = Date.now();
    await cdp.connect();
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 6000, `connect should isolate hung tab quickly, took ${elapsed}ms`);
    assert.equal(cdp.connected, true);

    // Normal tab B and slow (1s) tab C are attached and usable.
    assert.equal(cdp.hasSession("normal-b"), true);
    assert.equal(tabs.getTab("normal-b")?.unresponsive, false);
    assert.equal(cdp.hasSession("slow-c"), true);
    assert.equal(tabs.getTab("slow-c")?.unresponsive, false);
    await cdp.sessionCommand("normal-b", "Runtime.evaluate", { expression: "1+1" });
    await cdp.sessionCommand("slow-c", "Runtime.evaluate", { expression: "1+1" });

    // Hung tab A is marked unresponsive with a reason and has its session detached.
    const tabA = tabs.getTab("hung-a");
    assert.ok(tabA, "hung tab stays registered so status/tab_list can report it");
    assert.equal(tabA.unresponsive, true);
    assert.match(String(tabA.unresponsiveReason), /timed out|attach/i);
    assert.equal(cdp.hasSession("hung-a"), false);
    await new Promise((r) => setTimeout(r, 50));
    const afterConnect = server.sessionCounts();
    assert.equal(afterConnect.attaches, 3);
    assert.equal(afterConnect.detaches, 1, "timed-out tab A session must be detached");
    assert.equal(cdp.pendingStats().count, 0, "no leaked pending CDP calls");

    // Repeated responsiveness probes / retries on hung tab A must also detach and never leak sessions.
    process.env.BB_CDP_ATTACH_TIMEOUT_MS = "200";
    assert.equal(await cdp.isResponsive("hung-a"), false);
    assert.equal(await cdp.isResponsive("hung-a"), false);
    await new Promise((r) => setTimeout(r, 50));
    const afterRetries = server.sessionCounts();
    assert.equal(afterRetries.attaches - afterRetries.detaches, 2, "only normal-b and slow-c sessions remain open");
    assert.equal(cdp.pendingStats().count, 0);

    // Once tab A recovers, it becomes responsive again.
    server.setHungTabs([]);
    assert.equal(await cdp.isResponsive("hung-a"), true);
    assert.equal(tabs.getTab("hung-a")?.unresponsive, false);
    assert.equal(tabs.getTab("hung-a")?.unresponsiveReason, undefined);
  } finally {
    if (prevAttachTimeout === undefined) delete process.env.BB_CDP_ATTACH_TIMEOUT_MS;
    else process.env.BB_CDP_ATTACH_TIMEOUT_MS = prevAttachTimeout;
    cdp.disconnect();
    await server.close();
  }
});
