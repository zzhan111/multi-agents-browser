import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { DEFAULT_CDP_PORT, launchIsolatedBrowser, launchManagedBrowser } from "../browser-launcher.js";
import { clearCrashedExitType, seedNewProfileLocalState } from "../chrome-local-state.mjs";

// Chromium reads os_password_last_changed only as a string; a JSON number would not stop the check.
const EXPECTED = '{"password_manager":{"os_password_blank":false,"os_password_last_changed":"9223372036854775807"}}';

test("seedNewProfileLocalState writes the blank-password prefs into a new profile and never touches an existing one", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ma-local-state-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const fresh = path.join(root, "fresh", "profile");
  assert.equal(seedNewProfileLocalState(fresh), true);
  const raw = readFileSync(path.join(fresh, "Local State"), "utf8");
  assert.equal(raw, EXPECTED);
  assert.equal(typeof JSON.parse(raw).password_manager.os_password_last_changed, "string");

  // A second launch on the same profile, or a profile Chromium already used: left exactly as it is.
  const used = path.join(root, "used");
  mkdirSync(used);
  writeFileSync(path.join(used, "Local State"), '{"profile":{"info_cache":{}}}');
  assert.equal(seedNewProfileLocalState(used), false);
  assert.equal(readFileSync(path.join(used, "Local State"), "utf8"), '{"profile":{"info_cache":{}}}');
  assert.equal(seedNewProfileLocalState(fresh), false);
  assert.equal(readFileSync(path.join(fresh, "Local State"), "utf8"), EXPECTED);

  // Create-only, in one step ("wx"): a check-then-write would follow a Local State that
  // appears in between. A dangling link stands in for it: existsSync says no file, an
  // exclusive create still refuses. (Windows needs privileges for links.)
  if (process.platform !== "win32") {
    const raced = path.join(root, "raced");
    mkdirSync(raced);
    symlinkSync(path.join(root, "elsewhere"), path.join(raced, "Local State"));
    assert.equal(seedNewProfileLocalState(raced), false);
    assert.equal(existsSync(path.join(root, "elsewhere")), false, "nothing written through the link");
  }
});

