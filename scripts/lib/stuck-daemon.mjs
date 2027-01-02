// A daemon that is asked to stop and never does, for scripts/e2e-b8-restart-behavior.mjs: it
// writes $BB_BROWSER_HOME/daemon.json as the real daemon does, says it runs on GET /status,
// answers POST /shutdown with 200 and keeps its port. `ma-browser daemon shutdown` then fails
// after its 10 s wait, which the deploy and install scripts must not take as a stop.
// Usage: BB_BROWSER_HOME=<dir> node scripts/lib/stuck-daemon.mjs   (prints "ready <port>")
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const home = process.env.BB_BROWSER_HOME;
if (!home) { console.error("stuck-daemon: BB_BROWSER_HOME is not set"); process.exit(1); }
let asked = 0;
const server = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.method === "POST" && req.url === "/shutdown") { asked++; return void res.end(JSON.stringify({ ok: true })); }
  res.end(JSON.stringify({ running: true, pid: process.pid, cdpConnected: false, tabs: [], shutdownsAsked: asked }));
});
server.listen(0, "127.0.0.1", () => {
  const { port } = server.address();
  writeFileSync(join(home, "daemon.json"), JSON.stringify({ pid: process.pid, host: "127.0.0.1", port, token: "stuck" }), { mode: 0o600 });
  console.log(`ready ${port}`);
});
