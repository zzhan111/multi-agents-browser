/**
 * scripts/lib/test-guard.mjs keeps a test run away from the user's browsers (batch 8 RO5). It
 * runs here in a child node, under a recorder that stands in for the real connect and never
 * opens a socket, so even a broken guard reaches no browser: a refused port must never get to
 * the recorder, an allowed one must.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const GUARD = pathToFileURL(fileURLToPath(new URL("../../../../scripts/lib/test-guard.mjs", import.meta.url))).href;

function runGuarded(script: string, env: Record<string, string> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "ma-guard-"));
  const log = path.join(dir, "guard.log");
  const real = path.join(dir, "real.log");
  // Runs first: what the guard keeps as the real connect only records the port and fails.
  writeFileSync(path.join(dir, "recorder.mjs"), `
    import net from "node:net";
    import { appendFileSync } from "node:fs";
    net.Socket.prototype.connect = function (...args) {
      const first = Array.isArray(args[0]) ? args[0][0] : args[0];
      appendFileSync(${JSON.stringify(real)}, String(typeof first === "object" ? first.port : first) + "\\n");
      process.nextTick(() => this.destroy(Object.assign(new Error("recorded"), { code: "ERECORDED" })));
      return this;
    };`);
  writeFileSync(path.join(dir, "child.mjs"), script);
  const r = spawnSync(process.execPath, [`--import=${pathToFileURL(path.join(dir, "recorder.mjs")).href}`, `--import=${GUARD}`, path.join(dir, "child.mjs")], {
    encoding: "utf8", cwd: dir, timeout: 30_000,
    env: { ...process.env, NODE_OPTIONS: "", MA_TEST_GUARD_LOG: log, MA_TEST_GUARD_PORTS: "", MA_TEST_GUARD_BROWSERS: "", MA_TEST_GUARD_ALLOW: "", ...env },
  });
  const lines = (f: string) => (existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean) : []);
  const out = { dir, stdout: r.stdout, stderr: r.stderr, status: r.status, guard: lines(log).map((l) => JSON.parse(l)), real: lines(real).map(Number) };
  return { ...out, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("the guard refuses the user's browsers' ports, by net.connect, http and fetch, and lets others through", () => {
  const r = runGuarded(`
    import net from "node:net";
    import http from "node:http";
    const attempt = (port) => new Promise((done) => net.connect(port, "127.0.0.1").on("error", (e) => done(e.code)).on("connect", () => done("connected")));
    const out = {};
    for (const port of [9222, 9229, 19800, 19825, 19901, 19999, 24680, 19799, 20000]) out[port] = await attempt(port);
    out.http = await new Promise((done) => http.get("http://127.0.0.1:19825/json/version", () => done("answered")).on("error", (e) => done(e.code)));
    out.fetch = await fetch("http://localhost:19901/json/version").then(() => "answered", (e) => e.cause?.code ?? String(e));
    console.log(JSON.stringify(out));`, { MA_TEST_GUARD_PORTS: "24680" });
  try {
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    for (const port of [9222, 9229, 19800, 19825, 19901, 19999, 24680]) assert.equal(out[port], "ECONNREFUSED", `port ${port}`);
    assert.equal(out.http, "ECONNREFUSED");
    assert.equal(out.fetch, "ECONNREFUSED");
    assert.deepEqual(r.real.sort((a, b) => a - b), [19799, 20000], "only the ports outside the guard's list reached connect");
    const refused = r.guard.filter((l) => l.violation === "connect").map((l) => l.port);
    assert.deepEqual(refused.sort((a, b) => a - b), [9222, 9229, 19800, 19825, 19825, 19901, 19901, 19999, 24680]);
    assert.ok(r.guard.some((l) => l.loaded), "the guard says where it ran");
  } finally { r.cleanup(); }
});

test("with MA_TEST_GUARD_BROWSERS=block the guard refuses starting a browser, but one under MA_TEST_GUARD_ALLOW runs", () => {
  const base = mkdtempSync(path.join(tmpdir(), "ma-guard-bin-"));
  try {
    const name = process.platform === "win32" ? "chrome.exe" : "chromium";
    const place = (dir: string) => {
      mkdirSync(dir, { recursive: true });
      const p = path.join(dir, name);
      // A node named like the browser: if the guard let it through it would only write a file.
      if (process.platform === "win32") copyFileSync(process.execPath, p); else symlinkSync(process.execPath, p);
      return p;
    };
    const blocked = place(path.join(base, "other"));
    const allowed = place(path.join(base, "allowed"));
    const marker = path.join(base, "ran");
    const r = runGuarded(`
      import cp from "node:child_process";
      import { spawn, execFileSync } from "node:child_process";
      const code = ${JSON.stringify(`require("fs").appendFileSync(${JSON.stringify(marker)}, "x")`)};
      const out = {};
      const tryIt = (what, fn) => { try { fn(); out[what] = "ran"; } catch (e) { out[what] = e.code; } };
      tryIt("spawn", () => { const c = spawn(${JSON.stringify(blocked)}, ["-e", code]); c.on("error", () => {}); });
      tryIt("execFileSync", () => execFileSync(${JSON.stringify(blocked)}, ["-e", code]));
      tryIt("cp.spawnSync", () => cp.spawnSync(${JSON.stringify(blocked)}, ["-e", code]));
      tryIt("execSync", () => cp.execSync(${JSON.stringify(`"${blocked}" -e "0"`)}));
      tryIt("allowed", () => execFileSync(${JSON.stringify(allowed)}, ["-e", code]));
      console.log(JSON.stringify(out));`, { MA_TEST_GUARD_BROWSERS: "block", MA_TEST_GUARD_ALLOW: path.join(base, "allowed") });
    try {
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout), { spawn: "ENOENT", execFileSync: "ENOENT", "cp.spawnSync": "ENOENT", execSync: "ENOENT", allowed: "ran" });
      assert.equal(readFileSync(marker, "utf8"), "x", "only the allowed one ran");
      assert.equal(r.guard.filter((l) => l.violation === "browser").length, 4);
    } finally { r.cleanup(); }
  } finally { rmSync(base, { recursive: true, force: true }); }
});
