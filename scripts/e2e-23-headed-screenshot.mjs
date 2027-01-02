#!/usr/bin/env node
// Item 23 (screenshots on a headed browser), as batch 4 left it: a background
// tab screenshots as it is, the caller's own and another session's alike, and
// nothing is brought forward for it. On the private X server of
// scripts/lib/with-xvfb.sh it runs a browser with a window, anywhere else the
// headless browser. The full matrix (20 in a row, minimised, off screen, other
// workspace) is e2e-b4-11-background-screenshots.mjs.
// Usage: CHROMIUM=<chrome> [scripts/lib/with-xvfb.sh] node scripts/e2e-23-headed-screenshot.mjs [dist]
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { PRIVATE_DISPLAY, freePort, sleep, startHarness } from "./lib/e2e-sessions-harness.mjs";
import { seedNewProfileLocalState } from "../packages/shared/src/chrome-local-state.mjs";
import { useOwnNamespaces } from "./lib/own-namespaces.mjs";

await useOwnNamespaces();

const h = await startHarness();
const { cli, origin, check } = h;
const owner = { BB_SESSION_ID: "owner" };
const other = { BB_SESSION_ID: "other" };
const timed = async (fn) => { const t = performance.now(); const r = await fn(); return [r, performance.now() - t]; };
const shot = (env, tab) => timed(() => cli(env, ["screenshot", join(h.home, `${tab}-${Date.now()}.png`), "--tab", tab], { allowFailure: true }));

function assertShot([r, ms], what) {
  assert.equal(r.success, true, `${what}: ${JSON.stringify(r)}`);
  assert.ok(ms < 5000, `${what} took ${Math.round(ms)}ms`);
  console.log(`  ${what}: image in ${Math.round(ms)}ms`);
}

await h.run(async () => {
  if (PRIVATE_DISPLAY) {
    await check("headed browser: a background tab screenshots as it is, whoever opened it", async () => {
      const port = await freePort();
      const U = String(port);
      seedNewProfileLocalState(join(h.home, "headed-profile"));
      const chrome = spawn(process.env.CHROMIUM ?? "/usr/lib/chromium/chromium", [`--remote-debugging-port=${port}`, `--user-data-dir=${join(h.home, "headed-profile")}`, "--no-first-run", "--no-default-browser-check", "--disable-breakpad", "--disable-background-networking", "--disable-component-update", "--window-size=1024,768", ...(process.env.E2E_BROWSER_ARGS?.split(" ").filter(Boolean) ?? []), "about:blank"], { stdio: "ignore", env: process.env });
      try {
        for (let i = 0; i < 100; i++) { try { await fetch(`http://127.0.0.1:${port}/json/version`); break; } catch { await sleep(100); } }
        await cli(owner, ["cdp", "attach", U]);
        const mine = (await cli(owner, ["tab", "new", `${origin}/mine`, "--browser", U])).data.tab;
        const theirs = (await cli(other, ["tab", "new", `${origin}/theirs`, "--browser", U])).data.tab;
        await sleep(500);
        // Each tab once, then the own one again: by then it has sat in the background for seconds.
        for (const [env, tab, what] of [[owner, mine, "own"], [owner, theirs, "other session's"], [owner, mine, "own"]]) {
          assertShot(await shot(env, tab), `headed, ${what} background tab`);
        }
        await cli(owner, ["cdp", "detach", U]);
      } finally {
        await h.stopped(chrome);
      }
    });
  } else {
    await check("headless browser: a background tab screenshots as it is", async () => {
      await cli(owner, ["tab", "new", `${origin}/front`]);
      const tab = (await cli(owner, ["tab", "new", `${origin}/back`])).data.tab;
      await cli(owner, ["tab", "new", `${origin}/front-2`]);
      await sleep(300);
      assertShot(await shot(owner, tab), "headless, background tab");
    });
  }
});