test("every script that starts Chrome on a profile it made seeds Local State first", () => {
  const scripts = path.resolve(import.meta.dirname, "../../../../scripts");
  // Starts no browser itself; it checks the command line the launcher used.
  const exempt = new Set(["e2e-b4-17-graphical-session.mjs"]);
  const files = readdirSync(scripts, { recursive: true, encoding: "utf8" }).filter((f) => /\.(mjs|ps1)$/.test(f));
  const launching = files.filter((f) => /--user-data-dir=(\$\{|`?"?\$)/.test(readFileSync(path.join(scripts, f), "utf8")));
  assert.ok(launching.length >= 10, `found ${launching.length} launching scripts`);
  const unseeded = launching.filter((f) => !exempt.has(f) && !readFileSync(path.join(scripts, f), "utf8").includes("seedNewProfileLocalState("));
  assert.deepEqual(unseeded, []);
});

// A stand-in browser that records the profile's Local State at the moment it starts, then exits.
// POSIX only: Windows cannot spawn a script as an executable. On Windows the real Chrome check covers it.
test("both launchers have Local State in place before the browser starts", { skip: process.platform === "win32" }, async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ma-local-state-launch-"));
  const saved = {
    MA_BROWSER_EXECUTABLE: process.env.MA_BROWSER_EXECUTABLE,
    BB_BROWSER_HOME: process.env.BB_BROWSER_HOME,
    TMPDIR: process.env.TMPDIR,
    MA_BROWSER_NO_LAUNCH: process.env.MA_BROWSER_NO_LAUNCH,
  };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  const record = path.join(root, "seen.jsonl");
  const fake = path.join(root, "fake-chrome");
  writeFileSync(fake, `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const dir = process.argv.find((a) => a.startsWith("--user-data-dir=")).slice("--user-data-dir=".length);
let state = null;
try { state = fs.readFileSync(path.join(dir, "Local State"), "utf8"); } catch {}
let prefs = null;
try { prefs = fs.readFileSync(path.join(dir, "Default", "Preferences"), "utf8"); } catch {}
fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({ dir, state, prefs }) + "\\n");
`);
  chmodSync(fake, 0o755);
  process.env.MA_BROWSER_EXECUTABLE = fake;
  process.env.BB_BROWSER_HOME = path.join(root, "home");
  process.env.TMPDIR = path.join(root, "tmp");
  delete process.env.MA_BROWSER_NO_LAUNCH;
  mkdirSync(process.env.TMPDIR);
  const seen = () => readFileSync(record, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { dir: string; state: string | null; prefs: string | null });

  // Gray tier: the fake never opens a debugging port, so the launch fails after it exits.
  await assert.rejects(launchIsolatedBrowser());
  // Orange tier, first launch on a new managed profile.
  assert.equal(await launchManagedBrowser(DEFAULT_CDP_PORT, { mode: "headless", bypassGrace: true }), null);

  const [isolated, managed] = seen();
  assert.equal(isolated.state, EXPECTED);
  assert.ok(isolated.dir.startsWith(process.env.TMPDIR));
  assert.equal(managed.state, EXPECTED);
  assert.equal(managed.dir, path.join(root, "home", "browser", "profile"));

  // A managed profile Chromium already used keeps its own Local State.
  writeFileSync(path.join(managed.dir, "Local State"), '{"browser":{"enabled_labs_experiments":[]}}');
  assert.equal(await launchManagedBrowser(DEFAULT_CDP_PORT, { mode: "headless", bypassGrace: true }), null);
  assert.equal(seen()[2].state, '{"browser":{"enabled_labs_experiments":[]}}');

  // A profile whose last session ended uncleanly starts marked ended, so Chromium saves the session again.
  mkdirSync(path.join(managed.dir, "Default"));
  writeFileSync(path.join(managed.dir, "Default", "Preferences"), CRASHED);
  assert.equal(await launchManagedBrowser(DEFAULT_CDP_PORT, { mode: "headless", bypassGrace: true }), null);
  assert.equal(seen()[3].prefs, CRASHED.replace('"exit_type":"Crashed"', '"exit_type":"Normal"'));
});

// As Chromium writes it: compact, with doubles and int64 strings that a JSON round trip could reformat.
const CRASHED = '{"profile":{"exit_type":"Crashed","last_engagement_time":"13443152466941778","zoom":1.10000000000000009},"session":{"restore_on_startup":1}}';

test("clearCrashedExitType changes only the crash mark, and only of a profile no browser holds", { skip: process.platform === "win32" }, (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ma-exit-type-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const prefsOf = (dir: string) => readFileSync(path.join(dir, "Default", "Preferences"), "utf8");
  const profile = (name: string, prefs: string) => {
    const dir = path.join(root, name);
    mkdirSync(path.join(dir, "Default"), { recursive: true });
    writeFileSync(path.join(dir, "Default", "Preferences"), prefs);
    return dir;
  };

  const crashed = profile("crashed", CRASHED);
  assert.equal(clearCrashedExitType(crashed), true);
  assert.equal(prefsOf(crashed), CRASHED.replace('"exit_type":"Crashed"', '"exit_type":"Normal"'));
  assert.equal(clearCrashedExitType(crashed), false, "already clean");

  for (const kept of ['{"profile":{"exit_type":"SessionEnded"}}', '{"profile":{"exit_type":"Normal"}}', '{"profile":{"exit_type":"Crashed"', '{"profile":{"name":"exit_type\\":\\"Crashed"}}']) {
    const dir = profile(`kept-${kept.length}`, kept);
    assert.equal(clearCrashedExitType(dir), false, kept);
    assert.equal(prefsOf(dir), kept);
  }
  assert.equal(clearCrashedExitType(path.join(root, "missing")), false);

  // A running browser holds the lock (host-pid, as Chromium writes it): its profile is never written.
  const running = profile("running", CRASHED);
  symlinkSync(`${os.hostname()}-${process.pid}`, path.join(running, "SingletonLock"));
  assert.equal(clearCrashedExitType(running), false);
  assert.equal(prefsOf(running), CRASHED);
  // A lock from another machine sharing the directory: same.
  const remote = profile("remote", CRASHED);
  symlinkSync(`not-${os.hostname()}-${process.pid}`, path.join(remote, "SingletonLock"));
  assert.equal(clearCrashedExitType(remote), false);
  // A lock left by a browser that is gone (the SIGKILL case itself) does not hold the profile.
  const stale = profile("stale", CRASHED);
  symlinkSync(`${os.hostname()}-2147483646`, path.join(stale, "SingletonLock"));
  assert.equal(clearCrashedExitType(stale), true);
});
