// Batch 2 item 8: a covered button is never clicked through. target_covered;
// neither the button nor the overlay is clicked.
import assert from "node:assert/strict";
import { servePages } from "./lib/helpers.mjs";
import { refByName, closeTabsOn } from "./lib/targeting.mjs";

export default async function ({ check, cli, sleep }) {
  const site = await servePages({
    "/": `<title>covered</title>
<button id="pay" onclick="window.payClicks=(window.payClicks||0)+1">Pay</button>
<div id="captcha" class="modal overlay" onclick="window.overlayClicks=(window.overlayClicks||0)+1"
     style="position:fixed;inset:0;background:rgba(0,0,0,.4)">verify you are human</div>`,
  });
  try {
    await check("item 8: a button under an overlay reports target_covered and nothing is clicked", async () => {
      const tab = (await cli("item8", ["open", `${site.origin}/`])).data.tab;
      await sleep(500);
      const ref = refByName(await cli("item8", ["snapshot", "-i", "--tab", tab]), "Pay");
      assert.ok(ref, "the covered button still gets a ref");
      const res = await cli("item8", ["click", ref, "--tab", tab], { allowFailure: true });
      assert.equal(res.success, false);
      assert.equal(res.code, "target_covered");
      assert.match(res.error, /div#captcha\.modal\.overlay/);
      assert.ok(res.hint && res.action);
      assert.equal((await cli("item8", ["eval", "JSON.stringify([window.payClicks ?? 0, window.overlayClicks ?? 0])", "--tab", tab])).data.result, "[0,0]");
      // Once the overlay is gone the same ref clicks exactly once.
      await cli("item8", ["eval", "document.querySelector('#captcha').remove(); 1", "--tab", tab]);
      await cli("item8", ["click", ref, "--tab", tab]);
      assert.equal((await cli("item8", ["eval", "window.payClicks ?? 0", "--tab", tab])).data.result, 1);
    });
  } finally {
    await closeTabsOn(cli, [site.origin]);
    site.close();
  }
}
