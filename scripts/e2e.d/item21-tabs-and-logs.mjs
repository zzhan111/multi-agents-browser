// Batch 2 item 21: tab select prints the real short ID, hex short IDs are never
// truncated, and the daemon log has no listener-leak warning. Runs after the
// other item files (sorted by name) so the log covers the whole suite.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cliText } from "./lib/helpers.mjs";

export default async function (ctx) {
  const { check, cli } = ctx;
  await check("item 21: tab select prints the short ID and brings the tab forward; IDs like 427f stay intact", async () => {
    const tab = (await cli("item21", ["open", ctx.origin + "/form"])).data.tab;
    await ctx.sleep(300);
    const sel = await cliText(ctx, "item21", ["tab", "select", "--id", tab]);
    assert.equal(sel.code, 0, sel.stderr);
    assert.match(sel.stdout, new RegExp(`已切换到标签页 ${tab}:`));
    assert.doesNotMatch(sel.stdout, /undefined/);
    // The selected tab is the page in front (Target.activateTarget).
    assert.equal((await cli("item21", ["eval", "document.visibilityState", "--tab", tab])).data.result, "visible");
    // `open --tab <hex id>` keeps the ID verbatim (was parseInt'ed: 427f → 427).
    const reopened = await cli("item21", ["open", ctx.origin + "/form#x", "--tab", tab]);
    assert.equal(reopened.data.tab, tab);
    const digits = await cli("item21", ["open", ctx.origin + "/form", "--tab", "427f"], { allowFailure: true });
    assert.equal(digits.success, false);
    assert.match(digits.error, /427f/, "the error names the full ID, not 427");

    // Positional short IDs: select works without --id; hex IDs that start with
    // digits never fall back to an index (0a1b was tab 0, 1f2e closed tab 1).
    const other = (await cli("item21", ["open", ctx.origin + "/form#other"])).data.tab;
    await ctx.sleep(300);
    const pos = await cliText(ctx, "item21", ["tab", "select", tab]);
    assert.equal(pos.code, 0, pos.stderr);
    assert.match(pos.stdout, new RegExp(`已切换到标签页 ${tab}:`));
    const tabsBefore = (await cli("item21", ["tab", "list"])).data.tabs.map((t) => t.tab).sort();
    for (const args of [["tab", "0a1b"], ["tab", "select", "0a1b"], ["tab", "close", "1f2e"], ["tab", "427f"]]) {
      const r = await cli("item21", args, { allowFailure: true });
      assert.equal(r.success, false, `${args.join(" ")} must not match an index`);
      assert.match(r.error, new RegExp(args.at(-1)), "the error names the full ID");
    }
    assert.deepEqual((await cli("item21", ["tab", "list"])).data.tabs.map((t) => t.tab).sort(), tabsBefore, "no tab was closed");
    await cli("item21", ["tab", "close", other]);
    assert.ok(!(await cli("item21", ["tab", "list"])).data.tabs.some((t) => t.tab === other), "tab close <short ID> closes that tab");
    await cli("item21", ["tab", "close", "--id", tab]);
  });

  await check("item 21: daemon log has no listener-leak warning after the suite", async () => {
    const log = readFileSync(join(ctx.home, "logs", "daemon.log"), "utf8");
    assert.doesNotMatch(log, /MaxListenersExceededWarning|memory leak detected/);
  });
}
