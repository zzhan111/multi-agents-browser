/**
 * The daemon must never be drivable from a web page: a page can always reach
 * 127.0.0.1, so browser-origin requests, DNS-rebound Host names and the old
 * token echo on /ping are all refused. Runs a real HttpServer against a fake
 * CDP endpoint, so no browser is needed.
 */

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { CdpConnection } from "../cdp-connection.js";
import { HttpServer } from "../http-server.js";
import { TabStateManager } from "../tab-state.js";

type Json = Record<string, unknown>;
const TOKEN = "test-token-0123456789abcdef";

function startFakeCdp(): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server: Server = createServer((_req, res) => {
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
        if (msg.method === "Target.getTargets") {
          return reply({ targetInfos: [{ targetId: "T1", type: "page", title: "t", url: "https://example.com/" }] });
        }
        if (msg.method === "Target.attachToTarget") return reply({ sessionId: "S1" });
        if (msg.method === "Runtime.evaluate") return reply({ result: { type: "string", value: "ok" } });
        if (msg.method === "Network.getResponseBody") return reply({ body: "PRIVATE_RESPONSE_BODY_MARKER", base64Encoded: false });
        return reply({});
      });
    });
    server.listen(0, "127.0.0.1", () => resolve({
      port: (server.address() as AddressInfo).port,
      close: async () => {
        for (const c of wss.clients) c.terminate();
        await new Promise<void>((r) => wss.close(() => r()));
        server.closeAllConnections?.();
        await new Promise<void>((r) => server.close(() => r()));
      },
    }));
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

describe("daemon HTTP refuses web pages", () => {
  let fake: { port: number; close: () => Promise<void> };
  let cdp: CdpConnection;
  let tabs: TabStateManager;
  let http: HttpServer;
  let port: number;

  /** node:http, not fetch: fetch cannot set Host, and we need exact headers. */
  const call = (method: string, path: string, headers: Record<string, string>, body?: string | Buffer) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, method, path, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString() }));
      });
      req.on("error", reject);
      req.end(body);
    });
  const auth = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };

  before(async () => {
    fake = await startFakeCdp();
    tabs = new TabStateManager();
    cdp = new CdpConnection("127.0.0.1", fake.port, tabs);
    await cdp.connect();
    port = await freePort();
    http = new HttpServer({ host: "127.0.0.1", port, cdp, token: TOKEN });
    await http.start();
  });

  after(async () => {
    await http.stop();
    cdp.disconnect();
    await fake.close();
  });

  it("GET /ping with a web Origin is 403 and carries no token", async () => {
    const res = await call("GET", "/ping", { Origin: "http://evil.example" });
    assert.equal(res.status, 403);
    assert.ok(!res.text.includes(TOKEN));
  });

  it("POST /command with a web Origin is 403 even with a valid token", async () => {
    const res = await call("POST", "/command", { ...auth, Origin: "http://localhost:3000" },
      JSON.stringify({ id: "1", action: "tab_list" }));
    assert.equal(res.status, 403);
    assert.ok(!res.text.includes("example.com"), "no tab data leaks");
  });

  it("a rebound Host name is 403 (DNS rebinding)", async () => {
    const res = await call("GET", "/status", { ...auth, Host: `evil.example:${port}` });
    assert.equal(res.status, 403);
    assert.ok(!res.text.includes(TOKEN));
  });

  it("CLI-style requests (no Origin, loopback Host) still work; /ping never echoes the token", async () => {
    const ping = await call("GET", "/ping", {});
    assert.equal(ping.status, 200);
    assert.ok(!ping.text.includes(TOKEN));
    assert.equal((await call("GET", "/status", { ...auth, Host: `localhost:${port}` })).status, 200);
    const cmd = await call("POST", "/command", auth, JSON.stringify({ id: "2", action: "tab_list" }));
    assert.equal(cmd.status, 200);
    assert.equal((JSON.parse(cmd.text) as Json).success, true);
    assert.equal((await call("GET", "/status", { Host: `127.0.0.1:${port}` })).status, 401, "token still required");
  });

  it("answers no CORS preflight", async () => {
    const res = await call("OPTIONS", "/command", { Origin: "http://evil.example", "Access-Control-Request-Method": "POST" });
    assert.equal(res.status, 403);
  });

  it("a 9 MiB body is rejected with 413", async () => {
    const big = Buffer.alloc(9 * 1024 * 1024, 0x20);
    const res = await call("POST", "/command", { ...auth, "Content-Length": String(big.length) }, big);
    assert.equal(res.status, 413);
  });

  it("a no-eval session is refused eval with instructions to enable it", async () => {
    const res = await call("POST", "/command", { ...auth, "X-BB-Session": "mcp-x", "X-BB-Session-Scope": "no-eval" },
      JSON.stringify({ id: "3", action: "eval", script: "1" }));
    const json = JSON.parse(res.text) as Json;
    assert.equal(json.success, false);
    assert.match(String(json.hint), /BB_SESSION_SCOPE=full/);
  });

  it("snapshot-like page reads are marked untrusted", async () => {
    const res = await call("POST", "/command", { ...auth, "X-BB-Session": "reader" },
      JSON.stringify({ id: "4", action: "eval", tabId: "T1", script: "document.title" }));
    const data = (JSON.parse(res.text) as Json).data as Json;
    assert.match(String(data.untrusted), /不可信页面内容/);
  });

  it("network bodies reach only the owning session, and only with --with-body", async () => {
    const tab = tabs.getTab("T1");
    assert.ok(tab, "fake page is tracked");
    tab.openedBy = "owner";
    tab.addNetworkRequest("R1", {
      url: "https://example.com/login", method: "POST", type: "XHR", timestamp: 1,
      requestHeaders: { Cookie: "sid=SECRET" }, requestBody: '{"password":"PRIVATE_REQUEST_BODY_MARKER"}',
    });
    const net = async (session: string, withBody: boolean) => {
      const res = await call("POST", "/command", { ...auth, "X-BB-Session": session },
        JSON.stringify({ id: "n", action: "network", networkCommand: "requests", tabId: tab.shortId, ...(withBody ? { withBody: true } : {}) }));
      return JSON.parse(res.text) as Json;
    };
    const bodyFields = ["requestBody", "responseBody", "responseBodyBase64", "bodyError"];

    // The owner fetches bodies first, so a shared-buffer cache would now hold them.
    const own = await net("owner", true);
    const ownItem = ((own.data as Json).networkRequests as Json[])[0];
    assert.match(String(ownItem.requestBody), /PRIVATE_REQUEST_BODY_MARKER/);
    assert.equal(ownItem.responseBody, "PRIVATE_RESPONSE_BODY_MARKER");
    assert.equal((ownItem.requestHeaders as Json).Cookie, "[redacted]");

    assert.equal((await net("intruder", true)).success, false, "--with-body on someone else's tab is refused");
    for (const [session, label] of [["intruder", "another session"], ["owner", "the owner without --with-body"]]) {
      const res = await net(session, false);
      assert.equal(res.success, true);
      const text = JSON.stringify(res);
      assert.ok(!text.includes("PRIVATE_"), `${label} must not see bodies: ${text}`);
      const item = ((res.data as Json).networkRequests as Json[])[0];
      for (const f of bodyFields) assert.ok(!(f in item), `${label} gets no ${f}`);
    }
  });
});
