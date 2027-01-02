// Shared harness for the session/tab e2e checks (scripts/e2e-18..20-*.mjs):
// an isolated Chromium + --strict-cdp daemon + BB_BROWSER_HOME, a fixture
// site, and a CLI runner whose session comes only from the env it is given.
import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { seedNewProfileLocalState } from "../../packages/shared/src/chrome-local-state.mjs";
import { endInJob, jobHolder, windowsProcesses } from "./win-job.mjs";

/** The longest Unix socket path (sun_path holds 108 bytes with its NUL). */
const SOCKET_PATH_MAX = 107;
/** What Chromium adds under TMPDIR for its singleton socket. */
const CHROMIUM_SOCKET = "/org.chromium.Chromium.XXXXXX/SingletonSocket";

/**
 * Chromium keeps its singleton socket under TMPDIR (org.chromium.Chromium.*) and leaves it
 * there when a signal ends it. Points TMPDIR, TMP and TEMP of this process, and so of every
 * browser and daemon it starts, at a directory of its own (<TMPDIR>/ma-t-XXXXXX), removed when
 * the process exits. On SIGINT, SIGTERM, SIGHUP or SIGBREAK it first ends every process of the
 * run (their environment or command line names the directory). A run started by another one
 * (e2e-all.mjs) uses its parent's directory. Throws when Chromium's socket path would not fit.
 */
export function useOwnTmpdir() {
  const parent = process.env.MA_E2E_TMPDIR;
  if (parent && resolve(tmpdir()) === resolve(parent)) return parent;
  const outer = tmpdir();
  const socket = `${outer}/ma-t-XXXXXX${CHROMIUM_SOCKET}`;
  if (process.platform !== "win32" && socket.length > SOCKET_PATH_MAX) {
    throw new Error(`TMPDIR is too long for Chromium (${outer.length} characters): its socket ${socket} would be ${socket.length} characters, over the ${SOCKET_PATH_MAX} a Unix socket path can hold ("Socket path too long"). Use a TMPDIR of at most ${outer.length - (socket.length - SOCKET_PATH_MAX)} characters, such as /tmp.`);
  }
  const dir = mkdtempSync(join(outer, "ma-t-"));
  const vars = { TMPDIR: dir, TMP: dir, TEMP: dir, MA_E2E_TMPDIR: dir };
  Object.assign(process.env, vars);
  // baseEnv was copied from process.env when this module loaded; the daemons take it.
  Object.assign(baseEnv, vars);
  const remove = () => removeTree(dir);
  process.on("exit", remove);
  for (const [signal, n] of [["SIGINT", 2], ["SIGTERM", 15], ["SIGHUP", 1], ["SIGBREAK", 21]]) {
    process.on(signal, () => {
      console.error(`\n${signal}: ending this run's processes and removing ${dir}`);
      endProcessesOf(dir);
      process.exit(128 + n);
    });
  }
  return dir;
}

/** Deletes `dir` and all in it, read-only entries too (install-linux.sh's skill copy), never following a link. */
export function removeTree(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); return; } catch {}
  const writable = (d) => {
    try { chmodSync(d, 0o700); } catch {}
    for (const f of readdirSync(d, { withFileTypes: true })) if (f.isDirectory()) writable(join(d, f.name));
  };
  try { writable(dir); } catch {}
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

/** Whether `pid` runs: a zombie nobody reaps (the test is PID 1 of its own namespace) has ended. */
export function alive(pid) {
  try { process.kill(pid, 0); } catch (e) { if (e.code !== "EPERM") return false; }
  try { return readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "")[0] !== "Z"; } catch { return true; }
}

/**
 * Ends, without waiting for the event loop, every other process of the run and returns
 * { ended, left }. Linux: each process whose environment or command line names `dir`, scanning
 * again after each round (a CLI may have started a daemon meanwhile). Windows: only the members
 * of the test's Job Object (scripts/lib/win-job.mjs), which proves each is the test's; a process
 * outside it that names `dir` is listed in `left` and never ended. Without a job, nothing is ended.
 */
