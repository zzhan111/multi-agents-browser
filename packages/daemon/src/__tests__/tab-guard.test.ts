/**
 * Batch 3 item 19: a tab select or close that names no tab never lands on
 * someone else's tab. Two "user" tabs exist before the agent session opens its
 * own; tab select without a tab is refused, and tab close / close without a tab
 * close only the session's own current tab. Real HttpServer, fake CDP browser.
 */

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { BrowserPool } from "../browser-pool.js";
import { CdpConnection } from "../cdp-connection.js";
import { HttpServer } from "../http-server.js";
import { TabStateManager } from "../tab-state.js";
import { freePort } from "./free-port.js";

type Json = Record<string, unknown>;
const TOKEN = "tab-guard-token";

interface FakeBrowser {
  port: number;
  /** CDP methods sent with a targetId, e.g. ["Target.closeTarget", "U1"]. */
  calls: Array<[string, string]>;
  targetIds: () => string[];
  close: () => Promise<void>;
}

const USER_TABS = [
  { targetId: "USER0000AAAA1111", type: "page", title: "user mail", url: "https://mail.example/" },
  { targetId: "USER0000BBBB2222", type: "page", title: "user erp", url: "https://erp.example/" },
];

function startFakeBrowser(initial = USER_TABS): Promise<FakeBrowser> {
  return new Promise((resolve) => {
    const targets = initial.map((t) => ({ ...t }));
    const calls: Array<[string, string]> = [];
    let created = 0;
    const server: Server = createServer((_req, res) => {
      const { port } = server.address() as AddressInfo;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ Browser: "Chrome/130.0.0.0", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/x` }));
    });
    const wss = new WebSocketServer({ server });
    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as Json;
        const params = (msg.params ?? {}) as Json;
        if (typeof params.targetId === "string") calls.push([String(msg.method), params.targetId]);
        const reply = (result: Json) =>
          ws.send(JSON.stringify({ id: msg.id, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}), result }));
        switch (msg.method) {
          case "Target.getTargets":
            return reply({ targetInfos: targets });
          case "Target.attachToTarget":
            return reply({ sessionId: `S_${params.targetId}` });
          case "Target.createTarget": {
            const targetId = `AGENT000000${++created}CCC`;
            targets.push({ targetId, type: "page", title: "agent", url: "about:blank" });
            return reply({ targetId });
          }
          case "Target.closeTarget": {
            const i = targets.findIndex((t) => t.targetId === params.targetId);
            if (i >= 0) targets.splice(i, 1);
            reply({ success: true });
            return ws.send(JSON.stringify({ method: "Target.targetDestroyed", params: { targetId: params.targetId } }));
          }
          case "Runtime.evaluate":
            return reply({ result: { type: "string", value: "ok" } });
          default:
            return reply({});
        }
      });
    });
    server.listen(0, "127.0.0.1", () => resolve({
      port: (server.address() as AddressInfo).port,
      calls,
      targetIds: () => targets.map((t) => t.targetId),
      close: async () => {
        for (const c of wss.clients) c.terminate();
        await new Promise<void>((r) => wss.close(() => r()));
        server.closeAllConnections?.();
        await new Promise<void>((r) => server.close(() => r()));
      },
    }));
  });
}

describe("tab select / close without a tab (batch 3 item 19)", () => {
  const USERS = ["USER0000AAAA1111", "USER0000BBBB2222"];
  let fake: FakeBrowser;
  let cdp: CdpConnection;
  let http: HttpServer;
  let port: number;

  const post = async (body: Json, session = "agent-19") => {
    const res = await fetch(`http://127.0.0.1:${port}/command`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", "X-BB-Session": session },
      body: JSON.stringify({ id: `t-${Math.random()}`, ...body }),
    });
    return await res.json() as { success: boolean; data?: Json; error?: string; hint?: string; action?: string; code?: string };
  };
  const current = async (session = "agent-19") =>
    ((await post({ action: "tab_list" }, session)).data?.tabs as Json[]).find((t) => t.active)?.tabId;
  /** No CDP call ever closed a user's tab, and both are still open. */
  const usersUntouched = () => {
    assert.deepEqual(fake.calls.filter(([m, id]) => m === "Target.closeTarget" && USERS.includes(id)), []);
    for (const id of USERS) assert.ok(fake.targetIds().includes(id), `${id} is still open`);
  };

  let own: string;
  before(async () => {
    fake = await startFakeBrowser();
    cdp = new CdpConnection("127.0.0.1", fake.port, new TabStateManager());
    await cdp.connect();
    port = await freePort();
    http = new HttpServer({ host: "127.0.0.1", port, cdp, token: TOKEN });
    await http.start();
    const opened = await post({ action: "tab_new" });
    assert.equal(opened.success, true);
    own = String(opened.data?.tabId);
  });

  after(async () => {
    await http.stop();
    cdp.disconnect();
    await fake.close();
  });

  it("tab select without a tab is refused, points at tab list, and keeps the current tab", async () => {
    for (const session of ["agent-19", "fresh-19"]) {
      const r = await post({ action: "tab_select" }, session);
      assert.equal(r.success, false, session);
      assert.equal(r.code, "tab_required", session);
      assert.equal(r.action, "ma-browser tab list");
      assert.match(String(r.hint), /tab list/);
      assert.match(String(r.hint), /`tab`/);
    }
    assert.equal(await current(), own, "the session's current tab did not move to the first tab");
    assert.equal(await current("fresh-19"), undefined, "a fresh session did not get the first tab");
    assert.deepEqual(fake.calls.filter(([m]) => m === "Target.activateTarget"), [], "no tab was brought to the front");
    usersUntouched();
  });

  it("tab close and close without a tab refuse when the current tab is someone else's", async () => {
    // An explicit select is allowed and makes the user's tab current.
    assert.equal((await post({ action: "tab_select", tabId: USERS[0] })).success, true);
    for (const action of ["tab_close", "close"]) {
      const r = await post({ action });
      assert.equal(r.success, false, action);
      assert.equal(r.code, "not_own_tab", action);
      assert.match(String(r.error), /nothing was closed/);
      assert.equal(r.action, "ma-browser tab list");
    }
    assert.deepEqual(fake.calls.filter(([m]) => m === "Target.closeTarget"), [], "nothing was closed");
    assert.equal(await current(), USERS[0], "the user's tab is still the current tab, still open");
    usersUntouched();
  });

  it("tab close without a tab closes the session's own current tab", async () => {
    assert.equal((await post({ action: "tab_select", tabId: own })).success, true);
    const r = await post({ action: "tab_close" });
    assert.equal(r.success, true, JSON.stringify(r));
    assert.equal(r.data?.tabId, own);
    assert.ok(!fake.targetIds().includes(own), "own tab closed");
    assert.deepEqual(fake.targetIds(), USERS, "only the own tab was closed");
    usersUntouched();
  });

  it("close without a tab closes the session's own current tab", async () => {
    const opened = await post({ action: "tab_new" });
    const r = await post({ action: "close" });
    assert.equal(r.success, true, JSON.stringify(r));
    assert.ok(!fake.targetIds().includes(String(opened.data?.tabId)));
    assert.deepEqual(fake.targetIds(), USERS);
    usersUntouched();
  });
});

