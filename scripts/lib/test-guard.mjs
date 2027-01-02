// Keeps a test run away from the user's browsers. useTestGuard() in e2e-sessions-harness.mjs
// loads it into the test and, through NODE_OPTIONS=--import, into every node process the test
// starts (daemons, CLIs, the tray's node, the deploy's pnpm). It appends {"loaded":true,pid} to
// $MA_TEST_GUARD_LOG in each process, and refuses, with one JSON line per attempt there:
//   - a TCP connection to a port the user's browsers use: 9222, 9229 and 19800-19999 (the
//     managed chain from 19825, the orange browser on 19901), and the ports in
//     $MA_TEST_GUARD_PORTS. It fails as ECONNREFUSED before anything is sent.
//   - with MA_TEST_GUARD_BROWSERS=block: a child whose command line names Chrome, Chromium,
//     Edge or Brave anywhere (cmd /c, powershell -Command, sh -c, `a && chromium`), unless
//     that program lies inside $MA_TEST_GUARD_ALLOW (the stand-in browser's directory).
// Every child it starts gets NODE_OPTIONS and the MA_TEST_GUARD_* variables back, even when the
// caller passed an env without them, so a child node runs the guard too; so does a worker thread. What this cannot see
// (curl, a shell's /dev/tcp, a child that drops NODE_OPTIONS itself) the test's own network
// namespace stops on Linux. Windows has no such namespace: there the behavior test runs only on
// CI, on a machine without ma-browser (see its header).
import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { basename, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import workerThreads from "node:worker_threads";

const log = process.env.MA_TEST_GUARD_LOG;
const extra = new Set((process.env.MA_TEST_GUARD_PORTS ?? "").split(",").map(Number).filter(Boolean));
const forbidden = (port) => port === 9222 || port === 9229 || (port >= 19800 && port <= 19999) || extra.has(port);
const report = (what) => {
  const line = { ...what, pid: process.pid, argv: process.argv.slice(1).join(" ").slice(0, 300), stack: new Error().stack.split("\n").slice(3, 9).map((l) => l.trim()).join(" | ") };
  if (log) try { appendFileSync(log, JSON.stringify(line) + "\n"); } catch { /* the test reports a missing log */ }
};

// One line per process it loads into, so a test can tell it ran in its daemons.
if (log) try { appendFileSync(log, JSON.stringify({ loaded: true, pid: process.pid, argv: process.argv.slice(1).join(" ").slice(0, 300) }) + "\n"); } catch {}

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  // net.connect() passes its normalized [options, callback]; a direct call passes (port, host) or (options).
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const options = first !== null && typeof first === "object" ? first : { port: first, host: typeof args[1] === "string" ? args[1] : undefined };
  const port = Number(options.port);
  if (!options.path && Number.isInteger(port) && forbidden(port)) {
    const host = options.host ?? "localhost";
    report({ violation: "connect", host, port });
    const err = Object.assign(new Error(`connect ECONNREFUSED ${host}:${port} (refused by scripts/lib/test-guard.mjs: a port of the user's browsers)`), { code: "ECONNREFUSED", errno: -111, syscall: "connect", address: host, port });
    process.nextTick(() => this.destroy(err));
    return this;
  }
  return connect.apply(this, args);
};

// A worker thread is a new isolate that NODE_OPTIONS' --import does not reach: load this file first.
const Worker = workerThreads.Worker;
workerThreads.Worker = class GuardedWorker extends Worker {
  constructor(file, options = {}) {
    if (options.eval) super(`require(${JSON.stringify(fileURLToPath(import.meta.url))});\n${file}`, options);
    else {
      const target = file instanceof URL || /^(file|data):/.test(String(file)) ? String(file) : pathToFileURL(resolve(String(file))).href;
      super(new URL(`data:text/javascript,${encodeURIComponent(`import ${JSON.stringify(import.meta.url)}; import ${JSON.stringify(target)};`)}`), options);
    }
  }
};

const GUARD_VARS = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("MA_TEST_GUARD_")));
const FLAG = (process.env.NODE_OPTIONS ?? "").split(" ").find((o) => /^--import=\S*test-guard\.mjs$/.test(o)) ?? "";
const withGuard = (env) => {
  const options = (env.NODE_OPTIONS ?? "").split(" ").filter(Boolean);
  return { ...env, ...GUARD_VARS, NODE_OPTIONS: (FLAG && !options.includes(FLAG) ? [...options, FLAG] : options).join(" ") };
};
const allow = process.env.MA_TEST_GUARD_ALLOW ? resolve(process.env.MA_TEST_GUARD_ALLOW) : null;
const fold = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
const inside = (p) => allow !== null && fold(resolve(p)).startsWith(fold(allow) + sep);
const BROWSER = /^(chrome|chromium|chromium-browser|google-chrome(-\w+)?|msedge|microsoft-edge(-\w+)?|brave|brave-browser)(\.exe)?$/i;
/**
 * Every word of a command line, quoted parts whole and searched again inside (`powershell -Command
 * "& 'x\chrome.exe'"`), and of NAME=value its value (`env FOO=1 chromium`, `--env KEY=<path>`).
 */
const words = (s) => (String(s).match(/"[^"]*"|'[^']*'|[^\s"'&|;<>()]+/g) ?? [])
  .flatMap((w) => (/^["']/.test(w) ? words(w.slice(1, -1)) : [w.replace(/^[A-Za-z_]\w*=/, "")]));
/** The first word that names a real browser, outside the allowed directory. */
const browserIn = (parts) => parts.flatMap(words).find((w) => !w.startsWith("-") && BROWSER.test(basename(w.replace(/\\/g, "/"))) && !inside(w));

const wrap = (name, { fork = false } = {}) => {
  const original = childProcess[name];
  childProcess[name] = function guardedChild(file, ...rest) {
    const argIndex = rest.findIndex((r) => Array.isArray(r));
    const optIndex = rest.findIndex((r) => r && typeof r === "object" && !Array.isArray(r));
    const opts = optIndex >= 0 ? rest[optIndex] : undefined;
    if (process.env.MA_TEST_GUARD_BROWSERS === "block") {
      const found = browserIn([file, ...(argIndex >= 0 ? rest[argIndex] : []), ...(fork && opts?.execPath ? [opts.execPath] : [])]);
      if (found) {
        report({ violation: "browser", program: found, command: [file, ...(argIndex >= 0 ? rest[argIndex] : [])].join(" ").slice(0, 300) });
        throw Object.assign(new Error(`${found}: starting a real browser is refused by scripts/lib/test-guard.mjs`), { code: "ENOENT" });
      }
    }
    // A caller's own env keeps the guard: a child node without NODE_OPTIONS would run unguarded.
    if (opts?.env) {
      const copy = { ...opts, env: withGuard(opts.env) };
      rest = rest.map((r, i) => (i === optIndex ? copy : r));
    }
    return original.call(this, file, ...rest);
  };
};
for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync"]) wrap(name);
wrap("fork", { fork: true });
syncBuiltinESMExports();