export function endProcessesOf(dir) {
  if (process.platform === "win32") {
    const ended = [];
    for (let round = 0; round < 5; round++) {
      const r = endInJob(null);
      ended.push(...r.ended);
      if (!r.ended.length) break;
    }
    const left = processesNaming(dir).filter((pid) => pid !== jobHolder());
    if (ended.length || left.length) console.error(`cleanup: ended ${JSON.stringify(ended)} (members of the test's Job Object)${left.length ? `; left, outside it: ${JSON.stringify(left)}` : ""}`);
    return { ended, left };
  }
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const ended = [];
  for (let round = 0; round < 5; round++) {
    const pids = existsSync("/proc") ? processesWith([`TMPDIR=${dir}`, `MA_E2E_TMPDIR=${dir}`], dir) : [];
    if (!pids.length) break;
    for (const pid of pids) try { process.kill(pid, "SIGTERM"); } catch {}
    for (let i = 0; i < 30 && pids.some(alive); i++) Atomics.wait(wait, 0, 0, 100);
    for (const pid of pids.filter(alive)) try { process.kill(pid, "SIGKILL"); } catch {}
    ended.push(...pids);
  }
  return { ended, left: [] };
}

/** Pids (Linux) whose environment holds one of `vars` exactly, or whose command line names `text`. */
export function processesWith(vars, text = "") {
  const pids = [];
  for (const pid of readdirSync("/proc").filter((d) => /^\d+$/.test(d)).map(Number)) {
    if (pid === process.pid) continue;
    try {
      if (readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").some((kv) => vars.includes(kv)) || (text && readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(text))) pids.push(pid);
    } catch {}
  }
  return pids;
}

/**
 * Linux: whether the process group `pid` is this run's: its leader is `pid` and names `home` on its
 * command line, and every other member names `home` or descends from the leader; once the leader
 * has exited, every member left names `home`. Signal a group only when this is true: a pid from a
 * file may have passed to another process.
 */
export function ownGroup(pid, home) {
  if (process.platform !== "linux" || !(pid > 1)) return false;
  const procs = new Map();
  for (const e of readdirSync("/proc")) {
    if (!/^\d+$/.test(e)) continue;
    try {
      const stat = readFileSync(`/proc/${e}/stat`, "utf8").replace(/^.*\) /s, "").split(" ");
      procs.set(Number(e), { ppid: Number(stat[1]), pgid: Number(stat[2]), cmd: readFileSync(`/proc/${e}/cmdline`, "utf8") });
    } catch {}
  }
  const members = [...procs].filter(([, { pgid }]) => pgid === pid);
  const leader = procs.get(pid);
  // Once the leader has exited, what is left of the group is the run's only if all of it names home.
  if (!leader) return members.length > 0 && members.every(([, { cmd }]) => cmd.includes(home));
  if (leader.pgid !== pid || !leader.cmd.includes(home)) return false;
  // Chrome's zygote and crashpad helpers do not all name the profile: while the leader runs, a
  // member is the run's when it names home or descends from the leader.
  const descends = (p) => { for (let i = 0; i < 64 && p > 1; i++) { if (p === pid) return true; p = procs.get(p)?.ppid ?? 0; } return false; };
  return members.every(([p, { cmd }]) => cmd.includes(home) || descends(p));
}

/** Pids (Windows) of other processes whose command line names `dir`: to report, never to end. */
export function processesNaming(dir) {
  return windowsProcesses().filter((p) => p.pid !== process.pid && p.cmd.toLowerCase().includes(dir.toLowerCase())).map((p) => p.pid);
}

const GUARD = fileURLToPath(new URL("./test-guard.mjs", import.meta.url));
/**
 * Loads scripts/lib/test-guard.mjs into this process and every node process it starts: no
 * connection to the user's browsers' ports, and with `blockBrowsers` no real browser start
 * (`allow`: a directory whose programs may run anyway). On Linux no test reaches the real
 * `systemctl --user` either: MA_BROWSER_SYSTEMCTL defaults to /bin/false, a `systemctl` first on
 * PATH logs a violation and fails (for a caller that empties it), and without XDG_RUNTIME_DIR or
 * DBUS_SESSION_BUS_ADDRESS the real one finds no user manager anyway.
 * Returns a check for the end of the run: it throws on any refused attempt, and when `pids` are
 * given, on any of them the guard did not run in. Call it after useOwnTmpdir(), which then
 * removes the log with the rest.
 */
