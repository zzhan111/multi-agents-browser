#!/usr/bin/env node
// Item 23 (screenshots on a headed browser): a background tab either gives an
// image or, within 10 s, screenshot_timeout whose action brings it forward
// (tab select) on the caller's own tab, and nothing on anyone else's. After
// tab select the screenshot works. Needs DISPLAY for the headed browser;
// without one it checks the headless browser, which brings the tab forward
// itself, so the screenshot must simply succeed.
// Usage: CHROMIUM=<chrome> [DISPLAY=:99] node scripts/e2e-23-headed-screenshot.mjs [dist]
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { join } from "node:path";
import { freePort, sleep, startHarness } from "./lib/e2e-sessions-harness.mjs";

const h = await startHarness();
const { cli, origin, check } = h;
const owner = { BB_SESSION_ID: "owner" };
const other = { BB_SESSION_ID: "other" };
const timed = async (fn) => { const t = performance.now(); const r = await fn(); return [r, performance.now() - t]; };
const shot = (env, tab) => timed(() => cli(env, ["screenshot", join(h.home, `${tab}-${Date.now()}.png`), "--tab", tab], { allowFailure: true }));

/** A screenshot of a background tab: an image, or the right screenshot_timeout within 10 s. */
function backgroundShot(r, ms, tab, own) {
  assert.ok(ms < 10000, `screenshot took ${Math.round(ms)}ms`);
  if (r.success) return "image";
  assert.equal(r.code, "screenshot_timeout", JSON.stringify(r));
  if (own) assert.equal(r.action, `ma-browser tab select --id ${tab}`, JSON.stringify(r));
  else {
    assert.equal(r.action, "", "no tab switching on someone else's tab");
    assert.match(r.hint, /告诉用户/);
  }
  return "screenshot_timeout";
}

await h.run(async () => {
  if (process.env.DISPLAY) {
    await check("headed browser: a background tab's screenshot gives an image or a one-step fix; tab select then works", async () => {
      const port = await freePort();
      const U = String(port);
      const chrome = spawn(process.env.CHROMIUM ?? "/usr/lib/chromium/chromium", [`--remote-debugging-port=${port}`, `--user-data-dir=${join(h.home, "headed-profile")}`, "--no-first-run", "--no-default-browser-check", "--disable-breakpad", "--window-size=1024,768", "about:blank"], { stdio: "ignore", env: process.env });
      try {
        for (let i = 0; i < 100; i++) { try { await fetch(`http://127.0.0.1:${port}/json/version`); break; } catch { await sleep(100); } }
        await cli(owner, ["cdp", "attach", U]);
        const mine = (await cli(owner, ["tab", "new", `${origin}/mine`, "--browser", U])).data.tab;
        const theirs = (await cli(other, ["tab", "new", `${origin}/theirs`, "--browser", U])).data.tab;
        await sleep(500);
        // Each tab once, then the own one again: by then it has sat in the background for seconds.
        for (const [env, tab, own] of [[owner, mine, true], [owner, theirs, false], [owner, mine, true]]) {
          const [r, ms] = await shot(env, tab);
          console.log(`  headed, ${own ? "own" : "other session's"} background tab: ${backgroundShot(r, ms, tab, own)} in ${Math.round(ms)}ms`);
        }
        // Text mode carries the same hint, and no next step on someone else's tab.
        const text = await new Promise((r) => execFile(process.execPath, [join(h.dist, "cli.js"), "screenshot", join(h.home, "t.png"), "--tab", theirs], { env: { ...process.env, ...owner, BB_BROWSER_HOME: h.home, BB_BROWSER_CDP_URL: `http://127.0.0.1:${h.cdpPort}` }, timeout: 30000 }, (_e, so, se) => r(`${so}${se}`)));
        if (/screenshot_timeout/.test(text)) {
          assert.match(text, /提示：.*告诉用户/, text);
          assert.doesNotMatch(text, /下一步：/, text);
          console.log("  text mode, other session's tab: same hint, no next step");
        }
        await cli(owner, ["tab", "select", "--id", mine]);
        await sleep(500);
        const [r, ms] = await shot(owner, mine);
        console.log(`  headed, after tab select: ${r.success ? "image" : r.code} in ${Math.round(ms)}ms`);
        assert.equal(r.success, true, JSON.stringify(r));
        await cli(owner, ["cdp", "detach", U]);
      } finally {
        await h.stopped(chrome);
      }
    });
  } else {
    await check("headless browser: a background tab is brought forward, so its screenshot succeeds", async () => {
      await cli(owner, ["tab", "new", `${origin}/front`]);
      const tab = (await cli(owner, ["tab", "new", `${origin}/back`])).data.tab;
      await cli(owner, ["tab", "new", `${origin}/front-2`]);
      await sleep(300);
      const [r, ms] = await shot(owner, tab);
      console.log(`  headless, background tab: ${r.success ? "image" : r.code} in ${Math.round(ms)}ms`);
      assert.equal(r.success, true, JSON.stringify(r));
      assert.ok(ms < 10000, `screenshot took ${Math.round(ms)}ms`);
    });
  }
});
