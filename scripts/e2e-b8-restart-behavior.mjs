#!/usr/bin/env node
// Batch 8 item 7, tested by what happens: a stand-in browser process (scripts/lib/
// fake-browser.mjs, which logs when it is ended) takes the managed browser's place, and
// the real daemon, CLI and deploy script run in a throwaway HOME and BB_BROWSER_HOME:
//   restart    `mode restart`: the browser is ended only after this run's snapshot is written
//   headed     `mode headed` from native headless (a hot swap on every platform): the same
//   refused    without the tab-group extension no snapshot can be taken: `mode restart` and
//              `mode headed` are refused and the browser keeps running
//   deploy     scripts/deploy-linux.sh, or scripts/deploy-windows.ps1 with the real tray, on a
//              clone: the browser keeps running, and the new daemon takes it over
//   self-check the restart and refused cases again on a copy of dist/ whose hotSwapMainBrowser
//              skips the snapshot: they must fail there, or this test proves nothing
// Every daemon and the tray get the stand-in's port as BB_BROWSER_CDP_URL, so none of them
// looks at another browser (19825 is the user's browser on omega and WIN).
// Usage: node scripts/e2e-b8-restart-behavior.mjs [dist]   (E2E_SKIP_DEPLOY=1 skips the deploy)
import { execFile, execFileSync, execSync, spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, openSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { freePort, sleep } from "./lib/e2e-sessions-harness.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = resolve(process.argv[2] ?? "dist");
const fake = join(repo, "scripts", "lib", "fake-browser.mjs");
const win = process.platform === "win32";
const root = mkdtempSync(join(tmpdir(), "ma-b8rb-"));
const started = [];

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };

