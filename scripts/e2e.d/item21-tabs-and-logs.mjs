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
    await cli("item21", ["tab", "close", "--id", tab]);
  });

  await check("item 21: daemon log has no listener-leak warning after the suite", async () => {
    const log = readFileSync(join(ctx.home, "logs", "daemon.log"), "utf8");
    assert.doesNotMatch(log, /MaxListenersExceededWarning|memory leak detected/);
  });
}