describe("the last tab of the managed browser is never closed (B8r6 item 1)", () => {
  const ONLY = "ONLY0000DDDD4444";
  let fake: FakeBrowser;
  let cdp: CdpConnection;
  let http: HttpServer;
  let port: number;
  const post = async (body: Json) => {
    const res = await fetch(`http://127.0.0.1:${port}/command`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", "X-BB-Session": "agent-last" },
      body: JSON.stringify({ id: `t-${Math.random()}`, ...body }),
    });
    return await res.json() as { success: boolean; data?: Json; error?: string; hint?: string; action?: string; code?: string };
  };

  before(async () => {
    fake = await startFakeBrowser([{ targetId: ONLY, type: "page", title: "user", url: "https://mail.example/" }]);
    cdp = new CdpConnection("127.0.0.1", fake.port, new TabStateManager());
    await cdp.connect();
    port = await freePort();
    http = new HttpServer({ host: "127.0.0.1", port, cdp: new BrowserPool(cdp, undefined, { forceManaged: true }), token: TOKEN });
    await http.start();
  });

  after(async () => {
    await http.stop();
    cdp.disconnect();
    await fake.close();
  });

  it("close --id, tab close --id and tab close <index> refuse and point at mode restart", async () => {
    for (const body of [{ action: "close", tabId: ONLY }, { action: "tab_close", tabId: ONLY }, { action: "tab_close", index: 0 }]) {
      const r = await post(body);
      assert.equal(r.success, false, JSON.stringify(body));
      assert.equal(r.code, "last_tab", JSON.stringify(r));
      assert.equal(r.action, "ma-browser mode restart");
      assert.match(String(r.hint), /最后一个标签/);
    }
    assert.deepEqual(fake.calls.filter(([m]) => m === "Target.closeTarget"), [], "nothing was closed");
    assert.deepEqual(fake.targetIds(), [ONLY]);
  });

  it("with a second tab open, the same tab closes", async () => {
    assert.equal((await post({ action: "tab_new" })).success, true);
    const r = await post({ action: "tab_close", tabId: ONLY });
    assert.equal(r.success, true, JSON.stringify(r));
    assert.ok(!fake.targetIds().includes(ONLY));
    assert.equal(fake.targetIds().length, 1);
  });
});