export async function useTestGuard({ blockBrowsers = false, allow = "" } = {}) {
  const log = join(tmpdir(), `ma-test-guard-${process.pid}.log`);
  const flag = `--import=${pathToFileURL(GUARD).href}`;
  const options = (process.env.NODE_OPTIONS ?? "").split(" ").filter((o) => o && o !== flag);
  const vars = { NODE_OPTIONS: [...options, flag].join(" "), MA_TEST_GUARD_LOG: log, MA_TEST_GUARD_BROWSERS: blockBrowsers ? "block" : "", MA_TEST_GUARD_ALLOW: allow };
  if (process.platform !== "win32") {
    const bin = mkdtempSync(join(tmpdir(), "ma-guard-bin-"));
    writeFileSync(join(bin, "systemctl"), `#!/bin/sh\nprintf '{"violation":"systemctl","argv":"%s"}\\n' "$*" >> '${log}'\necho 'scripts/lib/test-guard: the real systemctl is refused in a test' >&2\nexit 1\n`, { mode: 0o755 });
    Object.assign(vars, { PATH: `${bin}:${process.env.PATH}`, MA_BROWSER_SYSTEMCTL: process.env.MA_BROWSER_SYSTEMCTL || "/bin/false" });
    for (const k of ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) { delete process.env[k]; delete baseEnv[k]; }
  }
  Object.assign(process.env, vars);
  Object.assign(baseEnv, vars);
  await import(pathToFileURL(GUARD).href);
  return (pids = []) => {
    const lines = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
    const violations = lines.filter((l) => l.violation);
    if (violations.length) throw new Error(`${violations.length} attempt(s) refused by scripts/lib/test-guard.mjs: ${JSON.stringify(violations.slice(0, 3))}`);
    const loaded = new Set(lines.filter((l) => l.loaded).map((l) => l.pid));
    const unguarded = pids.filter((pid) => !loaded.has(pid));
    if (unguarded.length) throw new Error(`the guard did not run in ${unguarded.join(", ")}`);
    return { guarded: loaded.size };
  };
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** GET /status of the daemon whose daemon.json lies in `home`. */
export async function daemonStatus(home, port) {
  const { token } = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8"));
  return (await fetch(`http://127.0.0.1:${port}/status`, { headers: { authorization: `Bearer ${token}` } })).json();
}
// Picked below Linux's ephemeral range (32768+), so Chrome's outgoing sockets
// cannot take a port between our pick and the daemon's bind (EADDRINUSE flake).
export const freePort = async () => {
  for (;;) {
    const port = 20000 + Math.floor(Math.random() * 12000);
    const ok = await new Promise((r) => { const srv = createServer().once("error", () => r(false)).listen(port, "127.0.0.1", () => srv.close(() => r(true))); });
    if (ok) return port;
  }
};
/**
 * Whether windows may be opened: only on a private X server with a display number
 * of 100 to 999 (scripts/lib/with-xvfb.sh), never on somebody's desktop.
 */
export const PRIVATE_DISPLAY = /^:[1-9]\d\d(\.\d+)?$/.test(process.env.DISPLAY ?? "") && !process.env.WAYLAND_DISPLAY;
const CHROMIUM = process.env.CHROMIUM ?? "/usr/lib/chromium/chromium";
// Host session variables are stripped so only what a check passes in counts.
const DESKTOP_VARS = PRIVATE_DISPLAY ? [] : ["DISPLAY", "WAYLAND_DISPLAY", "HYPRLAND_INSTANCE_SIGNATURE"];
const HOST_VARS = [...DESKTOP_VARS, "BB_SESSION_ID", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "PI_SESSION_ID", "AMP_CURRENT_THREAD_ID", "AMP_THREAD_ID"];
// No test daemon may take the desktop's display variables from the real user manager.
const baseEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !HOST_VARS.includes(k))), MA_BROWSER_SYSTEMCTL: process.env.MA_BROWSER_SYSTEMCTL || "/bin/false" };

/**
 * `ownBrowser`: the daemon starts its managed browser itself (the orange tier, on
 * a port Chromium picks) instead of being pinned to one the harness started.
 * `noBrowser`: the same daemon without any default browser.
 */
