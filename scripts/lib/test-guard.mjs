// Keeps a test run away from the user's browsers. useTestGuard() in e2e-sessions-harness.mjs
// loads it into the test and, through NODE_OPTIONS=--import, into every node process the test
// starts (daemons, CLIs, the tray's node, the deploy's pnpm). It appends {"loaded":true,pid} to
// $MA_TEST_GUARD_LOG in each process, and refuses, with one JSON line per attempt there:
//   - a TCP connection to a port the user's browsers use: 9222, 9229 and 19800-19999 (the
//     managed chain from 19825, the orange browser on 19901), and the ports in
//     $MA_TEST_GUARD_PORTS. It fails as ECONNREFUSED before anything is sent.
//   - with MA_TEST_GUARD_BROWSERS=block: starting Chrome, Chromium, Edge or Brave, unless the
//     program lies under $MA_TEST_GUARD_ALLOW (the stand-in browser's helpers).
import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { basename, resolve } from "node:path";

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

if (process.env.MA_TEST_GUARD_BROWSERS === "block") {
  const allow = process.env.MA_TEST_GUARD_ALLOW ? resolve(process.env.MA_TEST_GUARD_ALLOW) : null;
  const BROWSER = /^(chrome|chromium|chromium-browser|google-chrome(-\w+)?|msedge|microsoft-edge(-\w+)?|brave|brave-browser)(\.exe)?$/i;
  const program = (file, shell) => {
    let p = String(file ?? "").trim();
    if (shell) p = /^"([^"]+)"|^(\S+)/.exec(p)?.slice(1).find(Boolean) ?? p;
    return p;
  };
  const check = (file, shell) => {
    const p = program(file, shell);
    if (!BROWSER.test(basename(p.replace(/\\/g, "/")))) return;
    if (allow && resolve(p).toLowerCase().startsWith(allow.toLowerCase())) return;
    report({ violation: "browser", program: p });
    throw Object.assign(new Error(`${p}: starting a real browser is refused by scripts/lib/test-guard.mjs`), { code: "ENOENT" });
  };
  const wrap = (name, shellArg) => {
    const original = childProcess[name];
    childProcess[name] = function guardedChild(file, ...rest) {
      const opts = rest.find((r) => r && typeof r === "object" && !Array.isArray(r));
      check(file, shellArg || Boolean(opts?.shell));
      return original.call(this, file, ...rest);
    };
  };
  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"]) wrap(name, false);
  for (const name of ["exec", "execSync"]) wrap(name, true);
  syncBuiltinESMExports();
}
