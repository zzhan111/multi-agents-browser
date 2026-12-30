/**
 * Saved attachments (attached-browsers.json) whose browser is offline at daemon
 * start must not crash the daemon (#51): they stay saved, retry in the
 * background, re-attach once the browser returns, and can be detached while
 * still offline.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import type { CdpAddress } from "@ma-browser/shared";
import { BrowserPool } from "../browser-pool.js";
import { CdpConnection } from "../cdp-connection.js";
import { StateStore } from "../state-store.js";
import { TabStateManager } from "../tab-state.js";

type Json = Record<string, unknown>;
const ATTACHED_FILE = "attached-browsers.json";

/** Minimal CDP browser with one page, listening on `port` (0 = any free port). */
function startFakeCdpBrowser(port = 0): Promise<{ port: number; close: () => Promise<void>; refuse: (on: boolean) => void }> {
  let refusing = false;
  return new Promise((resolve, reject) => {
    const server: Server = createServer((_req, res) => {
      if (refusing) { res.statusCode = 503; res.end(); return; }
      const { port: p } = server.address() as AddressInfo;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        Browser: "Chrome/132.0.0.0",
        "User-Agent": "Mozilla/5.0 Chrome/132.0.0.0",
        webSocketDebuggerUrl: `ws://127.0.0.1:${p}/devtools/browser/fake`,
      }));
    });
    const wss = new WebSocketServer({ server });
    let seq = 1;
    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as Json;
        const reply = (result: Json) =>
          ws.send(JSON.stringify({ id: msg.id, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}), result }));
        if (msg.method === "Target.getTargets") {
          return reply({ targetInfos: [{ targetId: "T_1", type: "page", title: "Tab 1", url: "https://example.com/" }] });
        }
        if (msg.method === "Target.attachToTarget") return reply({ sessionId: `S_${seq++}` });
        return reply({});
      });
    });
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      resolve({
        port: (server.address() as AddressInfo).port,
        refuse: (on) => { refusing = on; },
        close: () => new Promise((done) => {
          for (const c of wss.clients) c.terminate();
          wss.close(() => server.close(() => done()));
        }),
      });
    });
  });
}

/** A loopback port with nothing listening on it. */
async function closedPort(): Promise<number> {
  const b = await startFakeCdpBrowser();
  await b.close();
  return b.port;
}

async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 20));
  }
}

function setup(saved: CdpAddress[]) {
  const dir = mkdtempSync(join(tmpdir(), "ma-pool-restore-"));
  const store = new StateStore(dir);
  store.write(ATTACHED_FILE, saved);
  const main = new CdpConnection("127.0.0.1", 1, new TabStateManager());
  const pool = new BrowserPool(main, store, { retryDelay: () => 50 });
  const savedIds = () => (store.read<CdpAddress[]>(ATTACHED_FILE) ?? []).map((a) => String(a.port));
  return { dir, store, pool, savedIds };
}

describe("BrowserPool saved attachments (#51)", () => {
  it("keeps an offline saved browser, retries it, and attaches once it comes up", async () => {
    const port = await closedPort();
    const id = String(port);
    const { dir, pool, savedIds } = setup([{ host: "127.0.0.1", port }]);
    let browser: Awaited<ReturnType<typeof startFakeCdpBrowser>> | undefined;
    try {
      await pool.restoreAttachments(); // used to throw "this.scheduleRetry is not a function"
      assert.equal(pool.hasPendingRetry(id), true);
      assert.deepEqual(savedIds(), [id], "an offline saved browser stays saved");
      // #65: listed as offline, with when it is tried next and why the last try failed.
      const row = pool.info().find((b) => b.id === id);
      assert.deepEqual([row?.offline, row?.connected, row?.origin], [true, false, "attached"]);
      assert.ok(row?.nextRetryAt && Date.parse(row.nextRetryAt) >= Date.now() - 1000, row?.nextRetryAt);
      assert.match(row?.lastError ?? "", /Nothing is listening|ECONNREFUSED|not/i);

      browser = await startFakeCdpBrowser(port);
      await waitFor(() => pool.find(id)?.connected === true);
      assert.equal(pool.hasPendingRetry(id), false);
      assert.deepEqual(savedIds(), [id]);
      assert.deepEqual(pool.info().filter((b) => b.id === id).map((b) => [b.connected, b.offline]), [[true, undefined]], "back online, listed once");
    } finally {
      pool.disconnectAll();
      await browser?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("detaches an offline saved browser: forgets it and stops retrying", async () => {
    const port = await closedPort();
    const id = String(port);
    const { dir, pool, savedIds } = setup([{ host: "127.0.0.1", port }]);
    try {
      await pool.restoreAttachments();
      assert.equal(pool.info().some((b) => b.id === id && b.offline), true);
      assert.equal(pool.detach(id), id);
      assert.equal(pool.hasPendingRetry(id), false);
      assert.deepEqual(savedIds(), []);
      assert.equal(pool.info().some((b) => b.id === id), false, "gone from the list after detach");
      assert.throws(() => pool.detach(id), /not attached/);
    } finally {
      pool.disconnectAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists a new attach alongside saved ones, and detach removes it", async () => {
    const offline = await closedPort();
    const browser = await startFakeCdpBrowser();
    const { dir, pool, savedIds } = setup([{ host: "127.0.0.1", port: offline }]);
    try {
      await pool.restoreAttachments();
      await pool.attach({ host: "127.0.0.1", port: browser.port });
      assert.deepEqual(savedIds().sort(), [String(offline), String(browser.port)].sort());
      pool.detach(String(browser.port));
      assert.deepEqual(savedIds(), [String(offline)]);
    } finally {
      pool.disconnectAll();
      await browser.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an attached browser whose manual reconnect fails goes back to its background reconnect", async () => {
    const browser = await startFakeCdpBrowser();
    const id = String(browser.port);
    const { dir, pool } = setup([]);
    try {
      await pool.attach({ host: "127.0.0.1", port: browser.port });
      browser.refuse(true);
      assert.equal(await pool.reconnectAll(), 0);
      assert.equal(pool.find(id)?.connected, false);
      browser.refuse(false);
      await waitFor(() => pool.find(id)?.connected === true, 8000);
    } finally {
      pool.disconnectAll();
      await browser.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stops retrying after shutdown", async () => {
    const port = await closedPort();
    const id = String(port);
    const { dir, pool } = setup([{ host: "127.0.0.1", port }]);
    try {
      await pool.restoreAttachments();
      pool.disconnectAll();
      assert.equal(pool.hasPendingRetry(id), false);
      await pool.restoreAttachments();
      assert.equal(pool.hasPendingRetry(id), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