async function harness(name, { extension = true } = {}) {
  const dir = join(root, name);
  for (const d of ["home", "bb", "tmp", "xdg"]) mkdirSync(join(dir, d), { recursive: true });
  const cdpPort = await freePort();
  const httpPort = await freePort();
  const env = { ...process.env };
  for (const k of ["DISPLAY", "WAYLAND_DISPLAY", "HYPRLAND_INSTANCE_SIGNATURE", "BB_BROWSER_CDP_URLS", "MA_BROWSER_NO_LAUNCH", "MA_BROWSER_CONNECT_ONLY"]) delete env[k];
  Object.assign(env, {
    HOME: join(dir, "home"),
    BB_BROWSER_HOME: join(dir, "bb"),
    BB_DAEMON_PORT: String(httpPort),
    BB_BROWSER_CDP_URL: `127.0.0.1:${cdpPort}`,
    MA_BROWSER_EXECUTABLE: fake,
    FAKE_BROWSER_LOG: join(dir, "fake.log"),
    FAKE_BROWSER_EXTENSION: extension ? "1" : "0",
    MA_BROWSER_HEADLESS: "1",
    MA_BROWSER_NATIVE_HEADLESS: "1",
    MA_BROWSER_TRAY_INSTANCE: `ma-browser-tray-test-b8rb-${process.pid}`,
    TMPDIR: join(dir, "tmp"), TMP: join(dir, "tmp"), TEMP: join(dir, "tmp"),
    XDG_CONFIG_HOME: join(dir, "xdg", "config"), XDG_DATA_HOME: join(dir, "xdg", "data"), XDG_STATE_HOME: join(dir, "xdg", "state"),
  });
  if (win) {
    // With no AppData under USERPROFILE, Windows PowerShell gets "" for LocalApplicationData
    // and writes its module cache to Microsoft\ under the working directory.
    env.USERPROFILE = join(dir, "home");
    env.LOCALAPPDATA = join(dir, "home", "AppData", "Local");
    env.APPDATA = join(dir, "home", "AppData", "Roaming");
    for (const d of [env.LOCALAPPDATA, env.APPDATA]) mkdirSync(d, { recursive: true });
  }
  // The stand-in opens no window; a headed launch on Linux only checks that a display is named.
  else env.DISPLAY = ":977";
  const h = { dir, env, cdpPort, httpPort, daemons: [] };
  h.log = () => (existsSync(env.FAKE_BROWSER_LOG) ? readFileSync(env.FAKE_BROWSER_LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  h.starts = () => h.log().filter((e) => e.event === "started");
  h.endOf = (pid) => h.log().find((e) => e.event === "ended" && e.pid === pid);
  h.cli = (args, d = dist) => new Promise((r) => execFile(process.execPath, [join(d, "cli.js"), ...args, "--json"], { env, timeout: 120000 }, (err, out, errOut) => {
    let json = null;
    try { json = JSON.parse(out); } catch {}
    r({ code: err ? (err.code ?? 1) : 0, json, out: out + errOut });
  }));
  h.status = async () => {
    const { token } = JSON.parse(readFileSync(join(env.BB_BROWSER_HOME, "daemon.json"), "utf8"));
    return (await fetch(`http://127.0.0.1:${httpPort}/status`, { headers: { authorization: `Bearer ${token}` } })).json();
  };
  h.connected = async () => { try { return Boolean((await h.status()).cdpConnected); } catch { return false; } };
  h.startDaemon = async (d = dist) => {
    const child = spawn(process.execPath, [join(d, "daemon.js"), "--port", String(httpPort), "--cdp-port", String(cdpPort)], { env, stdio: ["ignore", "ignore", openSync(join(dir, `daemon-${h.daemons.length}.log`), "a")] });
    h.daemons.push(child);
    for (let i = 0; i < 150 && !(await h.connected()); i++) await sleep(200);
    if (!(await h.connected())) throw new Error(`the daemon did not connect to the stand-in browser: ${readFileSync(join(dir, `daemon-${h.daemons.length - 1}.log`), "utf8").trim().split("\n").slice(-4).join(" | ")}`);
    const pid = h.starts().at(-1)?.pid;
    assert.ok(pid, "the daemon launched the stand-in browser");
    started.push(h);
    return pid;
  };
  /** Runs `run` while watching `pid`; returns its result and when the process was first seen gone. */
  h.watch = async (pid, run) => {
    let goneAt = null;
    const timer = setInterval(() => { if (goneAt === null && !alive(pid)) goneAt = Date.now(); }, 20);
    try { return { result: await run(), goneAt: () => goneAt ?? (alive(pid) ? null : Date.now()) }; } finally { clearInterval(timer); }
  };
  h.snapshots = (since) => {
    const out = [];
    const walk = (d) => { if (!existsSync(d)) return; for (const f of readdirSync(d, { withFileTypes: true })) f.isDirectory() ? walk(join(d, f.name)) : out.push(join(d, f.name)); };
    walk(join(env.BB_BROWSER_HOME, "backups"));
    return out.filter((f) => /-before-restart\.json$/.test(f)).map((file) => ({ file, at: statSync(file).mtimeMs, snap: JSON.parse(readFileSync(file, "utf8")) })).filter((s) => s.at >= since - 2);
  };
  return h;
}

/** One restart through `args`: the browser in use ends only after a snapshot of this run is on disk. */
async function restartEndsAfterSnapshot(h, args, d = dist) {
  const before = h.starts().at(-1).pid;
  const t0 = Date.now();
  const { result, goneAt } = await h.watch(before, () => h.cli(args, d));
  assert.equal(result.code, 0, `${args.join(" ")}: ${result.out.slice(0, 400)}`);
  const end = h.endOf(before);
  const endedAt = end?.at ?? goneAt();
  assert.ok(endedAt, `the old browser ${before} was ended`);
  const snaps = h.snapshots(t0);
  assert.ok(snaps.length, "a before-restart snapshot was written in this run");
  const first = snaps.sort((a, b) => a.at - b.at)[0];
  assert.ok(first.at <= endedAt, `snapshot written ${first.at - endedAt} ms after the browser was ended (${end?.how ?? "killed"})`);
  assert.ok(Date.parse(first.snap.takenAt) <= endedAt, "the snapshot was taken before the end");
  assert.ok(first.snap.windows?.[0]?.tabs?.length >= 1, "the snapshot holds the browser's tabs");
  const after = h.starts().at(-1);
  assert.notEqual(after.pid, before, "a new browser runs");
  assert.ok(alive(after.pid));
  return { before, after, end: end?.how ?? "killed", lead: endedAt - first.at, file: first.file };
}

/** `args` is refused: no browser ended, none started, the one in use still runs. */
async function refusedWithoutSnapshot(h, args, d = dist) {
  const pid = h.starts().at(-1).pid;
  const count = h.starts().length;
  const { result } = await h.watch(pid, () => h.cli(args, d));
  assert.notEqual(result.code, 0, `${args.join(" ")} was refused`);
  assert.match(JSON.stringify(result.json ?? result.out), /snapshot/i, "the refusal names the snapshot");
  assert.ok(alive(pid), "the browser still runs");
  assert.equal(h.endOf(pid), undefined, "the browser was not ended");
  assert.equal(h.starts().length, count, "no other browser was started");
  assert.ok(await h.connected(), "the daemon is still connected to it");
  return { error: result.json?.error ?? result.out.slice(0, 120) };
}

async function stop(h) {
  await h.cli(["daemon", "shutdown"]).catch(() => {});
  for (const d of h.daemons) if (d.exitCode === null) d.kill();
  for (const { pid } of h.starts()) if (alive(pid)) process.kill(pid, "SIGTERM");
  for (let i = 0; i < 50 && h.starts().some(({ pid }) => alive(pid)); i++) await sleep(100);
}

let failed = 0;
let mutantMode = false;
let mutantFailures = 0;
async function check(name, fn) {
  const t = Date.now();
  try {
    const detail = await fn();
    if (mutantMode) console.log(`  copy: ${name} passed (${Date.now() - t}ms)`);
    else console.log(`PASS ${name} (${Date.now() - t}ms)${detail ? ` ${JSON.stringify(detail)}` : ""}`);
  } catch (err) {
    const why = String(err?.message ?? err).split("\n")[0];
    if (mutantMode) { mutantFailures++; console.log(`  copy: ${name} fails, as it must: ${why}`); return; }
    failed++;
    // The whole message: a deploy failure carries the script's output.
    console.log(`FAIL ${name}\n  ${String(err?.message ?? err).split("\n").join("\n  ")}`);
  }
}

/** The restart and refused cases against one dist. */
async function restartCases(d, label) {
  const h = await harness(`${label}-modes`);
  try {
    await h.startDaemon(d);
    await check(`${label}: mode restart ends the browser only after its snapshot is written`, () => restartEndsAfterSnapshot(h, ["mode", "restart"], d));
    await check(`${label}: mode headed (hot swap out of native headless) ends it only after its snapshot`, async () => {
      const r = await restartEndsAfterSnapshot(h, ["mode", "headed"], d);
      assert.equal(r.after.headless, false, "the new browser is headed");
      return r;
    });
  } finally { await stop(h); }
  const n = await harness(`${label}-refused`, { extension: false });
  try {
    await n.startDaemon(d);
    await check(`${label}: without a snapshot, mode restart is refused and the browser keeps running`, () => refusedWithoutSnapshot(n, ["mode", "restart"], d));
    await check(`${label}: without a snapshot, mode headed is refused and the browser keeps running`, () => refusedWithoutSnapshot(n, ["mode", "headed"], d));
  } finally { await stop(n); }
}

async function deployCase() {
  const h = await harness("deploy");
  try {
    const sha = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const origin = join(h.dir, "origin.git");
    const clone = join(h.dir, "deploy");
    const git = (...a) => execFileSync("git", a, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    git("init", "-q", "--bare", origin);
    git("-C", repo, "push", "-q", origin, `${sha}:refs/heads/main`);
    git("clone", "-q", "-b", "main", origin, clone);
    // The deployment as it was before: built (dist/ is ignored, so the checkout stays clean).
    cpSync(dist, join(clone, "dist"), { recursive: true });
    const browser = await h.startDaemon();
    const oldDaemon = JSON.parse(readFileSync(join(h.env.BB_BROWSER_HOME, "daemon.json"), "utf8")).pid;
    // pnpm keeps using the machine's store, not one under the throwaway HOME.
    const store = execSync("pnpm store path", { encoding: "utf8" }).trim();
    const env = { ...h.env, npm_config_store_dir: store };
    const out = [];
    let code;
    if (!win) {
      const run = await h.watch(browser, () => new Promise((r) => {
        const p = spawn("bash", [join(clone, "scripts", "deploy-linux.sh"), "--prefix", join(h.dir, "prefix")], { env, stdio: ["ignore", "pipe", "pipe"] });
        p.stdout.on("data", (c) => out.push(String(c)));
        p.stderr.on("data", (c) => out.push(String(c)));
        p.on("exit", r);
      }));
      code = run.result;
      assert.equal(run.goneAt(), null, "the browser kept running through the deploy");
      // The next command starts the new build's daemon; it takes the same browser over.
      const st = await h.cli(["status"], join(clone, "dist"));
      assert.equal(st.code, 0, st.out.slice(0, 300));
    } else {
      // deploy-windows.ps1 starts the real tray (test instance) inline, which runs until stopped.
      const tray = join(clone, "scripts", "windows-tray.ps1");
      const ps = (file, ...a) => spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file, ...a], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      const run = await h.watch(browser, () => new Promise((r) => {
        const p = ps(join(clone, "scripts", "deploy-windows.ps1"), "-Repo", clone, "-Commit", sha);
        p.stdout.on("data", (c) => out.push(String(c)));
        p.stderr.on("data", (c) => out.push(String(c)));
        (async () => {
          for (let i = 0; i < 1500; i++) {
            let pid = null;
            try { pid = JSON.parse(readFileSync(join(h.env.BB_BROWSER_HOME, "daemon.json"), "utf8")).pid; } catch {}
            if (pid && pid !== oldDaemon && (await h.connected())) break;
            if (p.exitCode !== null) break;
            await sleep(400);
          }
          out.push(`\n[test] the tray's daemon is up: ${await h.connected()}; stopping the tray\n`);
          const s = ps(tray, "-Command", "stop");
          s.stdout.on("data", (c) => out.push(`[stop] ${c}`));
          await new Promise((x) => s.on("exit", x));
        })();
        p.on("exit", r);
      }));
      code = run.result;
      assert.equal(run.goneAt(), null, "the browser kept running through the deploy and the tray stop");
    }
    const text = out.join("");
    assert.equal(code, 0, `deploy exit ${code}:\n${text.slice(-1500)}`);
    assert.match(text, /deployed: /, text.slice(-800));
    assert.equal(h.endOf(browser), undefined, "the browser was never ended");
    assert.equal(h.starts().length, 1, "no second browser was started");
    assert.ok(alive(browser));
    return { browser, deploy: win ? "deploy-windows.ps1 + tray" : "deploy-linux.sh", last: text.trim().split("\n").filter((l) => /deployed: /.test(l)).at(-1)?.trim() };
  } finally { await stop(h); }
}

try {
  await restartCases(dist, "dist");
  if (process.env.E2E_SKIP_DEPLOY !== "1") await check(`deploy (${win ? "deploy-windows.ps1 with the tray" : "deploy-linux.sh"}) leaves the browser running`, deployCase);
  // Self-check: the same cases on a copy whose hot swap skips the snapshot must fail.
  const mutant = join(root, "mutant");
  cpSync(dist, join(mutant, "dist"), { recursive: true });
  cpSync(join(repo, "packages", "daemon", "extension"), join(mutant, "packages", "daemon", "extension"), { recursive: true });
  // dist/ imports ws from node_modules: link the repository's (a junction needs no rights on Windows).
  symlinkSync(join(repo, "node_modules"), join(mutant, "node_modules"), "junction");
  const daemonJs = join(mutant, "dist", "daemon.js");
  const src = readFileSync(daemonJs, "utf8");
  const call = 'await this.saveTabSnapshot("before-restart")';
  assert.equal(src.split(call).length, 2, `dist/daemon.js holds ${call} once`);
  writeFileSync(daemonJs, src.replace(call, '({ snapshot: { version: 1, takenAt: "", windows: [], groups: [] }, file: "" })'));
  console.log("self-check: the same four cases on a copy of dist/ whose hotSwapMainBrowser skips the snapshot");
  mutantMode = true;
  try { await restartCases(join(mutant, "dist"), "no-snapshot copy"); } finally { mutantMode = false; }
  await check("self-check: on the copy without the snapshot step, all four restart and refused cases fail", () => {
    assert.equal(mutantFailures, 4, `${mutantFailures} of 4 cases failed on the copy`);
    return { failedOnCopy: mutantFailures };
  });
} finally {
  for (const h of started) await stop(h).catch(() => {});
  // Remove the link first: the recursive delete below must never follow it into the repository.
  try { unlinkSync(join(root, "mutant", "node_modules")); } catch {}
  // install-linux.sh leaves its skill copy read-only.
  const writable = (d) => { for (const f of readdirSync(d, { withFileTypes: true })) { const p = join(d, f.name); if (f.isSymbolicLink()) continue; chmodSync(p, 0o700); if (f.isDirectory()) writable(p); } };
  try { writable(root); } catch {}
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
if (failed) {
  console.log(`${failed} check(s) failed`);
  process.exitCode = 1;
}
