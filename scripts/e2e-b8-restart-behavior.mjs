#!/usr/bin/env node
// Batch 8 item 7, tested by what happens. A stand-in browser (scripts/lib/fake-browser.mjs,
// running the real extension sw.js on scripts/lib/fake-chrome.mjs and named like a browser:
// chromium, or chrome.exe) takes the managed browser's place; the real daemon, CLI, deploy and
// install scripts run in a throwaway HOME and BB_BROWSER_HOME:
//   modes      from headless and from headed: `mode restart`, `mode headed`, `mode headless`
//              (Linux) and `mode headless --native` end the browser only once this run's snapshot
//              is on disk, the snapshot shows the seeded groups (names, colors, collapsed), loose
//              and pinned tabs, and the new browser shows them again
//   refused    without the tab-group extension no snapshot can be taken: each of those is
//              refused and the browser keeps running
//   early      a stand-in that is gone: a tray-managed daemon starts another one on the test's
//              port, never one on the user's
//   deploy     scripts/deploy-linux.sh without a unit, then install-linux.sh (systemd=1, twice; the
//              unit's daemon launches the browser) and deploy-linux.sh with the unit, under
//              scripts/lib/fake-systemctl.mjs and its KillMode;
//              on Windows deploy-windows.ps1 with the real tray and `-Command stop`. The browser
//              keeps running, and the new daemon takes it over
//   self-check the modes and refused cases on a copy of dist/ whose hotSwapMainBrowser skips the
//              snapshot: every one must fail there, or this test proves nothing
// "On disk before the end" needs no clock: the stand-in logs each snapshot it sees while it still
// runs. No daemon or tray can reach the user's browsers: each gets the stand-in's port as its
// managed port (MA_BROWSER_MANAGED_PORT, MA_BROWSER_ORANGE_PORT, BB_CDP_ONLY_PORTS), and
// scripts/lib/test-guard.mjs refuses, in every node process, connections to 9222, 9229 and
// 19800-19999 and starting a real browser; the last check fails on any such attempt.
// Usage: node scripts/e2e-b8-restart-behavior.mjs [dist]   (E2E_SKIP_DEPLOY=1 skips the deploys)
import { execFile, execFileSync, execSync, spawn } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { freePort, removeTree, sleep, useOwnTmpdir, useTestGuard } from "./lib/e2e-sessions-harness.mjs";
import { fakeChrome, shown } from "./lib/fake-chrome.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = resolve(process.argv[2] ?? "dist");
const fake = join(repo, "scripts", "lib", "fake-browser.mjs");
const win = process.platform === "win32";
useOwnTmpdir();
const root = mkdtempSync(join(tmpdir(), "ma-b8rb-"));
// node under a browser's name: `pkill chromium` or `Get-Process chrome | Stop-Process` finds the stand-in.
const standinDir = join(root, "standin");
mkdirSync(standinDir);
const standinNode = join(standinDir, win ? "chrome.exe" : "chromium");
if (win) copyFileSync(process.execPath, standinNode);
else symlinkSync(process.execPath, standinNode);
const guardLog = await useTestGuard({ blockBrowsers: true, allow: standinDir });
const started = [];
/** Every daemon the test saw serve: the guard must have run in each. */
const daemonPids = new Set();

// What the user had: two colored groups (one collapsed), loose tabs (one between the groups), a
// pinned tab, and a second window with a group of its own.
const SEED = {
  layout: [
    [["https://mail.example/", null, true], ["https://a.example/1", "work"], ["https://a.example/2", "work"],
      ["https://loose.example/x", null], ["https://b.example/1", "res"], ["https://loose.example/y", null]],
    [["https://loose.example/z", null], ["https://c.example/1", "other"]],
  ],
  groups: { work: { title: "工作", color: "red", collapsed: false }, res: { title: "资料", color: "blue", collapsed: true }, other: { title: "其他窗口", color: "green", collapsed: false } },
};
const seeded = fakeChrome();
seeded.setup(SEED.layout, SEED.groups);
const EXPECTED = seeded.layout();
const seedFile = join(root, "seed.json");
writeFileSync(seedFile, JSON.stringify(SEED));

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };

