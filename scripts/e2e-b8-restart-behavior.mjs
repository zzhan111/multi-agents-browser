#!/usr/bin/env node
// Batch 8 item 7, tested by what happens (docs/audits/batch8-audit.md, "The restart behavior test").
// A stand-in browser (scripts/lib/fake-browser.mjs: the real extension sw.js on
// scripts/lib/fake-chrome.mjs, named chromium or chrome.exe) takes the managed browser's place;
// the real daemon, CLI, deploy and install scripts and the tray run in throwaway homes:
//   modes      every mode switch that restarts, from headless and headed, `--browser all|<id>`
//              too, ends the browser only after it saw this run's snapshot on disk; the snapshot
//              shows and loads back what the browser showed, and the new browser shows it again.
//              Windows `mode headless` (stealth) restarts nothing
//   refused    without the tab-group extension each of those is refused and the browser runs on
//   early      a tray-managed daemon whose stand-in is gone starts another on the test's port
//   deploy     deploy-linux.sh, install-linux.sh and fake-systemctl.mjs (Linux); deploy-windows.ps1
//              and the tray's reconnect, restart, stop and start (Windows): the browser keeps
//              running once every process of the step has ended, and each new daemon takes it over
//   self-check the mode cases on a copy of dist/ that skips the snapshot must all fail
// Nothing reaches the user's browsers: the stand-in's port is each daemon's managed port,
// scripts/lib/test-guard.mjs guards every node process, on Linux the test runs in its own user,
// network and PID namespaces (and refuses to run without), and on Windows it runs only on CI
// (GITHUB_ACTIONS=true) and refuses a machine with the ma-browser-tray task or a process naming
// ~/.bb-browser; the last check fails on any guard violation.
// Usage: node scripts/e2e-b8-restart-behavior.mjs [dist]   (E2E_SKIP_DEPLOY=1 skips the deploys)
// On Linux the test runs in its own namespaces; on Windows (none there) the import returns and the refusal below decides.
import "./lib/own-namespaces.mjs";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { alive, daemonStatus, endProcessesOf, freePort, processesNaming, processesWith, removeTree, sleep, useOwnTmpdir, useTestGuard } from "./lib/e2e-sessions-harness.mjs";
import { endInJob, jobHolder, jobMembers, outsideJob, useJob, windowsProcesses } from "./lib/win-job.mjs";
import { fakeChrome, SEED, shown } from "./lib/fake-chrome.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const win = process.platform === "win32";

// Windows has no namespace to run in: the test runs only on a GitHub-hosted runner (both
// GITHUB_ACTIONS=true and RUNNER_ENVIRONMENT=github-hosted, which a self-hosted runner or the
// user's machine lacks), and refuses everywhere else before it starts anything. On a hosted runner
// it also refuses where it finds ma-browser's tray task or a browser of ma-browser's own home, and
// when the process list cannot be read: a browser it cannot see is not ruled out.
if (win) {
  const why = [
    process.env.GITHUB_ACTIONS !== "true" && `this is not GitHub Actions (GITHUB_ACTIONS is ${JSON.stringify(process.env.GITHUB_ACTIONS ?? null)}, not "true")`,
    process.env.RUNNER_ENVIRONMENT !== "github-hosted" && `this is not a GitHub-hosted runner (RUNNER_ENVIRONMENT is ${JSON.stringify(process.env.RUNNER_ENVIRONMENT ?? null)}, not "github-hosted")`,
  ].filter(Boolean);
  if (!why.length) {
    if (spawnSync("schtasks", ["/Query", "/TN", "ma-browser-tray"], { windowsHide: true }).status === 0) why.push("the scheduled task ma-browser-tray exists (ma-browser is installed here)");
    const home = join(process.env.USERPROFILE ?? homedir(), ".bb-browser").toLowerCase();
    try {
      const browsers = windowsProcesses().filter((p) => p.pid !== process.pid && p.cmd.toLowerCase().includes(home));
      if (browsers.length) why.push(`a process uses ma-browser's home ${home}: ${browsers.map((p) => `${p.pid} ${p.cmd.slice(0, 160)}`).join("; ")}`);
    } catch (err) {
      why.push(`the process list could not be read (${err instanceof Error ? err.message.split("\n")[0] : String(err)}), so a browser of ma-browser's home is not ruled out`);
    }
  }
  if (why.length) {
    console.log(`FAIL refused to run: on Windows this test runs only on a GitHub-hosted CI runner without ma-browser, and here ${why.join("; ")}. Nothing was started.`);
    process.exit(1);
  }
}

