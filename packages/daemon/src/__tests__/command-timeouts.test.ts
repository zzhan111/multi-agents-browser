/**
 * Issue #30: command timeouts are classified (cdp / dispatch / queue), slow
 * but healthy commands within their budget succeed, and /status `health`
 * reflects a half-dead daemon. Runs a real HttpServer + CdpConnection against
 * a fake CDP endpoint, so no browser is needed.
 */

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { CdpConnection } from "../cdp-connection.js";
import { HttpServer } from "../http-server.js";
import { TabStateManager } from "../tab-state.js";

type Json = Record<string, unknown>;

/**
 * Fake browser: answers everything, except Runtime.evaluate("hang") never and
 * "slow" after 1.2s. A `document.querySelector` resolves to a single-file
 * <input type=file> whose DOM.setFileInputFiles never answers (upload, #32).
 */
/** Every Runtime.evaluate expression the fake browser received, in order. */
const evaluated: string[] = [];

function startFakeCdp(): Promise<{ server: Server; port: number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const { port } = server.address() as AddressInfo;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ Browser: "Chrome/130.0.0.0", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/x` }));
    });
    const wss = new WebSocketServer({ server });
    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as Json;
        const reply = (result: Json) =>
          ws.send(JSON.stringify({ id: msg.id, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}), result }));
        switch (msg.method) {
          case "Target.getTargets":
            return reply({ targetInfos: [{ targetId: "T1", type: "page", title: "t", url: "https://example.com/" }] });
          case "Target.attachToTarget":
            return reply({ sessionId: "S1" });
          case "Runtime.evaluate": {
            const expr = (msg.params as Json).expression;
            if (typeof expr === "string") evaluated.push(expr);
            if (expr === "hang") return;
            if (typeof expr === "string" && expr.startsWith("document.querySelector(")) {
              return reply({ result: { type: "object", subtype: "node", objectId: "file-input" } });
            }
            if (expr === "slow") {
              setTimeout(() => reply({ result: { type: "string", value: "slow-ok" } }), 1200);
              return;
            }
            return reply({ result: { type: "string", value: "ok" } });
          }
          case "Runtime.callFunctionOn":
            return (msg.params as Json).returnByValue
              ? reply({ result: { type: "object", value: { multiple: false, accept: "", disabled: false } } })
              : reply({ result: { type: "object", subtype: "node", objectId: "file-input" } });
          case "DOM.setFileInputFiles":
            return;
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
    server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as AddressInfo).port, close }));
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

describe("command timeouts + health (issue #30)", () => {
  let fake: { server: Server; port: number; close: () => Promise<void> };
  let cdp: CdpConnection;
  let http: HttpServer;
  let port: number;

  const call = async (method: "GET" | "POST", path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: (await res.json()) as Json };
  };

  before(async () => {
    fake = await startFakeCdp();
    cdp = new CdpConnection("127.0.0.1", fake.port, new TabStateManager());
    await cdp.connect();
    port = await freePort();
    http = new HttpServer({ host: "127.0.0.1", port, cdp });
    await http.start();
  });

  after(async () => {
    await http.stop();
    cdp.disconnect();
    await fake.close();
  });

  it("a healthy command succeeds and health is ok", async () => {
    const { status, json } = await call("POST", "/command", { id: "1", action: "eval", tabId: "T1", script: "fast" });
    assert.equal(status, 200);
    assert.equal(json.success, true);
    const st = await call("GET", "/status");
    const health = st.json.health as Json;
    assert.equal(health.state, "ok");
    assert.equal(typeof health.lastSuccessAt, "number");
  });

  it("a slow command within its budget is not killed", async () => {
    const { status, json } = await call("POST", "/command", { id: "2", action: "eval", tabId: "T1", script: "slow", timeoutMs: 3000 });
    assert.equal(status, 200);
    assert.equal(json.success, true);
  });

  it("a CDP call the browser never answers times out as kind=cdp with the method", async () => {
    const t0 = Date.now();
    const { status, json } = await call("POST", "/command", { id: "3", action: "eval", tabId: "T1", script: "hang", timeoutMs: 1000 });
    assert.equal(status, 504);
    assert.equal(json.success, false);
    const timeout = json.timeout as Json;
    assert.equal(timeout.kind, "cdp");
    assert.equal(timeout.cdpMethod, "Runtime.evaluate");
    assert.equal(timeout.budgetMs, 1000);
    assert.match(String(json.error), /timed out after 1s \[cdp\]/);
    assert.ok(Date.now() - t0 < 3000, "answered at the budget, not later");

    const health = (await call("GET", "/status")).json.health as Json;
    assert.equal(health.state, "degraded");
    assert.equal(health.consecutiveTimeouts, 1);
    // The timeout cancelled the command: its hung CDP call was dropped, so
    // nothing is left running behind the caller's back.
    assert.equal(health.orphanedCommands, 0);
    assert.equal((health.cdpPending as Json | undefined)?.count ?? 0, 0);
    assert.equal(((health.timeouts as Json).cdp), 1);
    assert.ok(typeof health.hint === "string" && health.hint.length > 0);
  });

  it("daemon-side stalls time out as kind=dispatch", async () => {
    const { status, json } = await call("POST", "/command", { id: "4", action: "wait", tabId: "T1", ms: 2500, timeoutMs: 1000 });
    assert.equal(status, 504);
    assert.equal((json.timeout as Json).kind, "dispatch");
  });

  it("repeated timeouts mark the daemon stalled; a success resets the streak", async () => {
    // The earlier hung eval was cancelled at its timeout, so it no longer
    // holds the tab's serial queue: this one reaches the browser itself.
    const next = await call("POST", "/command", { id: "5", action: "eval", tabId: "T1", script: "hang", timeoutMs: 1000 });
    assert.equal((next.json.timeout as Json).kind, "cdp");
    assert.doesNotMatch(String(next.json.error), /queued behind/);
    assert.match(String(next.json.error), /will not run afterwards/);
    let health = (await call("GET", "/status")).json.health as Json;
    assert.equal(health.state, "stalled");
    assert.equal(health.consecutiveTimeouts, 3);
    assert.equal(((health.lastError as Json).timeout as Json).kind, "cdp");

    const list = await call("POST", "/command", { id: "6", action: "tab_list" });
    assert.equal(list.json.success, true);
    health = (await call("GET", "/status")).json.health as Json;
    assert.equal(health.consecutiveTimeouts, 0);
    // No cancelled command is still running in the background.
    assert.equal(health.orphanedCommands, 0);
    assert.equal(health.state, "ok");
  });
});

// Separate daemon: the hung evals above leave that tab's serial queue blocked.
describe("upload under the per-action budget (issues #30 + #32)", () => {
  let fake: { server: Server; port: number; close: () => Promise<void> };
  let cdp: CdpConnection;
  let http: HttpServer;
  let port: number;
  let dir: string;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "ma-upload-timeout-"));
    fake = await startFakeCdp();
    cdp = new CdpConnection("127.0.0.1", fake.port, new TabStateManager());
    await cdp.connect();
    port = await freePort();
    http = new HttpServer({ host: "127.0.0.1", port, cdp });
    await http.start();
  });

  after(async () => {
    await http.stop();
    cdp.disconnect();
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // Budget > 15 s on purpose: upload used to cut itself off at 15 s with a
  // plain error, hiding the hang from the classifier and from health.
  it("a hung DOM.setFileInputFiles is a kind=cdp timeout counted in health", { timeout: 30_000 }, async () => {
    const file = join(dir, "a.txt");
    writeFileSync(file, "x");
    const res = await fetch(`http://127.0.0.1:${port}/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "u1", action: "upload", tabId: "T1", selector: "input[type=file]", files: [file], timeoutMs: 16_000 }),
    });
    const json = (await res.json()) as Json;
    assert.equal(res.status, 504);
    assert.equal((json.timeout as Json).kind, "cdp");
    assert.equal((json.timeout as Json).cdpMethod, "DOM.setFileInputFiles");
    assert.match(String(json.hint), /BB_COMMAND_TIMEOUT_UPLOAD_MS/, "the hint says which budget to raise");

    const health = ((await (await fetch(`http://127.0.0.1:${port}/status`)).json()) as Json).health as Json;
    assert.equal(health.consecutiveTimeouts, 1);
    assert.equal((health.timeouts as Json).cdp, 1);
  });
});

