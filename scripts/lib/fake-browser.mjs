// A stand-in for the managed browser, for scripts/e2e-b8-restart-behavior.mjs. The daemon
// launches it through MA_BROWSER_EXECUTABLE (browser-launcher runs a .mjs with node, or with
// MA_BROWSER_STANDIN_NODE: a node named chrome/chromium, so it shows under a browser's name)
// exactly as it launches Chromium. It answers the CDP the daemon uses, and keeps its windows,
// tabs and groups in scripts/lib/fake-chrome.mjs, Chrome's model. Extensions.loadUnpacked runs
// the real extension (<path>/sw.js) against that model, and Runtime.evaluate in the extension's
// worker runs the daemon's expression there, so snapshot and reconcile are the extension's own.
//
// It appends one JSON line per event to $FAKE_BROWSER_LOG, written before it goes on:
//   {"event":"started","pid","port","headless"}
//   {"event":"snapshot-seen","pid","file"}   a before-restart snapshot under $BB_BROWSER_HOME
//        it did not see at start, looked for on each CDP message and, synchronously, the moment
//        an end arrives; never once it is ending. A line before this browser's "ended" means
//        the file was on disk before anything ended it, which no clock or polling has to judge.
//   {"event":"ended","pid","how"}            Browser.close, a signal it can catch, or its last
//        window closing; an end it cannot catch (SIGKILL, TerminateProcess) leaves no line.
// FAKE_BROWSER_SEED: a JSON file {layout, groups} (fake-chrome setup()) the first browser of a
//   profile starts with; later ones start with one blank tab, as Chrome's startup window.
// FAKE_BROWSER_EXTENSION=0 makes Extensions.loadUnpacked fail, so no snapshot can be taken.
// GET /fake/layout returns what it shows, as fake-chrome's layout().
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { fakeChrome } from "./fake-chrome.mjs";

// Node names its main thread "node-MainThread"; take the browser's name back, so `pkill chromium` finds it.
if (process.platform === "linux" && !/^node(\.exe)?$/.test(basename(process.argv0))) {
  try { writeFileSync("/proc/self/comm", basename(process.argv0).slice(0, 15)); } catch {}
}
const { WebSocketServer } = createRequire(fileURLToPath(new URL("../../packages/daemon/package.json", import.meta.url)))("ws");
const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const port = Number(arg("remote-debugging-port"));
const profile = arg("user-data-dir");
const headless = process.argv.some((a) => a.startsWith("--headless"));
const product = `${headless ? "HeadlessChrome" : "Chrome"}/158.0.0.0`;
const EXTENSION_ID = "fakeext";
const WORKER_ID = `F${process.pid}SW`;
const log = (event, extra = {}) => {
  if (process.env.FAKE_BROWSER_LOG) appendFileSync(process.env.FAKE_BROWSER_LOG, JSON.stringify({ event, pid: process.pid, port, at: Date.now(), ...extra }) + "\n");
};

// Before-restart snapshots written while this browser runs.
const backups = join(process.env.BB_BROWSER_HOME ?? "", "backups");
const snapshotFiles = () => {
  if (!process.env.BB_BROWSER_HOME || !existsSync(backups)) return [];
  return readdirSync(backups, { withFileTypes: true }).filter((d) => d.isDirectory())
    .flatMap((d) => readdirSync(join(backups, d.name)).filter((f) => f.endsWith("-before-restart.json")).map((f) => join(backups, d.name, f)));
};
const known = new Set(snapshotFiles());
let ending = false;
const lookForSnapshots = () => {
  if (ending) return;
  for (const file of snapshotFiles()) if (!known.has(file)) { known.add(file); log("snapshot-seen", { file }); }
};

function end(how) {
  if (ending) return;
  lookForSnapshots();
  ending = true;
  log("ended", { how });
  setTimeout(() => process.exit(0), 50);
}
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP", "SIGBREAK"]) process.on(signal, () => end(signal));
process.stderr.on("error", () => {});

const sockets = new Set();
const broadcast = (msg) => { for (const ws of sockets) ws.send(JSON.stringify(msg)); };
const targetId = (id) => `F${process.pid}T${id}`;
const info = (t) => ({ targetId: targetId(t.id), type: "page", title: t.title, url: t.url, attached: false, browserContextId: "FAKECTX" });
const model = fakeChrome({
  targetId,
  onCreated: (t) => broadcast({ method: "Target.targetCreated", params: { targetInfo: info(t) } }),
  onRemoved: (t) => broadcast({ method: "Target.targetDestroyed", params: { targetId: targetId(t.id) } }),
  // Chrome ends when its last window closes.
  onLastWindowClosed: () => end("last window closed"),
});
const marker = profile && join(profile, "fake-browser-seeded");
if (process.env.FAKE_BROWSER_SEED && marker && !existsSync(marker)) {
  const { layout, groups } = JSON.parse(readFileSync(process.env.FAKE_BROWSER_SEED, "utf8"));
  model.setup(layout, groups);
  writeFileSync(marker, "");
} else model.setup([[["about:blank", null]]]);