const dist = resolve(process.argv[2] ?? "dist");
const fake = join(repo, "scripts", "lib", "fake-browser.mjs");
const fakeSystemctl = `${process.execPath} ${join(repo, "scripts", "lib", "fake-systemctl.mjs")}`;
useOwnTmpdir();
// Windows: every process the test starts from here on is in one Job Object, and the test ends only
// what the job holds (scripts/lib/win-job.mjs). This one starts before it, so outside it: given to
// the cleanup by pid at the end, it must be left running.
const outsider = win ? spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true }) : null;
if (win) await useJob();
/** Processes the test starts outside its job on purpose: the outsider and the job's holder. */
const unjobbed = win ? [outsider.pid, jobHolder()] : [];
/** Windows: prints what a cleanup ended (members of the job) and left (not in it, never ended). */
const cleanup = (what, r) => console.log(`  cleanup ${what}: ended ${JSON.stringify(r.ended)}${r.left.length ? `, left (not in the test's job) ${JSON.stringify(r.left)}` : ""}`);
const root = mkdtempSync(join(tmpdir(), "ma-b8rb-"));
// node under a browser's name: `pkill chromium` or `Get-Process chrome | Stop-Process` finds the stand-in.
const standinDir = join(root, "standin");
mkdirSync(standinDir);
const standinNode = join(standinDir, win ? "chrome.exe" : "chromium");
if (win) copyFileSync(process.execPath, standinNode);
else symlinkSync(process.execPath, standinNode);
const guardClean = await useTestGuard({ blockBrowsers: true, allow: standinDir });
const started = [];
/** Every daemon the test saw serve: the guard must have run in each. */
const daemonPids = new Set();

const seeded = fakeChrome();
seeded.setup(SEED.layout, SEED.groups);
const EXPECTED = seeded.layout();
const seedFile = join(root, "seed.json");
writeFileSync(seedFile, JSON.stringify(SEED));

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
    // Every systemctl call of the daemons and scripts goes to the fake, which records it.
    MA_BROWSER_SYSTEMCTL: fakeSystemctl,
    FAKE_SYSTEMCTL_STATE: join(dir, "systemctl"),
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
  h.layout = async () => (await fetch(`http://127.0.0.1:${cdpPort}/fake/layout`)).json();
  h.cli = (args, d = dist, extraEnv = {}) => new Promise((r) => execFile(process.execPath, [join(d, "cli.js"), ...args, "--json"], { env: { ...env, ...extraEnv }, timeout: 120000 }, (err, out, errOut) => {
    let json = null;
    try { json = JSON.parse(out); } catch {}
    r({ code: err ? (err.code ?? 1) : 0, json, out: out + errOut });
  }));
  h.daemonPid = () => { try { return JSON.parse(readFileSync(join(env.BB_BROWSER_HOME, "daemon.json"), "utf8")).pid; } catch { return null; } };
  h.connected = async () => { try { return Boolean((await daemonStatus(env.BB_BROWSER_HOME, httpPort)).cdpConnected); } catch { return false; } };
  // tray.pid is `pid<TAB>program file<TAB>start time`.
  h.trayPid = () => { try { return Number(readFileSync(join(env.BB_BROWSER_HOME, "browser", "tray.pid"), "utf8").split("\t")[0]) || null; } catch { return null; } };
  /** Waits until a daemon other than `not` answers and is connected; returns its pid. */
  h.newDaemon = async (not, what, ms = 30000) => {
    for (const t = Date.now() + ms; Date.now() < t; ) {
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
  /** The browser's ID, as `mode status` lists it. */
  h.browserId = async (d) => {
    const { json } = await h.cli(["mode", "status"], d);
    const id = json?.browsers?.find((m) => m.default)?.id;
    assert.ok(id, `mode status names the browser: ${JSON.stringify(json).slice(0, 300)}`);
    return id;
  };
  /**
   * Waits, at most 30 s, until no process of this harness runs but those in `keep` (the browser,
   * the daemon, the tray): what a step left behind (a delayed kill) has then done its work.
   */
  h.settled = async (what, keep) => {
    const others = () => (win ? [...jobMembers().keys()] : processesWith([`BB_BROWSER_HOME=${env.BB_BROWSER_HOME}`]))
      .filter((pid) => pid !== process.pid && !unjobbed.includes(pid) && alive(pid) && !descends(pid, keep));
    // Quiet twice in a row, 200 ms apart.
    for (let i = 0, quiet = 0; i < 150 && quiet < 2; i++) { quiet = others().length ? 0 : quiet + 1; await sleep(200); }
    const left = others();
    assert.deepEqual(left, [], `${what}: processes of the step still run 30 s after it:\n${describe(left)}`);
  };
  return h;
}

/** The parent of `pid` (Windows: as the job lists it). */
const parentOf = (pid) => {
  if (win) return jobMembers().get(pid) ?? 0;
  try { return Number(readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "").split(" ")[1]); } catch { return 0; }
};
/** Each of `pids` with its parent and command line, for a failure message. */
function describe(pids) {
  if (!pids.length) return "";
  let lines = [];
  if (win) {
    try { lines = windowsProcesses().filter((p) => pids.includes(p.pid)).map((p) => `${p.pid} (parent ${p.parent}): ${p.cmd}`); } catch (err) { lines = [`${pids.join(", ")} (process list unreadable: ${err.message})`]; }
  } else {
    for (const pid of pids) try { lines.push(`${pid} (parent ${parentOf(pid)}): ${readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim()}`); } catch {}
  }
  return lines.map((l) => `  ${l.slice(0, 400)}`).join("\n");
}

/** Whether `pid` is one of `keep` or runs under one of them (the daemon's PowerShell helper). */
const descends = (pid, keep) => {
  for (let p = pid, i = 0; p > 1 && i < 64; p = parentOf(p), i++) if (keep.includes(p)) return true;
  return false;
};

/** What `pid`'s stand-in logged, in order: the snapshot it saw before anything ended it, and how it ended. */
function seenBeforeEnd(h, pid) {
  const events = h.log().filter((e) => e.pid === pid);
  const end = events.findIndex((e) => e.event === "ended");
  const seen = events.findIndex((e) => e.event === "snapshot-seen");
  return { seen: seen >= 0 && (end < 0 || seen < end) ? events[seen] : null, end: end >= 0 ? events[end].how : "killed, no line", late: seen > end && end >= 0 };
}

/** How often closeManagedBrowser closed the browser, by the line it logs each time, in h's daemon logs. */
const closesLogged = (h) => readdirSync(h.dir).filter((f) => /^daemon-\d+\.log$/.test(f))
  .reduce((n, f) => n + (readFileSync(join(h.dir, f), "utf8").match(/\[Daemon\] Closing the managed browser \S+ \(close \d+ of this daemon\) after its snapshot/g)?.length ?? 0), 0);

/** One restart through `args`: the browser ends only once this run's snapshot is on disk, and comes back as it was. */
async function restartEndsAfterSnapshot(h, args, d, headless) {
  const before = h.starts().at(-1).pid;
  const count = h.starts().length;
  const closes = closesLogged(h);
  const result = await h.cli(args, d);
  assert.equal(result.code, 0, `${args.join(" ")}: ${result.out.slice(0, 400)}`);
  assert.ok(!alive(before), `the old browser ${before} was ended`);
  const { seen, end, late } = seenBeforeEnd(h, before);
  // Counted in the product: the close went through closeManagedBrowser, once, and was Browser.close.
  assert.equal(closesLogged(h) - closes, 1, `${args.join(" ")} closed the browser through closeManagedBrowser once`);
  assert.equal(end, "Browser.close", `the old browser ended by Browser.close, not ${end}`);
  assert.ok(seen, `the old browser ${before} (${end}) saw no before-restart snapshot of this run before it was ended${late ? " (one appeared only after)" : ""}`);
  const snap = JSON.parse(readFileSync(seen.file, "utf8"));
  assert.deepEqual(shown(snap), EXPECTED, "the snapshot shows the browser's groups, colors, collapsed state, loose and pinned tabs");
  const after = h.starts().at(-1);
  assert.equal(h.starts().length, count + 1, "one new browser runs");
  assert.ok(alive(after.pid));
  assert.equal(after.headless, headless, `the new browser is ${headless ? "headless" : "headed"}`);
  assert.deepEqual(await h.layout(), EXPECTED, "the new browser shows the same windows, groups and tabs");
  // The file loads back (`tab compare` reads it as `tab restore` does) and matches a snapshot of
  // the new browser, titles included: a different title is listed as page state.
  const now = await h.cli(["tab", "snapshot"], d);
  assert.equal(now.code, 0, now.out.slice(0, 300));
  const cmp = await h.cli(["tab", "compare", seen.file, now.json.data.snapshotFile], d);
  assert.equal(cmp.code, 0, `the snapshot loads back: ${cmp.out.slice(0, 300)}`);
  const { identical, differences, pageState } = cmp.json.data.snapshotReport;
  assert.ok(identical, `the new browser matches the snapshot: ${differences.join("; ")}`);
  assert.deepEqual(pageState.slice(1), [], "every tab has the title it had");
  return { before, after: after.pid, end, file: seen.file };
}

/** `args` is refused: no browser ended, none started, the one in use still runs as it was. */
async function refusedWithoutSnapshot(h, args, d) {
  const pid = h.starts().at(-1).pid;
  const count = h.starts().length;
  const closes = closesLogged(h);
  const result = await h.cli(args, d);
  assert.notEqual(result.code, 0, `${args.join(" ")} was refused`);
  assert.equal(closesLogged(h), closes, "closeManagedBrowser closed nothing");
  assert.match(JSON.stringify(result.json ?? result.out), /snapshot|read the tabs/i, "the refusal names the snapshot");
  await browserKept(h, pid, args.join(" "), count);
  assert.ok(await h.connected(), "the daemon is still connected to it");
  return { error: result.json?.error ?? result.out.slice(0, 120) };
}

async function stop(h) {
  await h.cli(["daemon", "shutdown"]).catch(() => {});
  for (const d of h.daemons) if (d.exitCode === null) d.kill();
  const standins = h.starts().map(({ pid }) => pid).filter(alive);
  if (win) { if (standins.length) cleanup("stand-ins", endInJob(standins)); }
  else for (const pid of standins) process.kill(pid, "SIGTERM");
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
    await restart(h, ["mode", "headed", "--browser", "all"], false);
    await restart(h, ["mode", "headless", ...(win ? ["--native"] : []), "--browser", "all"], true);
    const id = await h.browserId(d);
    await restart(h, ["mode", "headed", "--browser", id], false);
    if (win) {
      // Hiding the window (stealth) restarts nothing; a copy that skips the snapshot does the same.
      if (!mutantMode) {
        await check(`${label}: mode headless (from headed, Windows stealth) keeps the browser running`, async () => {
          const pid = h.starts().at(-1).pid;
          const r = await h.cli(["mode", "headless"], d);
          assert.equal(r.code, 0, r.out.slice(0, 400));
          await browserKept(h, pid, "mode headless", h.starts().length);
        });
      }
    }
    await restart(h, ["mode", "headless", ...(win ? ["--native"] : []), "--browser", await h.browserId(d)], true);
  } finally { await stop(h); }
  const n = await harness(`${label}-refused`, { extension: false });
  try {
    await n.startDaemon(d);
    // Each restart above logged exactly one close of closeManagedBrowser, and its unit tests show it
    // refuses every bad snapshot; so one refusal per start state, and --browser all (its own error
    // path), show the refusal reaches the caller and leaves the browser running.
    await refused(n, ["mode", "restart"]);
    await refused(n, ["mode", "headed", "--browser", "all"]);
  } finally { await stop(n); }
  const m = await harness(`${label}-refused-headed`, { extension: false, headed: true });
  try {
    await m.startDaemon(d);
    await refused(m, ["mode", "headless", "--native"]);
  } finally { await stop(m); }
  return cases;
}

/** RO5: with its stand-in gone, a daemon as the tray starts it (managed only, no --cdp-port) starts another on the test's port. */
async function earlyCase() {
  const h = await harness("early");
  try {
    const first = await h.startDaemon();
    await h.cli(["daemon", "shutdown"]);
    if (win) assert.deepEqual(endInJob([first]).ended, [first], "the first stand-in is in the test's job and was ended");
    else process.kill(first, "SIGKILL");
    for (let i = 0; i < 50 && alive(first); i++) await sleep(100);
    assert.ok(!alive(first), "the first stand-in is gone");
    const next = await h.startDaemon(dist, { MA_BROWSER_TRAY_MANAGED: "1" }, { cdpPort: false });
    assert.notEqual(next, first, "a new stand-in was started");
    assert.equal(h.starts().at(-1).port, h.cdpPort, "on the test's own port");
    assert.equal(h.starts().length, 2);
    return { first, next, port: h.cdpPort };
  } finally { await stop(h); }
}

/**
 * The store the repository's own node_modules came from, as the packageManager pnpm recorded it
 * (node_modules/.modules.yaml), without its version folder: that pnpm adds it again. Another pnpm
 * on PATH (pnpm 12 names store/v11) would send the deploy's offline install to an empty store.
 */
function pnpmStore() {
  const modules = readFileSync(join(repo, "node_modules", ".modules.yaml"), "utf8");
  const wanted = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).packageManager;
  const used = /^packageManager: (\S+)/m.exec(modules)?.[1];
  assert.equal(used, wanted, `node_modules was installed by ${used}, not the packageManager ${wanted}: run pnpm install with ${wanted}`);
  const store = /^storeDir: (.+)$/m.exec(modules)?.[1]?.trim();
  assert.ok(store, "node_modules/.modules.yaml names its store");
  return dirname(store);
}

