#!/usr/bin/env node
// Batch 8 (B8r6 item 1): the last tab of ma-browser's own browser is never closed,
// since closing it quits the browser with no tab snapshot, outside
// closeManagedBrowser. close --id, tab close --id and tab close 0 (CLI), close with
// a tab (MCP) are refused with last_tab and point at mode restart; the browser keeps
// running, the daemon stays connected to it and its log shows no exit.
// With a window (E2E_HEADED=1, `pnpm test:e2e:headed`) it runs headed, the case
// where Chromium quits with its last window.
// Usage: [E2E_HEADED=1] node scripts/e2e-b8-last-tab.mjs [dist]
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HEADED, assert, runBatch4, sleep } from "./lib/e2e-batch4.mjs";
import { alive, useOwnTmpdir } from "./lib/e2e-sessions-harness.mjs";
import { useOwnNamespaces } from "./lib/own-namespaces.mjs";

await useOwnNamespaces();
useOwnTmpdir();

await runBatch4(async (h) => {
  const [cli, mcp] = await h.surfaces("b8-last");
  const pid = Number(readFileSync(join(h.home, "browser", "browser-pid"), "utf8"));
  const pages = async () => (await h.spy.send("Target.getTargets")).targetInfos.filter((t) => t.type === "page");

  await h.check(`B8r6 item 1 (CLI and MCP, ${HEADED ? "headed" : "headless"}): the managed browser's last tab is not closed`, async () => {
    // The user closes everything but one tab.
    const { tab } = await cli.call("open", { url: `${h.origin}/only` });
    for (const t of await pages()) {
      if (t.targetId !== (await h.targetOf(tab))) await h.spy.send("Target.closeTarget", { targetId: t.targetId });
    }
    for (let i = 0; i < 50 && (await pages()).length > 1; i++) await sleep(100);
    const [only] = await pages();
    assert.equal((await pages()).length, 1, "one tab left");
    const refused = (name, r) => {
      assert.equal(r.success, false, `${name}: ${JSON.stringify(r)}`);
      assert.match(JSON.stringify(r), /last_tab|last tab/, name);
      assert.match(JSON.stringify(r), /mode restart/, name);
      console.log(`  ${name}: refused (${r.code ?? ""} ${r.action ?? ""})`);
    };
    refused("CLI close (its own current tab)", await cli.raw(["close"]));
    // close --id names the tab: the session's current tab is now another one, closed by the user,
    // so a close that ignored --id would find no current tab instead of the last one.
    const { tab: other } = await cli.call("open", { url: `${h.origin}/other` });
    await h.spy.send("Target.closeTarget", { targetId: await h.targetOf(other) });
    for (let i = 0; i < 50 && (await pages()).length > 1; i++) await sleep(100);
    const plain = await cli.raw(["close"]);
    assert.equal(plain.code, "no_current_tab", `plain close after its current tab went: ${JSON.stringify(plain)}`);
    const tries = [
      ["CLI close --id", () => cli.raw(["close", "--id", tab])],
      ["CLI tab close --id", () => cli.raw(["tab", "close", "--id", tab])],
      ["CLI tab close 0", () => cli.raw(["tab", "close", "0"])],
      ["MCP close {tab}", () => mcp.try("close", { tab })],
    ];
    for (const [name, run] of tries) {
      refused(name, await run());
    }
    await sleep(1500);
    assert.deepEqual((await pages()).map((t) => t.targetId), [only.targetId], "the tab is still open");
    assert.ok(alive(pid), `browser ${pid} still runs`);
    const status = await h.status();
    assert.equal(status.cdpConnected, true, "the daemon is still connected");
    const log = h.daemonLog();
    assert.doesNotMatch(log, /managed browser pid \d+ ended/, "no exit in the daemon log");
    console.log(`  browser ${pid} still runs, 1 tab, daemon connected, no exit in its log`);
  });
}, { ownBrowser: true });