let extension = null;
const worker = () => (extension ? [{ targetId: WORKER_ID, type: "service_worker", title: "sw", url: `chrome-extension://${EXTENSION_ID}/sw.js`, attached: false, browserContextId: "FAKECTX" }] : []);
const targets = () => [...model.tabs().map(info), ...worker()];
function loadExtension(dir) {
  const context = vm.createContext({ chrome: model.chrome, setTimeout, clearTimeout, console });
  vm.runInContext(readFileSync(join(dir, "sw.js"), "utf8"), context, { filename: join(dir, "sw.js") });
  extension = context;
}

const server = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url?.startsWith("/json/version")) {
    return res.end(JSON.stringify({ Browser: product, "Protocol-Version": "1.3", "User-Agent": `Mozilla/5.0 ${product}`, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/fake${process.pid}` }));
  }
  if (req.url === "/json" || req.url?.startsWith("/json/list")) {
    return res.end(JSON.stringify(targets().map((t) => ({ id: t.targetId, type: t.type, title: t.title, url: t.url, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${t.targetId}` }))));
  }
  if (req.url === "/fake/layout") return res.end(JSON.stringify(model.layout()));
  res.statusCode = 404;
  res.end("{}");
});
const sessions = new Map();
new WebSocketServer({ server }).on("connection", (ws) => {
  sockets.add(ws);
  ws.on("close", () => sockets.delete(ws));
  ws.on("message", async (raw) => {
    lookForSnapshots();
    // A browser that is closing answers nothing more, as Chrome after Browser.close: a reading
    // sent after the close (to check a snapshot against the browser) must not succeed.
    if (ending) return;
    const msg = JSON.parse(String(raw));
    const params = msg.params ?? {};
    const reply = (result) => ws.send(JSON.stringify({ id: msg.id, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}), result }));
    const fail = (message) => ws.send(JSON.stringify({ id: msg.id, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}), error: { code: -32000, message } }));
    const tabOf = (id) => model.tabs().find((t) => targetId(t.id) === id);
    switch (msg.method) {
      case "Browser.getVersion":
        return reply({ protocolVersion: "1.3", product, userAgent: `Mozilla/5.0 ${product}`, jsVersion: "13" });
      case "Target.getTargets":
        return reply({ targetInfos: targets() });
      case "Target.attachToTarget": {
        if (!targets().some((t) => t.targetId === params.targetId)) return fail("No target with given id found");
        const sessionId = `S${process.pid}-${sessions.size + 1}`;
        sessions.set(sessionId, params.targetId);
        return reply({ sessionId });
      }
      case "Target.createTarget":
        return reply({ targetId: targetId(model.createTab(String(params.url ?? "about:blank")).id) });
      case "Target.closeTarget": {
        const t = tabOf(params.targetId);
        reply({ success: Boolean(t) });
        if (t) model.removeTab(t.id);
        return;
      }
      case "Extensions.loadUnpacked":
        if (process.env.FAKE_BROWSER_EXTENSION === "0") return fail("Method not available.");
        try { loadExtension(String(params.path)); } catch (err) { return fail(`could not load the extension: ${err.message}`); }
        return reply({ id: EXTENSION_ID });
      case "Runtime.evaluate": {
        const target = sessions.get(msg.sessionId);
        if (target === WORKER_ID && extension) {
          try {
            const value = await vm.runInContext(String(params.expression), extension);
            return reply({ result: { type: "object", value: value === undefined ? undefined : JSON.parse(JSON.stringify(value)) } });
          } catch (err) {
            return reply({ result: { type: "object" }, exceptionDetails: { text: "Uncaught", exception: { description: String(err?.stack ?? err) } } });
          }
        }
        return reply({ result: { type: "string", value: params.expression === "location.href" ? tabOf(target)?.url : "" } });
      }
      case "Browser.close":
        end("Browser.close");
        reply({});
        for (const t of model.tabs()) broadcast({ method: "Target.targetDestroyed", params: { targetId: targetId(t.id) } });
        return;
      default:
        return reply({});
    }
  });
});
server.listen(port, "127.0.0.1", () => {
  log("started", { headless });
  process.stderr.write(`\nDevTools listening on ws://127.0.0.1:${port}/devtools/browser/fake${process.pid}\n`);
});