/** A clone of this commit with the deployment's old build (dist/ is ignored, so the checkout stays clean). */
function makeClone(h) {
  const sha = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const origin = join(h.dir, "origin.git");
  const clone = join(h.dir, "deploy");
  const git = (...a) => execFileSync("git", a, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q", "--bare", origin);
  // No background gc after the push: it rewrites files the clone below hard-links.
  git("-C", origin, "config", "receive.autogc", "false");
  git("-C", repo, "push", "-q", origin, `${sha}:refs/heads/main`);
  git("clone", "-q", "-b", "main", origin, clone);
  cpSync(dist, join(clone, "dist"), { recursive: true });
  // pnpm keeps using the machine's store and its own pnpm versions (the packageManager one), not
  // ones under the throwaway homes, and asks no registry (on Linux the test has no network).
  const pnpmHome = process.env.PNPM_HOME || (win ? join(process.env.LOCALAPPDATA, "pnpm") : join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "pnpm"));
  // turbo's strict env mode would drop PNPM_HOME for each package's build.
  const env = { ...h.env, PNPM_HOME: pnpmHome, npm_config_store_dir: pnpmStore(), npm_config_prefer_offline: "true", TURBO_ENV_MODE: "loose", TURBO_TELEMETRY_DISABLED: "1" };
  return { sha, clone, env };
}

/**
 * Runs a program to its end, at most `timeout` ms (then it and its descendants are ended and
 * `code` is "timeout"); its output, and the exit code. `stopIf` is asked every 500 ms and ends
 * it early with its answer as the code.
 */
function run(file, args, env, { timeout = 600000, stopIf = null } = {}) {
  return new Promise((r) => {
    const out = [];
    const p = spawn(file, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    p.stdout.on("data", (c) => out.push(String(c)));
    p.stderr.on("data", (c) => out.push(String(c)));
    let reason = null;
    const end = (why) => {
      if (reason) return;
      reason = why;
      if (win) cleanup(`${file} (${why})`, endInJob(null, { tree: p.pid }));
      else p.kill("SIGKILL");
    };
    const timer = setTimeout(() => end("timeout"), timeout);
    const poll = stopIf && setInterval(async () => { const why = await stopIf(); if (why) end(why); }, 500);
    p.on("exit", (code) => { clearTimeout(timer); clearInterval(poll); r({ code: reason ?? code, text: out.join("") }); });
  });
}

/** The browser `pid` ran through it all untouched, and is the only one since `count` were started. */
async function browserKept(h, pid, what, count = 1) {
  assert.ok(alive(pid), `${what}: the browser still runs`);
  assert.equal(h.endOf(pid), undefined, `${what}: the browser was never ended`);
  assert.equal(h.starts().length, count, `${what}: no other browser was started`);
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
    await h.settled("the deploy", [browser]);
    await browserKept(h, browser, "after the deploy");
    // A real command through the installed wrapper starts the new build's daemon; it takes the browser over.
    const tabs = await run(join(prefix, "bin", "ma-browser"), ["tab", "list", "--json"], env);
    assert.equal(tabs.code, 0, tabs.text.slice(-600));
    const daemon = await h.newDaemon(oldDaemon, "after the deploy, `tab list`");
    await browserKept(h, browser, "once the new daemon runs");
    return { browser, oldDaemon, daemon, last: deploy.text.trim().split("\n").filter((l) => /deployed: /.test(l)).at(-1)?.trim() };
  } finally { await stop(h); }
}