export async function startHarness({ daemonEnv = {}, headed = false, browserArgs = [], noBrowser = false, ownBrowser = noBrowser } = {}) {
  if (headed && !PRIVATE_DISPLAY) throw new Error("a browser with a window needs a private X server on display :100 to :999: run `pnpm test:e2e:headed`");
  // The run's own ports for the orange and the tray tier: no daemon or client of it ever tries 19901 or 19825.
  baseEnv.MA_BROWSER_ORANGE_PORT ??= String(await freePort());
  baseEnv.MA_BROWSER_MANAGED_PORT ??= String(await freePort());
  const dist = resolve(process.argv[2] ?? "dist");
  const home = mkdtempSync(join(tmpdir(), "ma-e2e-s-"));
  let cdpPort = await freePort();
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

  async function startBrowser(port, profile, { window = headed } = {}) {
    seedNewProfileLocalState(profile);
    const proc = spawn(CHROMIUM, [...(window ? [] : ["--headless=new"]), ...browserArgs, `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-breakpad", "--disable-crash-reporter", "--disable-background-networking", "--disable-component-update", "--disable-features=SpareRendererForSitePerProcess", "about:blank"], { stdio: ["ignore", "ignore", openSync(join(home, "chromium.log"), "a")] });
    children.add(proc);
    for (let i = 0; i < 100; i++) { try { await fetch(`http://127.0.0.1:${port}/json/version`); return proc; } catch { await sleep(100); } }
    throw new Error("Chromium did not expose CDP");
  }
  const stopped = (child) => new Promise((r) => { if (child.exitCode !== null || child.signalCode !== null) r(); else { child.once("exit", r); child.kill(); } });

  const status = () => daemonStatus(home, httpPort);
  let daemon;
  const browserFile = (name) => join(home, "browser", name);
  if (ownBrowser) {
    mkdirSync(join(home, "browser"), { recursive: true });
    writeFileSync(browserFile("orange"), "");
    writeFileSync(browserFile("chromium"), `#!/bin/sh\nexec '${CHROMIUM}' "$@" --disable-background-networking --disable-component-update ${browserArgs.map((a) => `'${a}'`).join(" ")}\n`, { mode: 0o755 });
  }
  async function startDaemon(env = daemonEnv) {
    rmSync(join(home, "daemon.json"), { force: true });
    const [args, own] = ownBrowser
      ? [[], { MA_BROWSER_EXECUTABLE: browserFile("chromium"), MA_BROWSER_HEADLESS: headed ? "0" : "1", ...(noBrowser ? { MA_BROWSER_NO_LAUNCH: "1" } : {}) }]
      : [["--cdp-port", String(cdpPort), "--strict-cdp"], {}];
    daemon = spawn(process.execPath, [join(dist, "daemon.js"), "--port", String(httpPort), ...args], { env: { ...baseEnv, BB_BROWSER_HOME: home, ...own, ...env }, stdio: "ignore" });
    children.add(daemon);
    for (let i = 0; i < 100; i++) {
      try {
        const { cdpConnected } = await status();
        if (noBrowser) return;
        if (cdpConnected) {
          if (ownBrowser) cdpPort = Number(readFileSync(browserFile("cdp-port"), "utf8"));
          return;
        }
      } catch { /* not up yet */ }
      await sleep(200);
    }
    throw new Error(`daemon did not become ready (exit ${daemon.exitCode})`);
  }
  async function stopDaemon() { if (daemon) await stopped(daemon); }
  /** The managed browser outlives its daemon; it leads its own process group. */
  async function stopOwnBrowser() {
    const pid = Number(readFileSync(browserFile("browser-pid"), "utf8"));
    const signal = (name) => { if (!ownGroup(pid, home)) return false; try { process.kill(-pid, name); return true; } catch { return false; } };
    if (!ownGroup(pid, home)) console.log(`  browser-pid ${pid} is not this run's browser group (${home}); not signalled`);
    signal("SIGTERM");
    for (let i = 0; i < 50 && signal(0); i++) await sleep(100);
    signal("SIGKILL");
  }

  /** What a client needs to reach this daemon, and never another one. */
  const clientEnv = () => ({ BB_BROWSER_HOME: home, ...(ownBrowser ? { MA_BROWSER_NO_LAUNCH: "1" } : { BB_BROWSER_CDP_URL: `http://127.0.0.1:${cdpPort}` }) });

  /** Run the CLI with exactly `env` as the caller's session environment. */
  function cli(env, args, { allowFailure = false } = {}) {
    return new Promise((resolveP, reject) => {
      execFile(process.execPath, [join(dist, "cli.js"), ...args, "--json"], {
        env: { ...baseEnv, ...clientEnv(), ...env },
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
      if (!ownBrowser) await startBrowser(cdpPort, join(home, "browser", "profile"));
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
      if (ownBrowser) await stopOwnBrowser().catch(() => {});
      site.close();
      await sleep(300);
      rmSync(home, { recursive: true, force: true });
    }
  }

  return { dist, home, baseEnv, clientEnv, get cdpPort() { return cdpPort; }, httpPort, origin, cli, status, startDaemon, stopDaemon, startBrowser, stopped, daemonLog, check, run };
}
