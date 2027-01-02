#!/usr/bin/env node
// Batch 4 item 9: `open <url> --front` brings the tab forward once, when it
// opens; no later command moves the active tab or the focused window. CLI and MCP.
// With a window (E2E_HEADED=1) also: the user goes back to their own window while
// the tab stays the active one of the browser. Then nothing takes the focus but
// click and download, the exception the documentation states: Chromium on Linux
// activates its window on a mouse press since version 150 (commit ed05567436).
// With the same tab in the background those two leave the focus alone as well.
// Usage: CHROMIUM=<chrome> [E2E_HEADED=1] node scripts/e2e-b4-09-front.mjs [dist]
import { HEADED, assert, runBatch4, sleep } from "./lib/e2e-batch4.mjs";
import { everydayCommands } from "./lib/e2e-batch4-foreground.mjs";
import { useOwnNamespaces } from "./lib/own-namespaces.mjs";

await useOwnNamespaces();

await runBatch4(async (h) => {
  const surfaces = await h.surfaces("fr");
  const activate = async (tabId) => {
    const { targetId } = (await h.spy.send("Target.getTargets")).targetInfos.find((t) => t.targetId === tabId);
    await h.spy.send("Target.activateTarget", { targetId });
  };

  for (const s of surfaces) {
    await h.check(`item 9 (${s.name}): --front activates the tab once, nothing afterwards does`, async () => {
      const before = await h.spy.active();
      const back = await s.call("open", { url: `${h.origin}/next` });
      assert.equal(await h.spy.active(), before, "control: a plain open stays in the background");
      const { tab } = await s.call("open", { url: `${h.origin}/page?${s.name}`, front: true });
      const front = await h.spy.active();
      assert.equal(front, `/page?${s.name}`, "--front brought it forward");
      const own = await everydayCommands(h, s, tab, front);

      // The user moves on to another tab: the same commands must not take them back.
      await activate(back.tabId);
      await h.lookAway();
      assert.equal(await h.spy.active(), "/next");
      await everydayCommands(h, s, tab, "/next");
      console.log(`  ${s.name}: active ${before} -> ${front} on --front; unchanged by ${own.done.join(", ")}; again after the user switched to /next; focused window ${h.focused() ?? "not checked here"}`);
      await s.call("close", { tab });
      await s.call("close", { tab: back.tab });
    });
  }

  if (!HEADED) return void console.log("SKIP item 9, focus after the user went back to another window: needs a window, run `pnpm test:e2e:headed`");
  assert.equal(process.platform, "linux", "the private X server is for Linux");

  for (const s of surfaces) {
    const commands = [
      ["snapshot"],
      ["fill", { selector: "#name", name: "Name", text: "hello" }],
      ["press", { key: "Backspace" }],
      ["scroll", { direction: "down", pixels: 400 }],
      ["screenshot"],
      ["wait", { ms: 300 }],
      ["eval", { script: "document.title" }],
      ["hover", { selector: "#corner", name: "Corner" }],
      ["click", { selector: "#corner", name: "Corner" }],
    ];
    const file = ["download", { selector: "#file", name: "File link", dir: h.downloads }];

    /** Run one command with the user in their own window; returns the focused window before and after it. */
    const reading = async (tab, [name, args = {}], { moves }) => {
      await h.lookAway();
      const before = h.focused();
      if (name === "screenshot") await s.shot(tab); else await s.call(name, { tab, ...args });
      // The window manager answers a little later: wait for a move that is due, and long enough to notice one that is not.
      let after = h.focused();
      for (let i = 0; i < (moves ? 60 : 6) && after === before; i++) {
        await sleep(50);
        after = h.focused();
      }
      return { name, before, after };
    };
    const readings = async (label, page, tab, list, taking) => {
      for (const command of list) {
        const moves = taking.includes(command[0]);
        const { name, before, after } = await reading(tab, command, { moves });
        console.log(`  ${s.name}, ${label}: ${name.padEnd(10)} ${before} -> ${after}`);
        assert.equal(before, "user-window");
        if (moves) assert.match(after, new RegExp(`^${page} - `), `${s.name} ${name} on the active tab: Chromium on Linux takes the focus, as documented. If it no longer does, the documentation is out of date`);
        else assert.equal(after, "user-window", `${s.name} ${name}, ${label}: the focus stays in the user's window`);
      }
    };

    await h.check(`item 9 (${s.name}): the user is back in another window: only click and download on the active tab take the focus (Linux), on a background tab nothing does`, async () => {
      const other = await s.call("open", { url: `${h.origin}/next` });
      for (const [page, list] of [["page", commands], ["links", [file]]]) {
        const path = `/${page}?focus-${s.name}`;
        await h.lookAway();
        const { tab, tabId } = await s.call("open", { url: `${h.origin}${path}`, front: true });
        assert.equal(await h.spy.active(), path, "--front brought it forward");
        await readings("active tab", page, tab, list, ["click", "download"]);
        assert.equal(await h.spy.active(), path, "still the active tab");

        await activate(other.tabId);
        assert.equal(await h.spy.active(), "/next");
        await readings("background tab", page, tab, list, []);
        assert.equal(await h.spy.active(), "/next", "and nothing brought the tab forward");
        if (page === "page") assert.equal(await h.spy.evalIn(tabId, "window.cornerClicks"), 2, "both clicks arrived");
        await s.call("close", { tab });
      }
      await s.call("close", { tab: other.tab });
    });
  }
});