// Batch 2 item 1: a command that timed out while queued behind another one on
// the same tab must never reach the browser afterwards.
describe("a timed-out command is cancelled, not run later", () => {
  let fake: { server: Server; port: number; close: () => Promise<void> };
  let cdp: CdpConnection;
  let http: HttpServer;
  let port: number;

  before(async () => {
    fake = await startFakeCdp();
    cdp = new CdpConnection("127.0.0.1", fake.port, new TabStateManager());
    await cdp.connect();
    port = await freePort();
    http = new HttpServer({ host: "127.0.0.1", port, cdp });
    await http.start();
  });

  after(async () => {
    await http.stop();
    cdp.disconnect();
    await fake.close();
  });

  const send = (session: string, body: Json) => fetch(`http://127.0.0.1:${port}/command`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-BB-Session": session },
    body: JSON.stringify(body),
  }).then(async (res) => ({ status: res.status, json: (await res.json()) as Json }));

  it("drops the queued command from the tab queue at its timeout", async () => {
    // "slow" holds the tab for 1.2 s; the second command gives up after 1 s.
    const blocker = send("a", { id: "b", action: "eval", tabId: "T1", script: "slow", timeoutMs: 5000 });
    await new Promise((r) => setTimeout(r, 50));
    const queued = await send("b", { id: "q", action: "eval", tabId: "T1", script: "queued-marker", timeoutMs: 1000 });
    assert.equal(queued.status, 504);
    assert.equal((await blocker).json.success, true);
    await new Promise((r) => setTimeout(r, 500));
    assert.ok(!evaluated.includes("queued-marker"), "the timed-out command never reached the browser");
    assert.match(String(queued.json.error), /will not run afterwards/);

    const health = ((await (await fetch(`http://127.0.0.1:${port}/status`)).json()) as Json).health as Json;
    assert.equal(health.orphanedCommands, 0);
    assert.deepEqual(health.inflight, []);
    // The tab is free: the next command runs at once.
    const t0 = Date.now();
    assert.equal((await send("b", { id: "n", action: "eval", tabId: "T1", script: "fast" })).json.success, true);
    assert.ok(Date.now() - t0 < 1000);
  });
});