async function harness(name, { extension = true, headed = false } = {}) {
  const dir = join(root, name);
  for (const d of ["home", "bb", "xdg"]) mkdirSync(join(dir, d), { recursive: true });
  const cdpPort = await freePort();
  const httpPort = await freePort();
  const env = { ...process.env };
  for (const k of ["DISPLAY", "WAYLAND_DISPLAY", "HYPRLAND_INSTANCE_SIGNATURE", "BB_BROWSER_CDP_URLS", "MA_BROWSER_NO_LAUNCH", "MA_BROWSER_CONNECT_ONLY", "MA_BROWSER_TRAY_MANAGED", "MA_BROWSER_HEADLESS", "MA_BROWSER_NATIVE_HEADLESS"]) delete env[k];
  Object.assign(env, {
    HOME: join(dir, "home"),
    BB_BROWSER_HOME: join(dir, "bb"),
    BB_DAEMON_PORT: String(httpPort),
    BB_BROWSER_CDP_URL: `127.0.0.1:${cdpPort}`,
    // Whatever path a daemon takes to a browser, it ends at the stand-in's port.
    MA_BROWSER_MANAGED_PORT: String(cdpPort),
    MA_BROWSER_ORANGE_PORT: String(cdpPort),
    BB_CDP_ONLY_PORTS: String(cdpPort),
    MA_BROWSER_EXECUTABLE: fake,
    MA_BROWSER_STANDIN_NODE: standinNode,
    FAKE_BROWSER_LOG: join(dir, "fake.log"),
    FAKE_BROWSER_EXTENSION: extension ? "1" : "0",
    FAKE_BROWSER_SEED: seedFile,
    MA_BROWSER_TRAY_INSTANCE: `ma-browser-tray-test-b8rb-${process.pid}`,
    XDG_CONFIG_HOME: join(dir, "xdg", "config"), XDG_DATA_HOME: join(dir, "xdg", "data"), XDG_STATE_HOME: join(dir, "xdg", "state"),
  });
  if (!headed) Object.assign(env, { MA_BROWSER_HEADLESS: "1", MA_BROWSER_NATIVE_HEADLESS: "1" });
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
  h.seenBy = (pid) => h.log().filter((e) => e.event === "snapshot-seen" && e.pid === pid);
  h.layout = async () => (await fetch(`http://127.0.0.1:${cdpPort}/fake/layout`)).json();
  h.cli = (args, d = dist, extraEnv = {}) => new Promise((r) => execFile(process.execPath, [join(d, "cli.js"), ...args, "--json"], { env: { ...env, ...extraEnv }, timeout: 120000 }, (err, out, errOut) => {
    let json = null;
    try { json = JSON.parse(out); } catch {}
    r({ code: err ? (err.code ?? 1) : 0, json, out: out + errOut });
  }));
  h.daemonPid = () => { try { return JSON.parse(readFileSync(join(env.BB_BROWSER_HOME, "daemon.json"), "utf8")).pid; } catch { return null; } };
  h.status = async () => {
    const { token } = JSON.parse(readFileSync(join(env.BB_BROWSER_HOME, "daemon.json"), "utf8"));
    return (await fetch(`http://127.0.0.1:${httpPort}/status`, { headers: { authorization: `Bearer ${token}` } })).json();
  };
  h.connected = async () => { try { return Boolean((await h.status()).cdpConnected); } catch { return false; } };
  /** Waits until a daemon other than `not` answers and is connected; returns its pid. */
  h.newDaemon = async (not, what) => {
    for (let i = 0; i < 150; i++) {
      const pid = h.daemonPid();
      if (pid && pid !== not && alive(pid) && (await h.connected())) return daemonPids.add(pid), pid;
      await sleep(200);
    }
    throw new Error(`${what}: no new daemon came up connected (daemon.json pid ${h.daemonPid()}, before ${not})`);
  };
  /** `cdpPort: false` starts it as the tray does, without --cdp-port. */
  h.startDaemon = async (d = dist, extraEnv = {}, { cdpPort: withCdpPort = true } = {}) => {
    const log = join(dir, `daemon-${h.daemons.length}.log`);
    const child = spawn(process.execPath, [join(d, "daemon.js"), "--port", String(httpPort), ...(withCdpPort ? ["--cdp-port", String(cdpPort)] : [])], { env: { ...env, ...extraEnv }, stdio: ["ignore", "ignore", openSync(log, "a")] });
    h.daemons.push(child);
    for (let i = 0; i < 150 && !(await h.connected()); i++) await sleep(200);
    if (!(await h.connected())) throw new Error(`the daemon did not connect to the stand-in browser: ${readFileSync(log, "utf8").trim().split("\n").slice(-4).join(" | ")}`);
    daemonPids.add(child.pid);
    const pid = h.starts().at(-1)?.pid;
    assert.ok(pid, "the daemon launched the stand-in browser");
    if (!started.includes(h)) started.push(h);
    return pid;
  };
  return h;
}