/**
 * install-linux.sh writes and starts the unit (twice), deploy-linux.sh restarts it, and
 * install-linux.sh moves a daemon started outside the unit into it; scripts/lib/fake-systemctl.mjs
 * applies the unit's KillMode and records a start that finds the port still taken.
 */
async function deploySystemdCase() {
  const h = await harness("deploy-systemd");
  const { clone, env } = makeClone(h);
  const state = h.env.FAKE_SYSTEMCTL_STATE;
  const calls = () => (existsSync(join(state, "calls.log")) ? readFileSync(join(state, "calls.log"), "utf8").trim().split("\n") : []);
  try {
    // As anyone installs: dependencies first (deploy-linux.sh does this itself).
    const deps = await run("pnpm", ["-C", clone, "install", "--frozen-lockfile"], env);
    assert.equal(deps.code, 0, deps.text.slice(-800));
    // No daemon yet: the unit's daemon launches the browser, so it is in the unit's cgroup as on omega.
    started.push(h);
    let browser = null;
    const prefix = join(h.dir, "prefix");
    // What the unit's daemon needs of this test: its homes, ports, stand-in, systemctl and guard.
    const mine = Object.keys(h.env).filter((k) => /^(BB_|MA_|FAKE_|XDG_)|^(NODE_OPTIONS|TMP|TEMP|DISPLAY)$/.test(k));
    const install = ["--prefix", prefix, ...mine.flatMap((k) => ["--env", `${k}=${h.env[k]}`]), "--daemon-arg", "--port", "--daemon-arg", String(h.httpPort)];
    const steps = [];
    let daemon = h.daemonPid();
    for (const [what, file, args, first] of [
      ["install-linux.sh (systemd unit written, started)", "install-linux.sh", install],
      ["install-linux.sh again (unit restarted)", "install-linux.sh", install],
      ["deploy-linux.sh (unit restarted)", "deploy-linux.sh", ["--prefix", prefix]],
      // The unit stopped, a command's daemon outside it: install shuts that one down and starts the unit.
      ["install-linux.sh after a daemon outside the unit", "install-linux.sh", install, async () => {
        assert.equal((await run("bash", ["-c", `${fakeSystemctl} --user stop ma-browser-daemon`], env)).code, 0);
        assert.equal((await h.cli(["tab", "list"])).code, 0);
        daemon = await h.newDaemon(daemon, "a command's daemon outside the unit");
      }],
    ]) {
      await first?.();
      // A command every 20 ms all through the handover (as an agent keeps working during a
      // deploy): none may start a daemon of its own in the gap between the old daemon and the unit's.
      let hammering = true;
      let commands = 0;
      const hammer = (async () => { while (hammering) { commands++; void h.cli(["tab", "list"]).catch(() => {}); await sleep(20); } })();
      const r = await run("bash", [join(clone, "scripts", file), ...args], env);
      hammering = false;
      await hammer;
      assert.equal(r.code, 0, `${what} exit ${r.code}:\n${r.text.slice(-1500)}`);
      assert.match(r.text, /restarted: ma-browser-daemon/, `${what}:\n${r.text.slice(-800)}`);
      const next = await h.newDaemon(daemon, what).catch((err) => {
        const tail = (f) => (existsSync(join(state, f)) ? readFileSync(join(state, f), "utf8").trim().split("\n").slice(-6).join("\n    ") : "(none)");
        throw new Error(`${err.message}\n  systemctl calls:\n    ${tail("calls.log")}\n  unit output:\n    ${tail("ma-browser-daemon.log")}\n  ${what} output:\n${r.text.slice(-600)}`);
      });
      assert.equal(Number(readFileSync(join(state, "ma-browser-daemon.pid"), "utf8")), next, `${what}: the unit's daemon serves`);
      assert.deepEqual(calls().filter((c) => c.startsWith('["(')), [], `${what}: the unit started at once, its port free`);
      await sleep(1500);
      // The daemon before frees its port first and exits a little later (slower on CI runners):
      // it may take up to 10 s. Any other daemon was started during the step, which must not be.
      const others = () => processesWith([`BB_BROWSER_HOME=${h.env.BB_BROWSER_HOME}`]).filter((pid) => { try { return pid !== next && /daemon\.js/.test(readFileSync(`/proc/${pid}/cmdline`, "utf8")); } catch { return false; } });
      for (let i = 0; i < 100 && others().includes(daemon); i++) await sleep(100);
      const left = others().map((pid) => (pid === daemon ? `${pid} (the daemon before it, still running 10 s later)` : `${pid} (a daemon started during it)`));
      assert.deepEqual(left, [], `${what}: ${commands} commands during it, and only the unit's daemon ${next} runs`);
      assert.equal(Number(readFileSync(join(state, "ma-browser-daemon.pid"), "utf8")), next, `${what}: the unit's daemon still serves after the commands`);
      browser ??= h.starts()[0]?.pid;
      assert.ok(browser, `${what}: the unit's daemon launched the browser`);
      await h.settled(what, [browser, next]);
      await browserKept(h, browser, what);
      steps.push({ what, daemon: next, commands });
      daemon = next;
    }
    assert.match(readFileSync(join(h.env.XDG_CONFIG_HOME, "systemd", "user", "ma-browser-daemon.service"), "utf8"), /^ExecStart=/m);
    return { browser, steps };
  } finally {
    await run("bash", ["-c", `${fakeSystemctl} --user stop ma-browser-daemon`], env).catch(() => {});
    await stop(h);
  }
}

