// Batch 2 item 9: two sessions snapshot the same tab; each one's refs keep
// pointing at the elements from its own snapshot.
import assert from "node:assert/strict";
import { servePages } from "./lib/helpers.mjs";
import { refByName, closeTabsOn } from "./lib/targeting.mjs";

export default async function ({ check, cli, sleep }) {
  const site = await servePages({
    "/": `<title>two sessions</title><div id="list"><button id="alpha" onclick="window.log.push('alpha')">Alpha</button></div>
<script>window.log = [];</script>`,
  });
  try {
    await check("item 9: refs from session A survive session B's snapshot of the same tab", async () => {
      const tab = (await cli("sess-a", ["open", `${site.origin}/`])).data.tab;
      await sleep(500);
      const aRef = refByName(await cli("sess-a", ["snapshot", "-i", "--tab", tab]), "Alpha");
      // A new first button shifts ref numbers, so B's ref of the same number is a different element.
      await cli("sess-a", ["eval", "document.querySelector('#list').insertAdjacentHTML('afterbegin', `<button id=\"beta\" onclick=\"window.log.push('beta')\">Beta</button>`); 1", "--tab", tab]);
      const bRef = refByName(await cli("sess-b", ["snapshot", "-i", "--tab", tab]), "Beta");
      assert.equal(aRef, bRef, "both sessions hold the same ref number for different elements");
      await cli("sess-a", ["click", aRef, "--tab", tab]);
      await cli("sess-b", ["click", `@${bRef}`, "--tab", tab]);
      assert.equal((await cli("sess-a", ["eval", "JSON.stringify(window.log)", "--tab", tab])).data.result, '["alpha","beta"]');
      // A third session cannot use a ref it never got.
      const res = await cli("sess-c", ["click", aRef, "--tab", tab], { allowFailure: true });
      assert.equal(res.code, "unknown_ref");
      assert.equal((await cli("sess-a", ["eval", "window.log.length", "--tab", tab])).data.result, 2);
    });
  } finally {
    await closeTabsOn(cli, [site.origin]);
    site.close();
  }
}
