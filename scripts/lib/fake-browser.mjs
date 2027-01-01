// A stand-in for the managed browser, for scripts/e2e-b8-restart-behavior.mjs: the daemon
// launches it through MA_BROWSER_EXECUTABLE (browser-launcher runs a .mjs with node) exactly
// as it launches Chromium, and it answers the CDP the daemon uses: targets, sessions, and the
// tab-group extension's snapshot and reconcile (one window, no groups).
//
// It appends one JSON line per event to $FAKE_BROWSER_LOG: {"event":"started"|"ended","pid",
// "port","at"(ms),"how"}. "ended" is written before it exits on Browser.close or on SIGTERM,
// SIGINT, SIGHUP or SIGBREAK; an end it cannot catch (SIGKILL, TerminateProcess) leaves no
// line, and the test sees that from the process being gone.
// FAKE_BROWSER_EXTENSION=0 makes Extensions.loadUnpacked fail, so no snapshot can be taken.
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const { WebSocketServer } = createRequire(fileURLToPath(new URL("../../packages/daemon/package.json", import.meta.url)))("ws");
const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const port = Number(arg("remote-debugging-port"));
const headless = process.argv.some((a) => a.startsWith("--headless"));
const product = `${headless ? "HeadlessChrome" : "Chrome"}/158.0.0.0`;
const EXTENSION_WORKER = "chrome-extension://fakeext/sw.js";
const log = (event, extra = {}) => {
  if (process.env.FAKE_BROWSER_LOG) appendFileSync(process.env.FAKE_BROWSER_LOG, JSON.stringify({ event, pid: process.pid, port, at: Date.now(), ...extra }) + "\n");
};

let seq = 1;
const targets = [{ targetId: `FAKE${process.pid}P${seq++}`, type: "page", title: "start", url: "about:blank" }];
const pages = () => targets.filter((t) => t.type === "page");
const sockets = new Set();
const broadcast = (msg) => { for (const ws of sockets) ws.send(JSON.stringify(msg)); };
const info = (t) => ({ ...t, attached: false, browserContextId: "FAKECTX" });
const create = (url) => {
  const t = { targetId: `FAKE${process.pid}P${seq++}`, type: "page", title: url, url };
  targets.push(t);
  broadcast({ method: "Target.targetCreated", params: { targetInfo: info(t) } });
  return t.targetId;
};
const remove = (t) => {
  targets.splice(targets.indexOf(t), 1);
  broadcast({ method: "Target.targetDestroyed", params: { targetId: t.targetId } });
};
const extensionCall = (method, args) => {
  if (method === "snapshot") {
    return { windows: [{ type: "normal", state: "normal", focused: true, tabs: pages().map((t) => ({ url: t.url, title: t.title, pinned: false, active: false, group: null, targetId: t.targetId })) }], groups: [] };
  }
  if (method === "reconcile") {
    const taken = new Set();
    const ids = args[0].windows.map((w) => w.tabs.map((st) => {
      const id = pages().find((t) => !taken.has(t.targetId) && t.url === st.url)?.targetId ?? create(st.url);
      taken.add(id);
      return id;
    }));
    const extra = pages().filter((t) => !taken.has(t.targetId));
    for (const t of extra) remove(t);
    return { targets: ids, created: 0, closed: extra.length, windowsCreated: 0, grouped: 0, ungrouped: 0, moved: 0 };
  }
  return { groupId: 1, reused: false };
};

let ending = false;
function end(how) {
  if (ending) return;
  ending = true;
  log("ended", { how });
  setTimeout(() => process.exit(0), 50);
}
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP", "SIGBREAK"]) process.on(signal, () => end(signal));
process.stderr.on("error", () => {});

const server = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url?.startsWith("/json/version")) {
    return res.end(JSON.stringify({ Browser: product, "Protocol-Version": "1.3", "User-Agent": `Mozilla/5.0 ${product}`, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/fake${process.pid}` }));
  }
  if (req.url === "/json" || req.url?.startsWith("/json/list")) {
    return res.end(JSON.stringify(pages().map((t) => ({ id: t.targetId, type: t.type, title: t.title, url: t.url, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${t.targetId}` }))));
  }
  res.statusCode = 404;
  res.end("{}");
});
const sessions = new Map();
new WebSocketServer({ server }).on("connection", (ws) => {
  sockets.add(ws);
  ws.on("close", () => sockets.delete(ws));
  ws.on("message", (raw) => {
    const msg = JSON.parse(String(raw));
    const params = msg.params ?? {};
    const reply = (result) => ws.send(JSON.stringify({ id: msg.id, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}), result }));
    const fail = (message) => ws.send(JSON.stringify({ id: msg.id, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}), error: { code: -32000, message } }));
    switch (msg.method) {
      case "Browser.getVersion":
        return reply({ protocolVersion: "1.3", product, userAgent: `Mozilla/5.0 ${product}`, jsVersion: "13" });
      case "Target.getTargets":
        return reply({ targetInfos: targets.map(info) });
      case "Target.attachToTarget": {
        if (!targets.some((t) => t.targetId === params.targetId)) return fail("No target with given id found");
        const sessionId = `S${seq++}`;
        sessions.set(sessionId, params.targetId);
        return reply({ sessionId });
      }
      case "Target.createTarget":
        return reply({ targetId: create(String(params.url ?? "about:blank")) });
      case "Target.closeTarget": {
        const t = targets.find((x) => x.targetId === params.targetId);
        if (t) remove(t);
        return reply({ success: Boolean(t) });
      }
      case "Extensions.loadUnpacked":
        if (process.env.FAKE_BROWSER_EXTENSION === "0") return fail("Method not available.");
        if (!targets.some((t) => t.url === EXTENSION_WORKER)) targets.push({ targetId: `FAKE${process.pid}SW`, type: "service_worker", title: "sw", url: EXTENSION_WORKER });
        return reply({ id: "fakeext" });
      case "Runtime.evaluate": {
        const target = targets.find((t) => t.targetId === sessions.get(msg.sessionId));
        const call = target?.url === EXTENSION_WORKER ? /maTabGroups\["(\w+)"\]\(\.\.\.(.*)\);\n/s.exec(String(params.expression)) : null;
        if (call) return reply({ result: { type: "object", value: extensionCall(call[1], JSON.parse(call[2])) } });
        return reply({ result: { type: "string", value: params.expression === "location.href" ? target?.url : "" } });
      }
      case "Browser.close":
        reply({});
        for (const t of [...targets]) remove(t);
        return end("Browser.close");
      default:
        return reply({});
    }
  });
});
server.listen(port, "127.0.0.1", () => {
  log("started", { headless });
  process.stderr.write(`\nDevTools listening on ws://127.0.0.1:${port}/devtools/browser/fake${process.pid}\n`);
});