/** Starts scripts/lib/stuck-daemon.mjs answering POST /shutdown as `mode` says; resolves once it listens. */
async function stuckDaemon(env, mode = "200", more = {}) {
  const p = spawn(process.execPath, [join(repo, "scripts", "lib", "stuck-daemon.mjs")], { env: { ...env, STUCK_DAEMON_SHUTDOWN: mode, ...more }, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  await new Promise((r, j) => { p.stdout.once("data", r); p.once("exit", () => j(new Error("the stuck daemon exited"))); });
  daemonPids.add(p.pid);
  return p;
}
const ended = async (p) => { if (p && p.exitCode === null && p.signalCode === null) { const gone = new Promise((r) => p.once("exit", r)); p.kill(); await gone; } };

/**
 * B8r7 item 6, B8r8 F-3: `daemon shutdown` exits 1 unless the daemon's port is free and its process
 * has exited. A daemon that answers 500, drops the connection or never answers, and keeps its port,
 * did not stop; nor did one that closes its port and keeps running, nor one on the new daemon's port
 * (BB_DAEMON_PORT) that a stale or missing daemon.json does not name. One that drops the connection
 * as it exits did stop; a daemon.json whose port nobody listens on, with nothing on BB_DAEMON_PORT
 * either, is "not running".
 */
async function shutdownModesCase() {
  const h = await harness("shutdown-modes");
  const results = {};
  const onPort = { STUCK_DAEMON_PORT: h.env.BB_DAEMON_PORT };
  const cases = [["500"], ["drop"], ["hang"], ["close-stay", {}, /is free but pid \d+, which listened there, still runs/],
    ["stale daemon.json", { ...onPort, STUCK_DAEMON_JSON: "stale" }, /is taken by pid \d+, but daemon.json names port \d+, so it could not be asked to stop/],
    ["missing daemon.json", { ...onPort, STUCK_DAEMON_JSON: "missing" }, /is taken by pid \d+, but daemon.json is missing/]];
  for (const [mode, more = {}, why = /The daemon did not stop/] of cases) {
    rmSync(join(h.env.BB_BROWSER_HOME, "daemon.json"), { force: true });
    const stuck = await stuckDaemon(h.env, more.STUCK_DAEMON_JSON ? "200" : mode, more);
    try {
      const t = Date.now();
      const r = await h.cli(["daemon", "shutdown"]);
      assert.equal(r.code, 1, `shutdown over a daemon that answers ${mode}: exit ${r.code}\n${r.out}`);
      assert.match(r.out, /The daemon did not stop/, `${mode}: ${r.out}`);
      assert.match(r.out, why, `${mode}: ${r.out}`);
      assert.ok(alive(stuck.pid), `${mode}: the stuck daemon still runs`);
      results[mode] = { exit: r.code, seconds: Math.round((Date.now() - t) / 1000) };
    } finally { await ended(stuck); }
  }
  const leaving = await stuckDaemon(h.env, "drop-exit");
  const r = await h.cli(["daemon", "shutdown"]);
  assert.deepEqual([r.code, r.json], [0, { stopped: true }], `a daemon that drops the connection as it exits has stopped: ${r.out}`);
  await new Promise((res) => (leaving.exitCode !== null ? res() : leaving.once("exit", res)));
  // daemon.json is left behind (the stuck daemon does not remove it) and nothing listens on its port.
  const stale = await h.cli(["daemon", "shutdown"]);
  assert.deepEqual([stale.code, stale.json], [0, { stopped: false }], `nothing on daemon.json's port: not running, ${stale.out}`);
  return { ...results, "drop-exit": "stopped", stale: "not running" };
}

/**
 * B8r6 items 4 and 5, B8r7 items 6 and 7: a deploy or install that fails at any step after it
 * changed something exits 1, says "Already done:" with every change, and never says "stopped
 * the daemon" or "restarted": a daemon that does not stop (200 and kept running, 500, a dropped
 * connection), a unit whose own daemon never answers while the old one still does, a failed
 * build, a unit directory it cannot write and a failed `systemctl restart`. magpie is a stand-in
 * that records its calls, over a library.json of the test's own.
 */
async function deployFailuresCase() {
  const h = await harness("deploy-failures");
  const { clone, env } = makeClone(h);
  const prefix = join(h.dir, "prefix");
  const silent = join(h.dir, "silent-systemctl.sh");
  const silentLog = join(h.dir, "silent-systemctl.log");
  writeFileSync(silent, `#!/bin/sh\necho "$*" >> '${silentLog}'\nexit 0\n`, { mode: 0o755 });
  const magpieLog = join(h.dir, "magpie.log");
  writeFileSync(join(h.dir, "magpie.sh"), `#!/bin/sh\necho "$*" >> '${magpieLog}'\n`, { mode: 0o755 });
  env.MA_BROWSER_MAGPIE = `sh ${join(h.dir, "magpie.sh")}`;
  const library = join(env.XDG_CONFIG_HOME, "magpie", "library.json");
  mkdirSync(dirname(library), { recursive: true });
  writeFileSync(library, JSON.stringify({ mcp: [{ name: "ma-browser", command: "node", args: [join(clone, "packages", "mcp", "dist", "index.js")] }] }));
  const steps = [];
  const step = async (what, file, args, extraEnv, expect, listed = []) => {
    const t = Date.now();
    const r = await run("bash", [join(clone, "scripts", file), ...args], { ...env, ...extraEnv });
    assert.equal(r.code, 1, `${what}: exit ${r.code}, not 1:\n${r.text.slice(-1500)}`);
    assert.match(r.text, expect, `${what}:\n${r.text.slice(-1200)}`);
    const done = r.text.split("\n").find((l) => l.includes("Already done: ")) ?? "";
    assert.ok(done, `${what}: it lists what it changed:\n${r.text.slice(-1200)}`);
    for (const l of listed) assert.match(done, l, `${what}: "Already done" names it`);
    // deploy-linux.sh runs install-linux.sh, which says "installed:" when its own part went well.
    assert.doesNotMatch(r.text, file === "deploy-linux.sh" ? /stopped the daemon;|restarted: ma-browser-daemon|^deployed: /m : /stopped the daemon;|restarted: ma-browser-daemon|^installed: /m, `${what}: no success line`);
    steps.push({ what, exit: r.code, seconds: Math.round((Date.now() - t) / 1000), said: done.trim().slice(0, 400) });
  };
  const calls = join(env.FAKE_SYSTEMCTL_STATE, "calls.log");
  let stuck = await stuckDaemon(env, "200");
  try {
    // No unit: deploy-linux.sh stops the daemon with `daemon shutdown`, which fails after 10 s.
    await step("deploy-linux.sh, no unit, a daemon that says it stops and does not", "deploy-linux.sh", ["--prefix", prefix], {}, /deploy-linux: the daemon did not stop/,
      [/built .*dist/, /copied node .* to .*lib\/ma-browser\/node/, /wrote the commands/, /replaced the read-only skill copy .*share\/ma-browser\/skills\/ma-browser/, /changed magpie's library .*library\.json/, /ran magpie library sync/]);
    assert.match(readFileSync(magpieLog, "utf8"), /^library sync$/m, "the stand-in magpie was called, never the real one");
    await ended(stuck);
    stuck = await stuckDaemon(env, "500");
    await step("deploy-linux.sh, no unit, a daemon that answers 500", "deploy-linux.sh", ["--prefix", prefix], {}, /deploy-linux: the daemon did not stop/, [/built .*dist/]);
    await ended(stuck);
    // The unit is not running, a daemon outside it is and does not stop: install must not start the unit.
    stuck = await stuckDaemon(env, "drop");
    await step("install-linux.sh, a daemon outside the unit that drops the connection", "install-linux.sh", ["--prefix", prefix], {}, /install-linux: the daemon running outside systemd did not stop/,
      [/wrote the commands/, /replaced the read-only skill copy/, /wrote the unit .*ma-browser-daemon\.service/, /enabled ma-browser-daemon/]);
    assert.ok(!readFileSync(calls, "utf8").includes('"restart"'), "the unit was not restarted");
    assert.ok(alive(stuck.pid), "the stuck daemon still runs (nothing ended it)");
    await ended(stuck);
    // The unit is active and restarted and its own daemon never starts, while an old daemon keeps
    // the port and answers "running": that is not the unit's daemon (its MainPID), so both fail.
    stuck = await stuckDaemon(env, "200");
    const quiet = { MA_BROWSER_SYSTEMCTL: `sh ${silent}` };
    await step("install-linux.sh, the unit restarted while an old daemon keeps the port", "install-linux.sh", ["--prefix", prefix], quiet, /install-linux: ma-browser-daemon was restarted but its own daemon \(MainPID none\) did not answer as running commit [0-9a-f]{40} within 30 s/, [/restarted ma-browser-daemon/]);
    await step("deploy-linux.sh, the unit restarted while an old daemon keeps the port", "deploy-linux.sh", ["--prefix", prefix], quiet, /deploy-linux: ma-browser-daemon was restarted but its own daemon \(MainPID none\) did not answer as running commit [0-9a-f]{40} within 30 s/, [/restarted ma-browser-daemon/]);
  } finally {
    await ended(stuck);
  }
  rmSync(join(env.BB_BROWSER_HOME, "daemon.json"), { force: true });
  // The unit is active and restarted, and no daemon answers at all.
  const quiet = { MA_BROWSER_SYSTEMCTL: `sh ${silent}` };
  await step("install-linux.sh, the unit's daemon never answers", "install-linux.sh", ["--prefix", prefix], quiet, /install-linux: ma-browser-daemon was restarted but its own daemon .* did not answer as running commit [0-9a-f]{40} within 30 s/);
  await step("deploy-linux.sh, the unit's daemon never answers", "deploy-linux.sh", ["--prefix", prefix], quiet, /deploy-linux: ma-browser-daemon was restarted but its own daemon .* did not answer as running commit [0-9a-f]{40} within 30 s/);
  assert.equal(readFileSync(silentLog, "utf8").split("\n").filter((l) => /^--user restart ma-browser-daemon$/.test(l)).length, 4, "each asked for the restart");
  // A failed build: pnpm answers everything but `build`.
  const fakeBin = join(h.dir, "fake-bin");
  mkdirSync(fakeBin, { recursive: true });
  const pnpm = execFileSync("sh", ["-c", "command -v pnpm"], { env, encoding: "utf8" }).trim();
  writeFileSync(join(fakeBin, "pnpm"), `#!/bin/sh\nfor a in "$@"; do [ "$a" = build ] && { echo "pnpm build: broken on purpose" >&2; exit 1; }; done\nexec '${pnpm}' "$@"\n`, { mode: 0o755 });
  await step("deploy-linux.sh whose build fails", "deploy-linux.sh", ["--prefix", prefix], { PATH: `${fakeBin}:${env.PATH}` }, /deploy-linux: failed \(exit 1; the last command run: .*build\)/, [/installed the dependencies/]);
  // A unit directory it cannot write.
  const unitDir = join(env.XDG_CONFIG_HOME, "systemd", "user");
  mkdirSync(unitDir, { recursive: true });
  chmodSync(unitDir, 0o555);
  try {
    // B8r8 F-6: it names the write that failed, not the mkdir before it.
    await step("install-linux.sh that cannot write its unit", "install-linux.sh", ["--prefix", prefix], {}, /install-linux: failed \(exit 1; the last command run: unit_text > "\$unit\.tmp\.\$\$"\)/, [/wrote the commands/, /replaced the read-only skill copy/]);
  } finally { chmodSync(unitDir, 0o755); }
  // `systemctl restart` fails.
  const failing = join(h.dir, "failing-systemctl.sh");
  writeFileSync(failing, `#!/bin/sh\ncase "$*" in *restart*) echo "Job for ma-browser-daemon.service failed" >&2; exit 1;; *is-active*) exit 3;; esac\nexit 0\n`, { mode: 0o755 });
  await step("install-linux.sh whose systemctl restart fails", "install-linux.sh", ["--prefix", prefix], { MA_BROWSER_SYSTEMCTL: `sh ${failing}` }, /install-linux: failed \(exit 1; the last command run: .*restart/, [/wrote the unit/, /enabled ma-browser-daemon/]);
  // B8r8 F-5: a failed `magpie library sync` ends the run and says it changed the library.
  writeFileSync(library, JSON.stringify({ mcp: [{ name: "ma-browser", command: "node", args: [join(clone, "packages", "mcp", "dist", "index.js")] }] }));
  writeFileSync(join(h.dir, "magpie-fails.sh"), `#!/bin/sh\necho "$*" >> '${magpieLog}'\necho "magpie: sync failed" >&2\nexit 1\n`, { mode: 0o755 });
  await step("install-linux.sh whose magpie library sync fails", "install-linux.sh", ["--no-systemd", "--prefix", prefix], { MA_BROWSER_MAGPIE: `sh ${join(h.dir, "magpie-fails.sh")}` },
    /install-linux: failed \(exit 1; the last command run: "\$\{magpie_cmd\[@\]\}" library sync > \/dev\/null\)/, [/changed magpie's library/]);
  // B8r8 F-4: the daemon on the port has the unit's MainPID, but says it is not running (P2) or
  // runs an older commit (P3). Neither is this deploy's daemon.
  const pidFile = join(h.dir, "main-pid");
  const mainPid = join(h.dir, "mainpid-systemctl.sh");
  writeFileSync(mainPid, `#!/bin/sh\ncase "$*" in *MainPID*) cat '${pidFile}';; *is-active*) exit 0;; esac\nexit 0\n`, { mode: 0o755 });
  for (const [what, file, status] of [["P2: says it is not running", "install-linux.sh", { running: false }], ["P3: runs an older commit", "deploy-linux.sh", { commit: "a69515fce90ef415403fe0f1852e3a729f8df896" }]]) {
    const old = await stuckDaemon(env, "200", { STUCK_DAEMON_STATUS: JSON.stringify(status) });
    try {
      writeFileSync(pidFile, `${old.pid}\n`);
      await step(`${file}, the unit's MainPID answers but ${what}`, file, ["--prefix", prefix], { MA_BROWSER_SYSTEMCTL: `sh ${mainPid}` },
        new RegExp(`${file.replace(".sh", "")}: ma-browser-daemon was restarted but its own daemon \\(MainPID ${old.pid}\\) did not answer as running commit [0-9a-f]{40} within 30 s`), [/restarted ma-browser-daemon/]);
    } finally { await ended(old); }
  }
  return { steps };
}

/** B8r6 item 4 and B8r7 item 6 on Windows: `windows-tray.ps1 -Command stop` exits 1 when `daemon shutdown` fails. */
async function trayStopStuckDaemonCase() {
  const h = await harness("tray-stop-stuck");
  const said = {};
  for (const mode of ["200", "drop"]) {
    const stuck = await stuckDaemon(h.env, mode);
    try {
      const r = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(repo, "scripts", "windows-tray.ps1"), "-Command", "stop"], h.env, { timeout: 120000 });
      assert.equal(r.code, 1, `tray -Command stop over a daemon that answers ${mode} and does not stop: exit ${r.code}\n${r.text.slice(-1000)}`);
      assert.match(r.text, /daemon shutdown failed \(exit 1\): the daemon still runs\. Already done: /, r.text.slice(-1000));
      assert.doesNotMatch(r.text, /^stopped; /m, "no success line");
      assert.ok(alive(stuck.pid), "the stuck daemon still runs");
      said[mode] = r.text.split("\n").find((l) => /daemon shutdown failed/.test(l))?.trim();
    } finally {
      // Started by this process and ended through its own handle.
      await ended(stuck);
    }
  }
  return said;
}

/** B8r7 item 7 on Windows: deploy-windows.ps1 whose pnpm install fails after the tray stop says what it already did. */
async function deployWindowsInstallFailsCase() {
  const h = await harness("deploy-fails");
  started.push(h);
  try {
    const { sha, clone, env } = makeClone(h);
    const fakeBin = join(h.dir, "fake-bin");
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, "pnpm.cmd"), "@echo pnpm: broken on purpose 1>&2\r\n@exit /b 1\r\n");
    const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
    env[pathKey] = `${fakeBin};${env[pathKey]}`;
    const r = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(clone, "scripts", "deploy-windows.ps1"), "-Repo", clone, "-Commit", sha], env, { timeout: 300000 });
    assert.equal(r.code, 1, `deploy-windows.ps1 with a failing pnpm: exit ${r.code}\n${r.text.slice(-1500)}`);
    assert.match(r.text, /deploy-windows: pnpm install failed \(exit 1\)\. Already done: the code is at [0-9a-f]+ \(was [0-9a-f]+\); the tray and the daemon are stopped and tray-stopped is written, so ensure is paused\./, r.text.slice(-1500));
    assert.doesNotMatch(r.text, /deployed: /, "no success line");
    return { said: r.text.split("\n").find((l) => l.includes("Already done: "))?.trim() };
  } finally { await stop(h); }
}

/**
 * deploy-windows.ps1 with no browser yet: the tray it starts launches one through its daemon, and
 * the deploy still ends (nothing it started holds its output pipe). Then the tray's reconnect
 * and restart, `-Command stop`, `-Command start` through a pipe as the deploy reads it, and stop.
 */
async function deployWindowsCase() {
  const h = await harness("deploy");
  started.push(h);
  try {
    const { sha, clone, env } = makeClone(h);
    const tray = join(clone, "scripts", "windows-tray.ps1");
    const ps = (file, args, options) => run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file, ...args], env, options);
    const trayLog = () => { try { return readFileSync(join(h.env.BB_BROWSER_HOME, "logs", "tray.log"), "utf8"); } catch { return ""; } };
    const waitFor = async (what, ok, ms) => {
      for (const t = Date.now() + ms; Date.now() < t && !(await ok()); ) await sleep(300);
      assert.ok(await ok(), what);
    };
    // The deploy may take minutes to build, but it must end soon once its tray's daemon has launched the browser.
    let up = 0;
    const deploy = await ps(join(clone, "scripts", "deploy-windows.ps1"), ["-Repo", clone, "-Commit", sha], {
      stopIf: async () => {
        if (!up && h.starts().length && (await h.connected())) up = Date.now();
        return up && Date.now() - up > 60000 ? "still running 60 s after its tray's daemon launched the browser" : null;
      },
    });
    assert.equal(deploy.code, 0, `deploy-windows.ps1: ${deploy.code}:\n${deploy.text.slice(-1500)}`);
    assert.match(deploy.text, /deployed: /, deploy.text.slice(-800));
    const daemon = await h.newDaemon(null, "the deploy's tray", 120000);
    const browser = h.starts()[0]?.pid;
    assert.ok(browser, "the tray's daemon launched the browser");
    await browserKept(h, browser, "after the deploy");
    // The tray's menu items, sent as `-Command reconnect` and `-Command restart`.
    for (const [command, done] of [["reconnect", /重新连接完成/], ["restart", /启动命令已完成/]]) {
      const before = trayLog().length;
      const r = await ps(tray, ["-Command", command], { timeout: 60000 });
      assert.equal(r.code, 0, `tray -Command ${command}: ${r.code}\n${r.text.slice(-800)}`);
      await waitFor(`the tray logged that ${command} finished`, () => done.test(trayLog().slice(before)), 60000);
      await h.settled(`tray -Command ${command}`, [browser, h.daemonPid(), h.trayPid()]);
      await browserKept(h, browser, `after tray -Command ${command}`);
    }
    // Deploy again with the browser running all through: the running tray stops, the build runs,
    // a new tray and daemon start and take the browser over; nothing of the deploy may end it.
    const again = await ps(join(clone, "scripts", "deploy-windows.ps1"), ["-Repo", clone, "-Commit", sha], { timeout: 600000 });
    assert.equal(again.code, 0, `deploy-windows.ps1 with the browser running: ${again.code}:\n${again.text.slice(-1500)}`);
    assert.match(again.text, /tray \d+ exited/, "the deploy saw the running tray exit before it changed anything");
    const redeployed = await h.newDaemon(daemon, "the second deploy's tray", 120000);
    await h.settled("the second deploy", [browser, redeployed, h.trayPid()]);
    await browserKept(h, browser, "after a deploy with the browser running");
    const stopTray = async (what) => {
      const r = await ps(tray, ["-Command", "stop"], { timeout: 120000 });
      assert.equal(r.code, 0, `${what}: ${r.code}\n${r.text.slice(-800)}`);
      await h.settled(what, [browser]);
      await browserKept(h, browser, `after ${what}`);
    };
    await stopTray("tray -Command stop");
    // With a scheduled task of the instance, -Command start would run it, and the tray would start outside the test's job.
    assert.notEqual(spawnSync("schtasks", ["/Query", "/TN", h.env.MA_BROWSER_TRAY_INSTANCE], { windowsHide: true }).status, 0, "no scheduled task runs the test's tray");
    const start = await ps(tray, ["-Command", "start"], { timeout: 60000 });
    assert.equal(start.code, 0, `tray -Command start: ${start.code}\n${start.text.slice(-800)}`);
    const next = await h.newDaemon(redeployed, "tray -Command start", 120000);
    await browserKept(h, browser, "after tray -Command start");
    await stopTray("tray -Command stop, again");
    return { browser, daemon, next, last: deploy.text.trim().split("\n").filter((l) => /deployed: /.test(l)).at(-1)?.trim() };
  } finally { await stop(h); }
}

