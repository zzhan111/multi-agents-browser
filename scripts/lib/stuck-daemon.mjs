// A daemon that is asked to stop and does not, for scripts/e2e-b8-restart-behavior.mjs: it
// writes $BB_BROWSER_HOME/daemon.json as the real daemon does, says it runs on GET /status (with
// its pid) and keeps its port. STUCK_DAEMON_SHUTDOWN says how it answers POST /shutdown:
//   200        200 {"ok":true} (the default)
//   500        HTTP 500
//   drop       closes the connection without an answer
//   hang       never answers (the client gives up after 5 s)
//   drop-exit  closes the connection and exits: it did stop
//   close-stay closes the connection and its port, and keeps running
// `ma-browser daemon shutdown` must fail for all but drop-exit, which the deploy and install
// scripts then must not take as a stop.
// STUCK_DAEMON_PORT is the port it listens on (default: any free one). STUCK_DAEMON_JSON=missing
// writes no daemon.json, and =stale one that names a port nobody listens on. STUCK_DAEMON_STATUS is
// JSON merged into its GET /status answer, such as {"running":false} or {"commit":"<old sha>"}.
// Usage: BB_BROWSER_HOME=<dir> node scripts/lib/stuck-daemon.mjs   (prints "ready <port>")
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const home = process.env.BB_BROWSER_HOME;
if (!home) { console.error("stuck-daemon: BB_BROWSER_HOME is not set"); process.exit(1); }
const mode = process.env.STUCK_DAEMON_SHUTDOWN || "200";
let asked = 0;
const server = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.method === "POST" && req.url === "/shutdown") {
    asked++;
    if (mode === "500") { res.statusCode = 500; return void res.end(JSON.stringify({ error: "stuck" })); }
    if (mode === "drop") return void req.socket.destroy();
    if (mode === "drop-exit") { req.socket.destroy(); return void process.exit(0); }
    if (mode === "close-stay") { req.socket.destroy(); server.close(); return void setInterval(() => {}, 60_000); }
    if (mode === "hang") return;
    return void res.end(JSON.stringify({ ok: true }));
  }
  res.end(JSON.stringify({ running: true, pid: process.pid, cdpConnected: false, tabs: [], shutdownsAsked: asked, ...JSON.parse(process.env.STUCK_DAEMON_STATUS || "{}") }, null, 2));
});
const json = process.env.STUCK_DAEMON_JSON;
/** A port nothing listens on: one the system gave out and took back. */
const freePort = () => new Promise((r) => { const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => r(port)); }); });
server.listen(Number(process.env.STUCK_DAEMON_PORT) || 0, "127.0.0.1", async () => {
  const { port } = server.address();
  if (json !== "missing") {
    const named = json === "stale" ? await freePort() : port;
    writeFileSync(join(home, "daemon.json"), JSON.stringify({ pid: process.pid, host: "127.0.0.1", port: named, token: "stuck" }), { mode: 0o600 });
  }
  console.log(`ready ${port}`);
});
