// Shared harness for the session/tab e2e checks (scripts/e2e-18..20-*.mjs):
// an isolated Chromium + --strict-cdp daemon + BB_BROWSER_HOME, a fixture
// site, and a CLI runner whose session comes only from the env it is given.
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { seedNewProfileLocalState } from "../../packages/shared/src/chrome-local-state.mjs";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Picked below Linux's ephemeral range (32768+), so Chrome's outgoing sockets
// cannot take a port between our pick and the daemon's bind (EADDRINUSE flake).
export const freePort = async () => {
  for (;;) {
    const port = 20000 + Math.floor(Math.random() * 12000);
    const ok = await new Promise((r) => { const srv = createServer().once("error", () => r(false)).listen(port, "127.0.0.1", () => srv.close(() => r(true))); });
    if (ok) return port;
  }
};
const CHROMIUM = process.env.CHROMIUM ?? "/usr/lib/chromium/chromium";
// Host session variables are stripped so only what a check passes in counts.
const HOST_VARS = ["BB_SESSION_ID", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "PI_SESSION_ID", "AMP_CURRENT_THREAD_ID", "AMP_THREAD_ID"];
// No test daemon may take the desktop's display variables from the real user manager.
const baseEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !HOST_VARS.includes(k))), MA_BROWSER_SYSTEMCTL: process.env.MA_BROWSER_SYSTEMCTL ?? "/bin/false" };

export async function startHarness({ daemonEnv = {}, headed = false, browserArgs = [] } = {}) {
  const dist = resolve(process.argv[2] ?? "dist");
  const home = mkdtempSync(join(tmpdir(), "ma-e2e-s-"));
  const cdpPort = await freePort();
  const httpPort = await freePort();
  const children = new Set();

  const site = createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    // A page whose renderer stops answering for good shortly after load.
    if (req.url === "/hang") return void res.end(`<title>hang</title><p>about to hang</p><script>setTimeout(() => { for (;;) {} }, 500)</script>`);
    // A page that hangs for good only when asked (window.__startHang()).
    if (req.url === "/hang-on-demand") return void res.end(`<title>hang-on-demand</title><script>window.__startHang = () => setTimeout(() => { for (;;) {} }, 0)</script>`);
    // A page that loops forever while it loads.
    if (req.url === "/loop-on-load") return void res.end(`<title>loop-on-load</title><script>while (true) {}</script>`);
    // A page whose head arrives first (readyState "loading"), then 150 ms later a script that loops forever.
    if (req.url === "/chunk-loop") { res.write(`<!doctype html><html><head><title>chunk-loop</title>`); return void setTimeout(() => res.end(`<script>while(true){}</script></head><body>never</body></html>`), 150); }
    // A page that runs a 7 s sync script while it loads, then finishes normally.
    if (req.url === "/heavy-7s") return void res.end(`<title>heavy</title><script>{ const t = Date.now(); while (Date.now() - t < 7000) {} }</script><p>done</p>`);
    // A page whose own script holds its main thread for 8 s when #block is clicked.
    if (req.url === "/blocker") return void res.end(`<title>blocker</title><button id="block" onclick="const t = Date.now(); while (Date.now() - t < 8000) {}">Block</button><button id="count" onclick="window.clicks=(window.clicks||0)+1">Count</button>`);
    // File inputs: one image-only single-file input, and an element that is not one.
    if (req.url === "/upload") return void res.end(`<title>upload</title><input id="one" type="file" accept="image/*"><div id="notfile">drop here</div>`);
    res.end(`<title>${req.url}</title><button id="go" onclick="window.clicks=(window.clicks||0)+1">Go</button>`);
  });
  await new Promise((r) => site.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${site.address().port}`;

  async function startBrowser(port, profile) {
    seedNewProfileLocalState(profile);
    const proc = spawn(CHROMIUM, [...(headed ? [] : ["--headless=new"]), ...browserArgs, `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-breakpad", "--disable-crash-reporter", "--disable-features=SpareRendererForSitePerProcess", "about:blank"], { stdio: ["ignore", "ignore", openSync(join(home, "chromium.log"), "a")] });
    children.add(proc);
    for (let i = 0; i < 100; i++) { try { await fetch(`http://127.0.0.1:${port}/json/version`); return proc; } catch { await sleep(100); } }
    throw new Error("Chromium did not expose CDP");
  }
  const stopped = (child) => new Promise((r) => { if (child.exitCode !== null || child.signalCode !== null) r(); else { child.once("exit", r); child.kill(); } });

  async function status() {
    const { token } = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8"));
    return (await fetch(`http://127.0.0.1:${httpPort}/status`, { headers: { authorization: `Bearer ${token}` } })).json();
  }
  let daemon;
  async function startDaemon(env = daemonEnv) {
    rmSync(join(home, "daemon.json"), { force: true });
    daemon = spawn(process.execPath, [join(dist, "daemon.js"), "--port", String(httpPort), "--cdp-port", String(cdpPort), "--strict-cdp"], { env: { ...baseEnv, BB_BROWSER_HOME: home, ...env }, stdio: "ignore" });
    children.add(daemon);
    for (let i = 0; i < 100; i++) {
      try { if ((await status()).cdpConnected) return; } catch { /* not up yet */ }
      await sleep(200);
    }
    throw new Error(`daemon did not become ready (exit ${daemon.exitCode})`);
  }
  async function stopDaemon() { if (daemon) await stopped(daemon); }

  /** Run the CLI with exactly `env` as the caller's session environment. */
  function cli(env, args, { allowFailure = false } = {}) {
    return new Promise((resolveP, reject) => {
      execFile(process.execPath, [join(dist, "cli.js"), ...args, "--json"], {
        env: { ...baseEnv, BB_BROWSER_HOME: home, BB_BROWSER_CDP_URL: `http://127.0.0.1:${cdpPort}`, ...env },
        timeout: 60000,
      }, (error, stdout) => {
        let json;
        try { json = JSON.parse(stdout); } catch { return reject(new Error(`${args.join(" ")}: ${stdout || error?.message}`)); }
        if (json.success === false && !allowFailure) return reject(new Error(`${args.join(" ")}: ${json.error}`));
        resolveP(json);
      });
    });
  }
  const daemonLog = () => { try { return readFileSync(join(home, "logs", "daemon.log"), "utf8"); } catch { return ""; } };

  const results = [];
  // E2E_ONLY=<regex> runs just the matching checks.
  async function check(name, fn) {
    if (process.env.E2E_ONLY && !new RegExp(process.env.E2E_ONLY).test(name)) return results.push(`SKIP ${name}`);
    if (process.env.E2E_SKIP && new RegExp(process.env.E2E_SKIP).test(name)) return results.push(`SKIP ${name} (E2E_SKIP)`);
    const t = performance.now();
    await fn();
    results.push(`PASS ${name} (${Math.round(performance.now() - t)}ms)`);
  }
  async function run(main) {
    try {
      await startBrowser(cdpPort, join(home, "browser", "profile"));
      await startDaemon();
      await main();
      console.log(results.join("\n"));
    } catch (error) {
      console.log(results.join("\n"));
      console.error(`FAIL ${error.message}`);
      console.error(daemonLog().split("\n").slice(-15).join("\n"));
      process.exitCode = 1;
    } finally {
      for (const child of children) await stopped(child);
      site.close();
      await sleep(300);
      rmSync(home, { recursive: true, force: true });
    }
  }

  return { dist, home, baseEnv, cdpPort, httpPort, origin, cli, status, startDaemon, stopDaemon, startBrowser, stopped, daemonLog, check, run };
}
