#!/usr/bin/env node
// ma-guard: test-only — test or measurement tooling: it ends only the throwaway browsers, daemons and helpers it started itself (restart-guard.mjs)
// Batch 8 item 2: after an unclean end (SIGKILL, power loss) the managed browser
// still saves its session. Chromium marks such a profile "Crashed" and stops
// saving until the user acknowledges the crash (docs/audits/batch8-audit.md);
// the managed browser hides that bubble and starts on about:blank, as the
// orange browser did from 12-22 on. Both profiles here end with SIGKILL, then:
//   control  Chromium started directly as the old launcher did: no Session_ file
//   new      the daemon's launcher starts it (MA_BROWSER_RESTORE_SESSION=0, like
//            the 12-30 deploy): a Session_ file of this run holds the 3 tabs
// E2E_SESSION_WAIT_MS sets how long the 3 tabs stay open before looking (default
// 20 s; the contract's check uses 300000).
// Usage: [E2E_HEADED=1] node scripts/e2e-b8-session-save.mjs [dist]
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { freePort, sleep, startHarness } from "./lib/e2e-sessions-harness.mjs";
import { seedNewProfileLocalState } from "../packages/shared/src/chrome-local-state.mjs";

const HEADED = process.env.E2E_HEADED === "1";
const WAIT = Number(process.env.E2E_SESSION_WAIT_MS ?? 20_000);
const CHROMIUM = process.env.CHROMIUM ?? "/usr/lib/chromium/chromium";
// The orange browser's own arguments (managedBrowserArgs on Linux), without --restore-last-session.
const ARGS = ["--no-first-run", "--no-default-browser-check", "--disable-sync", "--disable-background-networking", "--disable-component-update",
  "--disable-features=Translate,MediaRouter", "--disable-session-crashed-bubble", "--hide-crash-restore-bubble", "--use-mock-keychain"];

const h = await startHarness({ ownBrowser: true, headed: HEADED, daemonEnv: { MA_BROWSER_RESTORE_SESSION: "0" } });
const urls = ["one", "two", "three"].map((n) => `${h.origin}/b8-session-${n}`);

/** Chromium on `profile` as the old launcher started it; returns { port, child }. */
async function chromium(profile) {
  const port = await freePort();
  const child = spawn(CHROMIUM, [...(HEADED ? [] : ["--headless=new"]), `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, ...ARGS, "about:blank"], { stdio: "ignore" });
  for (let i = 0; i < 100; i++) { try { await fetch(`http://127.0.0.1:${port}/json/version`); return { port, child }; } catch { await sleep(100); } }
  throw new Error("Chromium did not expose CDP");
}
const open = async (port, url) => (await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: "PUT" })).json();
const exitType = (profile) => JSON.parse(readFileSync(join(profile, "Default", "Preferences"), "utf8")).profile?.exit_type;
/** Session_ files written since `since`, and which of `urls` they hold. */
function sessions(profile, since) {
  const dir = join(profile, "Default", "Sessions");
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith("Session_") && statSync(join(dir, f)).mtimeMs >= since) : [];
  const text = files.map((f) => readFileSync(join(dir, f), "latin1")).join("");
  return { files, tabs: urls.filter((u) => text.includes(u)) };
}
/** A profile whose last session ended uncleanly, as one does after SIGKILL. */
async function crashed(profile) {
  mkdirSync(profile, { recursive: true });
  seedNewProfileLocalState(profile);
  const { port, child } = await chromium(profile);
  await open(port, `${h.origin}/before-the-crash`);
  for (let i = 0; i < 100 && !existsSync(join(profile, "Default", "Preferences")); i++) await sleep(100);
  await sleep(3000);
  child.kill("SIGKILL");
  await new Promise((r) => (child.exitCode !== null || child.signalCode ? r() : child.once("exit", r)));
  assert.equal(exitType(profile), "Crashed");
}

const managedProfile = join(h.home, "browser", "profile");
await crashed(managedProfile); // before the daemon starts its browser on it

await h.run(async () => {
  await h.check("item 2 control: started as before, a crashed profile writes no Session_ file", async () => {
    const profile = join(h.home, "control-profile");
    await crashed(profile);
    const since = Date.now();
    const { port, child } = await chromium(profile);
    for (const u of urls) await open(port, u);
    await sleep(WAIT);
    const found = sessions(profile, since);
    child.kill("SIGTERM");
    await new Promise((r) => (child.exitCode !== null || child.signalCode ? r() : child.once("exit", r)));
    assert.deepEqual(found.files, [], "no session file in this run");
    assert.equal(exitType(profile), "Crashed", "and the crash mark outlives even a clean end");
    console.log(`  control: ${found.files.length} Session_ files after ${WAIT / 1000}s; exit_type after SIGTERM: ${exitType(profile)}`);
  });

  await h.check("item 2: the launcher's browser on a crashed profile writes a Session_ file of this run with its 3 tabs", async () => {
    const since = statSync(join(h.home, "browser", "browser-pid")).mtimeMs;
    for (const u of urls) await h.cli({ BB_SESSION_ID: "b8-session" }, ["open", u, "--no-group"]);
    await sleep(WAIT);
    const found = sessions(managedProfile, since);
    assert.ok(found.files.length > 0, "a Session_ file was written");
    assert.deepEqual(found.tabs, urls, `it holds the 3 tabs: ${found.files}`);
    assert.match(h.daemonLog(), /last session ended uncleanly; marked it ended/);
    console.log(`  new: ${found.files.join(", ")} after ${WAIT / 1000}s, holding ${found.tabs.length}/3 tabs`);
  });
});
