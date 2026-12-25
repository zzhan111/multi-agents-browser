import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { launchIsolatedBrowser, launchManagedBrowser } from "../browser-launcher.js";
import { seedNewProfileLocalState } from "../chrome-local-state.mjs";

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
fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({ dir, state }) + "\\n");
`);
  chmodSync(fake, 0o755);
  process.env.MA_BROWSER_EXECUTABLE = fake;
  process.env.BB_BROWSER_HOME = path.join(root, "home");
  process.env.TMPDIR = path.join(root, "tmp");
  delete process.env.MA_BROWSER_NO_LAUNCH;
  mkdirSync(process.env.TMPDIR);
  const seen = () => readFileSync(record, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { dir: string; state: string | null });

  // Gray tier: the fake never opens a debugging port, so the launch fails after it exits.
  await assert.rejects(launchIsolatedBrowser());
  // Orange tier, first launch on a new managed profile.
  assert.equal(await launchManagedBrowser(0, { mode: "headless", bypassGrace: true }), null);

  const [isolated, managed] = seen();
  assert.equal(isolated.state, EXPECTED);
  assert.ok(isolated.dir.startsWith(process.env.TMPDIR));
  assert.equal(managed.state, EXPECTED);
  assert.equal(managed.dir, path.join(root, "home", "browser", "profile"));

  // A managed profile Chromium already used keeps its own Local State.
  writeFileSync(path.join(managed.dir, "Local State"), '{"browser":{"enabled_labs_experiments":[]}}');
  assert.equal(await launchManagedBrowser(0, { mode: "headless", bypassGrace: true }), null);
  assert.equal(seen()[2].state, '{"browser":{"enabled_labs_experiments":[]}}');
});
