#!/usr/bin/env node
// ma-guard: test-only — test or measurement tooling: it ends only the throwaway browsers, daemons and helpers it started itself (restart-guard.mjs)
// Batch 3 item 15: the window of a disposable browser (`isolated start --headed`).
//   - it opens, has the class ma-browser-gray, and is gone after `isolated stop`;
//   - with the window minimised or off the screen, a screenshot either works or
//     fails within 10 s with screenshot_timeout, and the advice is not to run
//     `tab select` first; the focus stays where it was.
// Needs the private X server of scripts/lib/with-xvfb.sh (`pnpm test:e2e:headed`);
// without E2E_HEADED=1 there is no window to test and it says so. The daemon has
// no default browser here, so the disposable one is the only browser that runs.
// Usage: CHROMIUM=<chrome> scripts/lib/with-xvfb.sh env E2E_HEADED=1 node scripts/e2e-b3-15-headed-window.mjs [dist]
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { errorInfoProblems } from "../packages/shared/dist/index.js";
import { HEADED, connectSpy, readPng, xdo } from "./lib/e2e-batch4.mjs";
import { sleep, startHarness } from "./lib/e2e-sessions-harness.mjs";

const CLASS = "ma-browser-gray";
/** Ids of the gray windows on the private X server. */
const windows = (...only) => { try { return xdo("search", ...only, "--class", `^${CLASS}$`).split("\n").filter(Boolean); } catch { return []; } };
const focused = () => xdo("getactivewindow", "getwindowname");
/** The user works in another window. */
const lookAway = () => {
  xdo("windowactivate", "--sync", xdo("search", "--name", "^user-window$"));
  assert.equal(focused(), "user-window");
};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function main(h) {
  const cli = (args, options) => h.cli({ BB_SESSION_ID: "gray" }, args, options);
  let browser;
  let isolated;
  let pid;
  let win;

  await h.check("item 15: isolated start --headed opens a window of the class ma-browser-gray", async () => {
    assert.deepEqual(windows(), [], "control: no gray window before");
    ({ browser, isolated } = (await cli(["isolated", "start", "--headed"])).data);
    assert.equal(isolated.headed, true);
    ({ pid } = JSON.parse(readFileSync(join(isolated.dir, "owner.json"), "utf8")));
    for (let i = 0; i < 50 && !(win = windows("--onlyvisible")[0]); i++) await sleep(100);
    assert.ok(win, "the window is on the screen");
    // Found by its class, so that is right. (`xdotool getwindowclassname` is missing from Ubuntu's xdotool.)
    assert.equal(xdo("getwindowpid", win), String(pid), "the window of the browser it started");
    const others = (await h.status()).browsers.filter((b) => b.connected && b.id !== browser);
    assert.deepEqual(others, [], "the only browser that runs");
  });

  await h.check("item 15: a screenshot of a minimised or off-screen window works or fails within 10 s, never pointing at tab select", async () => {
    const { tab } = (await cli(["open", `${h.origin}/offscreen`, "--browser", browser])).data;
    const spy = await connectSpy(isolated.port);
    try {
      const { targetId } = (await spy.pages()).find((t) => t.url.endsWith("/offscreen"));
      const { windowId } = await spy.send("Browser.getWindowForTarget", { targetId });
      const state = async () => (await spy.send("Browser.getWindowForTarget", { targetId })).bounds.windowState;
      const shot = async (label) => {
        const file = join(h.home, `${label.replace(/\W+/g, "-")}.png`);
        const t = performance.now();
        const r = await cli(["screenshot", file, "--tab", tab], { allowFailure: true });
        const ms = Math.round(performance.now() - t);
        assert.ok(ms < 10_000, `${label}: took ${ms} ms`);
        if (r.success) {
          const { width, height } = readPng(file);
          assert.ok(width > 0 && height > 0, label);
          console.log(`  ${label}: ${width}x${height} image in ${ms} ms`);
        } else {
          assert.equal(r.code, "screenshot_timeout", JSON.stringify(r));
          assert.deepEqual(errorInfoProblems(r), [], JSON.stringify(r));
          assert.match(r.hint, /点亮屏幕/, "a dark or locked screen is the usual cause");
          assert.ok(!r.error.includes(r.hint), "the hint is not repeated in the error");
          assert.doesNotMatch(`${r.hint} ${r.action}`, /tab select/, "the way out is not tab select");
          console.log(`  ${label}: ${r.code} in ${ms} ms; ${r.hint}`);
        }
        assert.equal(focused(), "user-window", `${label}: the focus did not move`);
      };

      lookAway();
      await spy.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } });
      await sleep(500);
      assert.equal(await state(), "minimized");
      await shot("minimised window");

      await spy.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
      await sleep(500);
      lookAway(); // a restored window gets the focus
      // The window manager keeps a strip of every window it manages on the screen, so take this one from it.
      xdo("windowunmap", "--sync", win);
      xdo("set_window", "--overrideredirect", "1", win);
      xdo("windowmap", "--sync", win);
      xdo("windowmove", win, "6000", "6000");
      await sleep(500);
      const [width, height] = xdo("getdisplaygeometry").split(" ").map(Number);
      const at = Object.fromEntries(xdo("getwindowgeometry", "--shell", win).split("\n").map((l) => l.split("=")));
      assert.ok(Number(at.X) >= width && Number(at.Y) >= height, `the window at ${at.X},${at.Y} is off the ${width}x${height} screen`);
      assert.ok(windows("--onlyvisible").includes(win), "and still open");
      lookAway();
      await shot(`window at ${at.X},${at.Y}, off the ${width}x${height} screen`);
    } finally {
      spy.close();
    }
  });

  await h.check("item 15: isolated stop closes the window, the browser and its profile", async () => {
    assert.ok(alive(pid) && windows().length > 0, "control: it is there until then");
    await cli(["isolated", "stop", browser]);
    for (let i = 0; i < 30 && windows().length; i++) await sleep(100);
    assert.deepEqual(windows(), [], "no gray window is left");
    assert.ok(!alive(pid), "the browser ended");
    assert.ok(!existsSync(isolated.dir), "its temporary profile is deleted");
  });
}

if (HEADED) {
  const h = await startHarness({ headed: true, noBrowser: true, browserArgs: ["--window-size=900,700", ...(process.env.E2E_BROWSER_ARGS ?? "").split(" ").filter(Boolean)] });
  await h.run(() => main(h));
} else {
  console.log("SKIP item 15: needs a window, run `pnpm test:e2e:headed`");
}
