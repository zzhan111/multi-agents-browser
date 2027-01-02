#!/usr/bin/env node
// Batch 4 item 11: 20 screenshots in a row of the same background tab, its
// color changed before each: every one within 5 s and showing the new color.
// With a window (E2E_HEADED=1) also 5 minimised, 5 pushed off screen and 5 on another
// workspace. A picture from the foreground is the same picture. CLI and MCP.
// Usage: CHROMIUM=<chrome> [E2E_HEADED=1] node scripts/e2e-b4-11-background-screenshots.mjs [dist]
import { HEADED, assert, diffPng, runBatch4, sleep, xdo } from "./lib/e2e-batch4.mjs";
import { useOwnNamespaces } from "./lib/own-namespaces.mjs";

await useOwnNamespaces();

await runBatch4(async (h) => {
  const user = await h.surface("CLI", "the-user");
  await user.call("open", { url: `${h.origin}/front`, front: true });
  await h.lookAway();
  let hue = 0;
  for (const s of await h.surfaces("shot")) {
    await h.check(`item 11 (${s.name}): 20 screenshots of one background tab, each fresh and within 5 s`, async () => {
      const { tab, tabId } = await s.call("open", { url: `${h.origin}/color` });
      const focus = h.focused();
      const series = async (label, count) => {
        const ms = [];
        let last;
        for (let i = 0; i < count; i++) {
          hue += 1;
          const rgb = [(hue * 47) % 256, (hue * 101) % 256, (hue * 193) % 256];
          await h.spy.evalIn(tabId, `document.querySelector("#block").style.background = "rgb(${rgb})"; document.querySelector("#n").textContent = "${hue}"`);
          last = await s.shot(tab);
          const got = last.png.at(100, 100);
          assert.ok(got.every((v, k) => Math.abs(v - rgb[k]) <= 2), `${label} ${i + 1}: expected rgb(${rgb}), got rgb(${got})`);
          assert.ok(last.ms < 5000, `${label} ${i + 1} took ${last.ms}ms`);
          ms.push(last.ms);
        }
        console.log(`  ${s.name}, ${label}: ${count}/${count} fresh, slowest ${Math.max(...ms)}ms, median ${ms.sort((x, y) => x - y)[count >> 1]}ms`);
        return last;
      };
      const background = await series("background", 20);
      assert.equal(await h.spy.active(), "/front", "the active tab did not change");
      assert.equal(h.focused(), focus, "the focused window did not change");

      if (HEADED) {
        const { windowId } = await h.spy.send("Browser.getWindowForTarget", { targetId: tabId });
        await h.spy.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } });
        await sleep(500);
        assert.equal((await h.spy.send("Browser.getWindowForTarget", { targetId: tabId })).bounds.windowState, "minimized");
        await series("minimised window", 5);
        assert.equal(h.focused(), focus);
        await h.spy.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
        await sleep(500);
        await h.lookAway(); // a restored window gets the focus

        const win = xdo("search", "--onlyvisible", "--class", h.windowClass).split("\n")[0];
        const [width] = xdo("getdisplaygeometry").split(" ").map(Number);
        const x = () => Number(/^X=(-?\d+)$/m.exec(xdo("getwindowgeometry", "--shell", win))[1]);
        const home = x();
        xdo("windowmove", win, String(width + 1000), "0");
        await sleep(500);
        // The window manager keeps a strip of it on screen.
        assert.ok(x() >= width - 100, `the window is all but off screen: x ${x()} of ${width}`);
        await series(`window ${width - x()} px short of off screen`, 5);
        assert.equal(h.focused(), focus);
        xdo("windowmove", win, String(home), "0");

        xdo("set_desktop_for_window", win, "1");
        await sleep(500);
        assert.deepEqual([xdo("get_desktop_for_window", win), xdo("get_desktop")], ["1", "0"], "the window is on another workspace");
        await series("window on another workspace", 5);
        assert.equal(h.focused(), focus);
        xdo("set_desktop_for_window", win, "0");
      }

      // The same content in front, as a control.
      const same = await s.shot(tab);
      await h.spy.send("Target.activateTarget", { targetId: tabId });
      await sleep(300);
      const front = await s.shot(tab);
      const d = diffPng(same.png, front.png, 2);
      console.log(`  ${s.name}: background against foreground picture, ${background.png.width}x${background.png.height}: largest channel difference ${d.max}, ${d.count} of ${d.total} pixels differ by more than 2`);
      assert.ok(d.count <= d.total * 0.001, `${d.count} of ${d.total} pixels differ`);
      await user.call("open", { url: `${h.origin}/front`, front: true });
      await h.lookAway();
      await s.call("close", { tab });
    });
  }
});