/** One restart through `args`: the browser ends only once this run's snapshot is on disk, and comes back as it was. */
async function restartEndsAfterSnapshot(h, args, d, headless) {
  const before = h.starts().at(-1).pid;
  const count = h.starts().length;
  const result = await h.cli(args, d);
  assert.equal(result.code, 0, `${args.join(" ")}: ${result.out.slice(0, 400)}`);
  assert.ok(!alive(before), `the old browser ${before} was ended`);
  const [seen] = h.seenBy(before);
  assert.ok(seen, `the old browser ${before} (${h.endOf(before)?.how ?? "killed, no line"}) never saw a before-restart snapshot of this run while it ran`);
  const snap = JSON.parse(readFileSync(seen.file, "utf8"));
  assert.deepEqual(shown(snap), EXPECTED, "the snapshot shows the browser's groups, colors, collapsed state, loose and pinned tabs");
  const after = h.starts().at(-1);
  assert.equal(h.starts().length, count + 1, "one new browser runs");
  assert.ok(alive(after.pid));
  assert.equal(after.headless, headless, `the new browser is ${headless ? "headless" : "headed"}`);
  assert.deepEqual(await h.layout(), EXPECTED, "the new browser shows the same windows, groups and tabs");
  return { before, after: after.pid, end: h.endOf(before)?.how ?? "killed", file: seen.file };
}

