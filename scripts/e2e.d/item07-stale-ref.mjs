// Batch 2 item 7: an old ref never clicks the wrong element. snapshot → cross-site
// navigation (or re-render) → click the old ref: stale_ref with a re-snapshot
// action, and no click anywhere on the page.
import assert from "node:assert/strict";
import { servePages } from "./lib/helpers.mjs";
import { refByName, closeTabsOn } from "./lib/targeting.mjs";

const counter = `<script>window.hits = []; document.addEventListener("click", (e) => window.hits.push(e.target.id), true);</script>`;

export default async function ({ check, cli, sleep }) {
  const siteA = await servePages({ "/": `<title>A</title><button id="a-go" onclick="window.aClicks=(window.aClicks||0)+1">Go</button>${counter}` });
  // Another origin whose button sits at the same XPath with the same name: an XPath fallback would hit it.
  const siteB = await servePages({ "/": `<title>B</title><button id="b-go" onclick="window.bClicks=(window.bClicks||0)+1">Go</button>${counter}` });
  try {
    await check("item 7: cross-site navigation makes old refs stale; nothing is clicked", async () => {
      const tab = (await cli("item7", ["open", `${siteA.origin}/`])).data.tab;
      await sleep(500);
      const ref = refByName(await cli("item7", ["snapshot", "-i", "--tab", tab]), "Go");
      const other = siteB.origin.replace("127.0.0.1", "localhost") + "/";
      await cli("item7", ["eval", `location.href = ${JSON.stringify(other)}; 1`, "--tab", tab]);
      await sleep(800);
      const res = await cli("item7", ["click", `@${ref}`, "--tab", tab], { allowFailure: true });
      assert.equal(res.success, false);
      assert.equal(res.code, "stale_ref");
      assert.match(res.action, /snapshot/);
      const page = JSON.parse((await cli("item7", ["eval", "JSON.stringify({ url: location.href, hits: window.hits, bClicks: window.bClicks ?? 0 })", "--tab", tab])).data.result);
      assert.deepEqual(page, { url: other, hits: [], bClicks: 0 });
      // wait uses the same codes as click.
      const waited = await cli("item7", ["wait", `@${ref}`, "1000", "--tab", tab], { allowFailure: true });
      assert.equal(waited.code, "stale_ref");
    });

    await check("item 7: a re-render that replaces the element makes the ref stale; a fresh ref works", async () => {
      const tab = (await cli("item7", ["open", `${siteA.origin}/`])).data.tab;
      await sleep(500);
      const ref = refByName(await cli("item7", ["snapshot", "-i", "--tab", tab]), "Go");
      await cli("item7", ["eval", "document.querySelector('#a-go').outerHTML = '<button id=\"a-go\" onclick=\"window.aClicks=(window.aClicks||0)+1\">Go</button>'; 1", "--tab", tab]);
      const res = await cli("item7", ["click", ref, "--tab", tab], { allowFailure: true });
      assert.equal(res.code, "stale_ref");
      assert.equal((await cli("item7", ["eval", "window.aClicks ?? 0", "--tab", tab])).data.result, 0);
      const fresh = refByName(await cli("item7", ["snapshot", "-i", "--tab", tab]), "Go");
      await cli("item7", ["click", `@${fresh}`, "--tab", tab]);
      assert.equal((await cli("item7", ["eval", "window.aClicks ?? 0", "--tab", tab])).data.result, 1);
    });

    await check("item 7: an unknown ref says to snapshot first", async () => {
      const tab = (await cli("item7", ["open", `${siteA.origin}/`])).data.tab;
      const res = await cli("item7", ["click", "99", "--tab", tab], { allowFailure: true });
      assert.equal(res.code, "unknown_ref");
      assert.match(res.hint, /snapshot/);
      assert.match(res.action, /snapshot/);
      assert.equal((await cli("item7", ["wait", "@99", "1000", "--tab", tab], { allowFailure: true })).code, "unknown_ref");
    });
  } finally {
    await closeTabsOn(cli, [siteA.origin, siteB.origin]);
    siteA.close();
    siteB.close();
  }
}