/**
 * deploy-windows.ps1 over a tray that does not exit when asked to (an old tray stuck for 15 s and
 * more, as tray.pid of trays before batch 8 names it): the deploy ends with exit 1 before it
 * changes anything. The checkout stays at its commit, the daemon and the browser keep running,
 * the tray is not ended, and tray-stopped is taken back.
 */
async function deployStuckTrayCase() {
  const h = await harness("stuck-tray");
  started.push(h);
  let tray = null;
  try {
    const { sha, clone, env } = makeClone(h);
    execFileSync("git", ["-C", clone, "reset", "-q", "--hard", "HEAD~1"]);
    const was = execFileSync("git", ["-C", clone, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const browser = await h.startDaemon(dist, {}, { cdpPort: false });
    const daemon = h.daemonPid();
    tray = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Start-Sleep -Seconds 120"], { stdio: "ignore", windowsHide: true });
    const browserDir = join(h.env.BB_BROWSER_HOME, "browser");
    mkdirSync(browserDir, { recursive: true });
    writeFileSync(join(browserDir, "tray.pid"), String(tray.pid));
    const t0 = Date.now();
    // The deploy script of the commit deployed, as deploy-windows.sh runs it (git show), not the checkout's older one.
    const r = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(repo, "scripts", "deploy-windows.ps1"), "-Repo", clone, "-Commit", sha], env, { timeout: 120000 });
    assert.equal(r.code, 1, `the deploy over a stuck tray exits 1: ${r.code}\n${r.text.slice(-800)}`);
    assert.match(r.text, /did not exit within 15 s/, r.text.slice(-800));
    assert.equal(execFileSync("git", ["-C", clone, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), was, "the checkout was not fast-forwarded");
    assert.ok(alive(tray.pid), "the stuck tray was not ended");
    assert.ok(!existsSync(join(browserDir, "tray-stopped")), "tray-stopped was taken back");
    assert.equal(h.daemonPid(), daemon, "the daemon was not stopped");
    assert.ok(await h.connected(), "the daemon still serves the browser");
    await browserKept(h, browser, "after the refused deploy");
    return { seconds: Math.round((Date.now() - t0) / 1000), kept: was.slice(0, 7), browser, daemon, tray: tray.pid };
  } finally {
    if (tray) cleanup("stuck tray", endInJob([tray.pid]));
    await stop(h);
  }
}

async function selfCheck() {
  const mutant = join(root, "mutant");
  cpSync(dist, join(mutant, "dist"), { recursive: true });
  cpSync(join(repo, "packages", "daemon", "extension"), join(mutant, "packages", "daemon", "extension"), { recursive: true });
  // dist/ imports ws from node_modules: link the repository's (a junction needs no rights on Windows).
  symlinkSync(join(repo, "node_modules"), join(mutant, "node_modules"), "junction");
  const daemonJs = join(mutant, "dist", "daemon.js");
  const src = readFileSync(daemonJs, "utf8");
  const call = 'await this.saveTabSnapshot("before-restart")';
  assert.equal(src.split(call).length, 2, `dist/daemon.js holds ${call} once`);
  writeFileSync(daemonJs, src.replace(call, `(await this.main.browserCommand("Browser.close").catch(() => {}), ${call})`));
  console.log("self-check: the same cases on a copy of dist/ that closes the browser before its snapshot");
  mutantMode = true;
  let cases;
  try { cases = await modeCases(join(mutant, "dist"), "no-snapshot copy"); } finally { mutantMode = false; }
  await check("self-check: on the copy that closes before the snapshot, every mode case fails", () => {
    assert.equal(mutantFailures, cases, `${mutantFailures} of ${cases} cases failed on the copy`);
    return { failedOnCopy: mutantFailures };
  });
}

// E2E_ONLY=deploy runs the deploy cases and the last checks only (the Windows job's mutants).
const deployOnly = process.env.E2E_ONLY === "deploy";
try {
  if (!deployOnly) {
    await modeCases(dist, "dist");
    await check("early: a tray-managed daemon whose stand-in is gone starts another on the test's port", earlyCase);
  }
  if (process.env.E2E_SKIP_DEPLOY !== "1") {
    await check("daemon shutdown exits 1 when the daemon answers 500, drops the connection or never answers, and keeps its port", shutdownModesCase);
    if (win) {
      await check("deploy-windows.ps1 (the tray's daemon launches the browser), the tray's reconnect and restart, a second deploy, stop and start leave it running", deployWindowsCase);
      await check("deploy-windows.ps1 over a tray that does not exit changes nothing and exits 1", deployStuckTrayCase);
      await check("windows-tray.ps1 -Command stop exits 1 and says what it did when the daemon does not stop", trayStopStuckDaemonCase);
      await check("deploy-windows.ps1 whose pnpm install fails after the tray stop exits 1 and says what it already did", deployWindowsInstallFailsCase);
    }
    else {
      await check("deploy-linux.sh without a unit leaves the browser running, and the next command's daemon takes it over", deployLinuxCase);
      await check("install-linux.sh (systemd, KillMode) twice, deploy-linux.sh with the unit and install-linux.sh over a daemon outside it leave the browser running", deploySystemdCase);
      await check("deploy-linux.sh and install-linux.sh exit 1 and list everything they changed when any step fails: the daemon does not stop, the unit's own daemon never answers, the build, the unit file, systemctl restart", deployFailuresCase);
    }
  }
  // Self-check: the same cases on a copy that sends Browser.close before it takes the snapshot must all fail.
  if (!deployOnly) await selfCheck();
  if (win) await check("every process of the run stayed in the test's Job Object, and the cleanup leaves a process outside it", () => {
    const seen = [...new Set([...jobMembers().keys(), ...processesNaming(root)])].filter((pid) => !unjobbed.includes(pid));
    const outside = outsideJob(seen);
    assert.deepEqual(outside, [], `processes of the run outside its job (a scheduled task, WMI, breakaway), not ended:\n${describe(outside)}`);
    const r = endInJob([outsider.pid]);
    cleanup("outsider", r);
    assert.deepEqual(r, { ended: [], left: [outsider.pid], gone: [] }, "the cleanup leaves a process that is not in the job");
    assert.ok(alive(outsider.pid), "the process outside the job still runs");
    return { checked: seen.length, outsiderLeft: outsider.pid };
  });
  await check(win ? "no test process was refused by the guard (user's browsers' ports, a real browser, the real systemctl)" : "no test process connected to the user's browsers' ports, started a real browser or the real systemctl", () => {
    return { daemons: daemonPids.size, ...guardClean([...daemonPids]), namespace: win ? "none on Windows: runs only on a machine without ma-browser (CI)" : "own user, network, PID and mount namespaces, own /tmp" };
  });
} finally {
  for (const h of started) await stop(h).catch(() => {});
  const { left } = endProcessesOf(tmpdir());
  if (left.length) { console.log(`FAIL processes outside the test's job name its folder; the cleanup did not end them:\n${describe(left)}`); failed++; }
  // Started by this process and ended through its own handle: the one way a test ends a process outside its job.
  outsider?.kill();
  // Remove the link first: the recursive delete below must never follow it into the repository.
  try { unlinkSync(join(root, "mutant", "node_modules")); } catch {}
  removeTree(root);
}
if (failed) {
  console.log(`${failed} check(s) failed`);
  process.exitCode = 1;
}