/** `args` is refused: no browser ended, none started, the one in use still runs as it was. */
async function refusedWithoutSnapshot(h, args, d) {
  const pid = h.starts().at(-1).pid;
  const count = h.starts().length;
  const result = await h.cli(args, d);
  assert.notEqual(result.code, 0, `${args.join(" ")} was refused`);
  assert.match(JSON.stringify(result.json ?? result.out), /snapshot/i, "the refusal names the snapshot");
  assert.ok(alive(pid), "the browser still runs");
  assert.equal(h.endOf(pid), undefined, "the browser was not ended");
  assert.equal(h.starts().length, count, "no other browser was started");
  assert.ok(await h.connected(), "the daemon is still connected to it");
  assert.deepEqual(await h.layout(), EXPECTED, "the browser still shows what it showed");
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

/** Every mode switch that restarts the browser, from headless and from headed, and each refused; returns how many cases ran. */
async function modeCases(d, label) {
  let cases = 0;
  const from = (h) => (h.starts().at(-1).headless ? "headless" : "headed");
  const restart = (h, args, headless) => (cases++, check(`${label}: ${args.join(" ")} (from ${from(h)}) ends the browser only after its snapshot, and restores it`, () => restartEndsAfterSnapshot(h, args, d, headless)));
  const refused = (h, args) => (cases++, check(`${label}: without a snapshot, ${args.join(" ")} (from ${from(h)}) is refused and the browser keeps running`, () => refusedWithoutSnapshot(h, args, d)));
  const h = await harness(`${label}-modes`);
  try {
    await h.startDaemon(d);
    await restart(h, ["mode", "restart"], true);
    await restart(h, ["mode", "headed"], false);
    await restart(h, ["mode", "restart"], false);
    await restart(h, ["mode", "headless", "--native"], true);
    if (!win) {
      // On Windows `mode headless` without --native hides the window (stealth) and restarts nothing.
      await restart(h, ["mode", "headed"], false);
      await restart(h, ["mode", "headless"], true);
    }
  } finally { await stop(h); }
  const n = await harness(`${label}-refused`, { extension: false });
  try {
    await n.startDaemon(d);
    await refused(n, ["mode", "restart"]);
    await refused(n, ["mode", "headed"]);
  } finally { await stop(n); }
  const m = await harness(`${label}-refused-headed`, { extension: false, headed: true });
  try {
    await m.startDaemon(d);
    await refused(m, ["mode", "restart"]);
    await refused(m, ["mode", "headless", "--native"]);
    if (!win) await refused(m, ["mode", "headless"]);
  } finally { await stop(m); }
  return cases;
}

/** RO5: with its stand-in gone, a daemon as the tray starts it (managed only, no --cdp-port) starts another on the test's port. */
async function earlyCase() {
  const h = await harness("early");
  try {
    const first = await h.startDaemon();
    await h.cli(["daemon", "shutdown"]);
    // The next daemon takes the same HTTP port: wait for this one to let it go (slower on Windows).
    const [daemon] = h.daemons;
    if (daemon.exitCode === null && daemon.signalCode === null) {
      await Promise.race([new Promise((r) => daemon.once("exit", r)), sleep(10000).then(() => daemon.kill())]);
    }
    process.kill(first, "SIGKILL");
    for (let i = 0; i < 50 && alive(first); i++) await sleep(100);
    assert.ok(!alive(first), "the first stand-in is gone");
    const next = await h.startDaemon(dist, { MA_BROWSER_TRAY_MANAGED: "1" }, { cdpPort: false });
    assert.notEqual(next, first, "a new stand-in was started");
    assert.equal(h.starts().at(-1).port, h.cdpPort, "on the test's own port");
    assert.equal(h.starts().length, 2);
    return { first, next, port: h.cdpPort };
  } finally { await stop(h); }
}

/** A clone of this commit with the deployment's old build (dist/ is ignored, so the checkout stays clean). */
function makeClone(h) {
  const sha = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const origin = join(h.dir, "origin.git");
  const clone = join(h.dir, "deploy");
  const git = (...a) => execFileSync("git", a, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q", "--bare", origin);
  git("-C", repo, "push", "-q", origin, `${sha}:refs/heads/main`);
  git("clone", "-q", "-b", "main", origin, clone);
  cpSync(dist, join(clone, "dist"), { recursive: true });
  // pnpm keeps using the machine's store, not one under the throwaway HOME.
  const env = { ...h.env, npm_config_store_dir: execSync("pnpm store path", { encoding: "utf8" }).trim() };
  return { sha, clone, env };
}

/** Runs a program to its end; its output, and the exit code. */
const run = (file, args, env) => new Promise((r) => {
  const out = [];
  const p = spawn(file, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  p.stdout.on("data", (c) => out.push(String(c)));
  p.stderr.on("data", (c) => out.push(String(c)));
  p.on("exit", (code) => r({ code, text: out.join("") }));
});

/** The browser `pid` ran through it all untouched, and is the only one ever started. */
async function browserKept(h, pid, what) {
  assert.ok(alive(pid), `${what}: the browser still runs`);
  assert.equal(h.endOf(pid), undefined, `${what}: the browser was never ended`);
  assert.equal(h.starts().length, 1, `${what}: no second browser was started`);
  assert.deepEqual(await h.layout(), EXPECTED, `${what}: the browser still shows what it showed`);
}

async function deployLinuxCase() {
  const h = await harness("deploy");
  try {
    const { clone, env } = makeClone(h);
    const browser = await h.startDaemon();
    const oldDaemon = h.daemonPid();
    const prefix = join(h.dir, "prefix");
    const deploy = await run("bash", [join(clone, "scripts", "deploy-linux.sh"), "--prefix", prefix], env);
    assert.equal(deploy.code, 0, `deploy exit ${deploy.code}:\n${deploy.text.slice(-1500)}`);
    assert.match(deploy.text, /stopped the daemon/, deploy.text.slice(-800));
    await browserKept(h, browser, "after the deploy");
    // A real command through the installed wrapper starts the new build's daemon; it takes the browser over.
    const tabs = await run(join(prefix, "bin", "ma-browser"), ["tab", "list", "--json"], env);
    assert.equal(tabs.code, 0, tabs.text.slice(-600));
    const daemon = await h.newDaemon(oldDaemon, "after the deploy, `tab list`");
    await browserKept(h, browser, "once the new daemon runs");
    return { browser, oldDaemon, daemon, last: deploy.text.trim().split("\n").filter((l) => /deployed: /.test(l)).at(-1)?.trim() };
  } finally { await stop(h); }
}

/** install-linux.sh writes and starts the unit (twice), then deploy-linux.sh restarts it; scripts/lib/fake-systemctl.mjs applies its KillMode. */
async function deploySystemdCase() {
  const h = await harness("deploy-systemd");
  const { clone, env: base } = makeClone(h);
  const state = join(h.dir, "systemctl");
  const systemctl = `${process.execPath} ${join(repo, "scripts", "lib", "fake-systemctl.mjs")}`;
  const env = { ...base, MA_BROWSER_SYSTEMCTL: systemctl, FAKE_SYSTEMCTL_STATE: state };
  try {
    // As anyone installs: dependencies first (deploy-linux.sh does this itself).
    const deps = await run("pnpm", ["-C", clone, "install", "--frozen-lockfile"], env);
    assert.equal(deps.code, 0, deps.text.slice(-800));
    // No daemon yet: the unit's daemon launches the browser, so it is in the unit's cgroup as on omega.
    started.push(h);
    let browser = null;
    const prefix = join(h.dir, "prefix");
    // What the unit's daemon needs of this test: its homes, ports, stand-in and guard.
    const keep = ["BB_BROWSER_HOME", "BB_DAEMON_PORT", "BB_BROWSER_CDP_URL", "MA_BROWSER_MANAGED_PORT", "MA_BROWSER_ORANGE_PORT", "BB_CDP_ONLY_PORTS",
      "MA_BROWSER_EXECUTABLE", "MA_BROWSER_STANDIN_NODE", "FAKE_BROWSER_LOG", "FAKE_BROWSER_EXTENSION", "FAKE_BROWSER_SEED", "MA_BROWSER_HEADLESS",
      "MA_BROWSER_NATIVE_HEADLESS", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "NODE_OPTIONS", "MA_TEST_GUARD_LOG", "MA_TEST_GUARD_BROWSERS",
      "MA_TEST_GUARD_ALLOW", "TMP", "TEMP", "MA_E2E_TMPDIR", "DISPLAY"];
    const install = ["--prefix", prefix, ...keep.filter((k) => h.env[k]).flatMap((k) => ["--env", `${k}=${h.env[k]}`]),
      "--daemon-arg", "--port", "--daemon-arg", String(h.httpPort)];
    const steps = [];
    let daemon = h.daemonPid();
    for (const [what, file, args, expect] of [
      ["install-linux.sh (systemd unit written, started)", "install-linux.sh", install, /restarted: ma-browser-daemon/],
      ["install-linux.sh again (unit restarted)", "install-linux.sh", install, /restarted: ma-browser-daemon/],
      ["deploy-linux.sh (unit restarted)", "deploy-linux.sh", ["--prefix", prefix], /restarted: ma-browser-daemon/],
    ]) {
      const r = await run("bash", [join(clone, "scripts", file), ...args], env);
      assert.equal(r.code, 0, `${what} exit ${r.code}:\n${r.text.slice(-1500)}`);
      assert.match(r.text, expect, `${what}:\n${r.text.slice(-800)}`);
      const next = await h.newDaemon(daemon, what).catch((err) => {
        const tail = (f) => (existsSync(join(state, f)) ? readFileSync(join(state, f), "utf8").trim().split("\n").slice(-6).join("\n    ") : "(none)");
        throw new Error(`${err.message}\n  systemctl calls:\n    ${tail("calls.log")}\n  unit output:\n    ${tail("ma-browser-daemon.log")}\n  ${what} output:\n${r.text.slice(-600)}`);
      });
      assert.equal(Number(readFileSync(join(state, "ma-browser-daemon.pid"), "utf8")), next, `${what}: the unit's daemon serves`);
      browser ??= h.starts()[0]?.pid;
      assert.ok(browser, `${what}: the unit's daemon launched the browser`);
      await browserKept(h, browser, what);
      steps.push({ what, daemon: next });
      daemon = next;
    }
    assert.match(readFileSync(join(h.env.XDG_CONFIG_HOME, "systemd", "user", "ma-browser-daemon.service"), "utf8"), /^ExecStart=/m);
    return { browser, steps };
  } finally {
    await run(process.execPath, [join(repo, "scripts", "lib", "fake-systemctl.mjs"), "--user", "stop", "ma-browser-daemon"], env).catch(() => {});
    await stop(h);
  }
}

async function deployWindowsCase() {
  const h = await harness("deploy");
  try {
    const { sha, clone, env } = makeClone(h);
    const browser = await h.startDaemon();
    const oldDaemon = h.daemonPid();
    // deploy-windows.ps1 starts the real tray (test instance) inline, which runs until stopped.
    const tray = join(clone, "scripts", "windows-tray.ps1");
    const ps = (file, ...a) => run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file, ...a], env);
    const deploy = ps(join(clone, "scripts", "deploy-windows.ps1"), "-Repo", clone, "-Commit", sha);
    let done = false;
    deploy.then(() => { done = true; });
    // The tray's daemon: a new one, connected to the same browser.
    let daemon = null;
    let trayUp = null;
    for (let i = 0; i < 1500 && !done && !daemon; i++) {
      const pid = h.daemonPid();
      if (pid && pid !== oldDaemon && alive(pid) && (await h.connected())) daemonPids.add(daemon = pid);
      else await sleep(400);
    }
    if (daemon) {
      trayUp = { alive: alive(browser), starts: h.starts().length, layout: await h.layout() };
      // Both the deploy (its tray) and `-Command stop` run to their end before anything is judged.
      const stopped = await ps(tray, "-Command", "stop");
      assert.equal(stopped.code, 0, `tray -Command stop exit ${stopped.code}:\n${stopped.text.slice(-800)}`);
    }
    const { code, text } = await deploy;
    assert.ok(daemon, `the tray never brought up a new daemon connected to the browser:\n${text.slice(-1500)}`);
    assert.deepEqual(trayUp, { alive: true, starts: 1, layout: EXPECTED }, "while the tray's daemon ran, the browser was the same");
    assert.equal(code, 0, `deploy exit ${code}:\n${text.slice(-1500)}`);
    assert.match(text, /deployed: /, text.slice(-800));
    await browserKept(h, browser, "after the deploy and the tray stop");
    return { browser, oldDaemon, daemon, last: text.trim().split("\n").filter((l) => /deployed: /.test(l)).at(-1)?.trim() };
  } finally { await stop(h); }
}

try {
  await modeCases(dist, "dist");
  await check("early: a tray-managed daemon whose stand-in is gone starts another on the test's port", earlyCase);
  if (process.env.E2E_SKIP_DEPLOY !== "1") {
    if (win) await check("deploy-windows.ps1 with the tray, then tray -Command stop, leave the browser running", deployWindowsCase);
    else {
      await check("deploy-linux.sh without a unit leaves the browser running, and the next command's daemon takes it over", deployLinuxCase);
      await check("install-linux.sh (systemd, KillMode) twice and deploy-linux.sh with the unit leave the browser running", deploySystemdCase);
    }
  }
  // Self-check: the same cases on a copy whose hot swap skips the snapshot must all fail.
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
  console.log("self-check: the same cases on a copy of dist/ whose hotSwapMainBrowser skips the snapshot");
  mutantMode = true;
  let cases;
  try { cases = await modeCases(join(mutant, "dist"), "no-snapshot copy"); } finally { mutantMode = false; }
  await check("self-check: on the copy without the snapshot step, every mode case fails", () => {
    assert.equal(mutantFailures, cases, `${mutantFailures} of ${cases} cases failed on the copy`);
    return { failedOnCopy: mutantFailures };
  });
  await check("no test process connected to the user's browsers' ports or started a real browser", () => {
    const { violations, loaded } = guardLog();
    assert.equal(violations.length, 0, `${violations.length} attempt(s) refused by scripts/lib/test-guard.mjs: ${JSON.stringify(violations.slice(0, 3))}`);
    const unguarded = [...daemonPids].filter((pid) => !loaded.has(pid));
    assert.deepEqual(unguarded, [], "the guard ran in every daemon");
    return { daemons: daemonPids.size, guarded: daemonPids.size - unguarded.length };
  });
} finally {
  for (const h of started) await stop(h).catch(() => {});
  // Remove the link first: the recursive delete below must never follow it into the repository.
  try { unlinkSync(join(root, "mutant", "node_modules")); } catch {}
  removeTree(root);
}
if (failed) {
  console.log(`${failed} check(s) failed`);
  process.exitCode = 1;
}
