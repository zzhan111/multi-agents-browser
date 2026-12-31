// ma-guard: test-only — test or measurement tooling: it ends only the throwaway browsers, daemons and helpers it started itself (restart-guard.mjs)
// Batch 2 items 7 + 20: a ref taken before its browser was detached never
// clicks a different element after re-attach. The page changes while the
// daemon is detached (same document, no navigation):
//   A  the two buttons swap places   → the old ref still clicks Alpha
//   B  Alpha is replaced in place    → stale_ref, nothing clicked
//   C  nothing changes               → the old ref still clicks Alpha
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { servePages } from "./lib/helpers.mjs";
import { rawCdp, refByName } from "./lib/targeting.mjs";
import { seedNewProfileLocalState } from "../../packages/shared/src/chrome-local-state.mjs";

const PAGE = `<title>reattach</title><div id="box"><button id="btn-a">Alpha</button><button id="btn-b">Beta</button></div>
<script>window.hits = []; document.addEventListener("click", (e) => window.hits.push(e.target.id), true);</script>`;

export default async function ({ check, cli, sleep, freePort, home }) {
  const site = await servePages({ "/": PAGE });
  const port = await freePort();
  const B = String(port);
  seedNewProfileLocalState(join(home, "reattach-profile"));
  const chrome = spawn(process.env.CHROMIUM ?? "/usr/lib/chromium/chromium", ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${join(home, "reattach-profile")}`, "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-component-update", "about:blank"], { stdio: "ignore" });
  for (let i = 0; i < 100; i++) { try { await fetch(`http://127.0.0.1:${port}/json/version`); break; } catch { await sleep(100); } }
  const raw = await rawCdp(port);
  const pageEval = async (targetId, expression) => (await raw.inTab(targetId, "Runtime.evaluate", { expression, returnByValue: true })).result.result.value;

  // Snapshot @Alpha, detach, run `change` in the page, re-attach, click the old ref.
  const scenario = async (change) => {
    await cli("reattach", ["cdp", "attach", B]);
    const tab = (await cli("reattach", ["tab", "new", `${site.origin}/`, "--browser", B])).data.tab;
    await sleep(300);
    const targetId = (await cli("reattach", ["tab", "list"])).data.tabs.find((t) => t.tab === tab).tabId;
    const ref = refByName(await cli("reattach", ["snapshot", "-i", "--tab", tab]), "Alpha");
    await cli("reattach", ["cdp", "detach", B]);
    const before = await raw.inTab(targetId, "Page.getFrameTree", {});
    if (change) await pageEval(targetId, change);
    const after = await raw.inTab(targetId, "Page.getFrameTree", {});
    assert.equal(after.result.frameTree.frame.loaderId, before.result.frameTree.frame.loaderId, "same document");
    await cli("reattach", ["cdp", "attach", B]);
    const res = await cli("reattach", ["click", `@${ref}`, "--tab", tab], { allowFailure: true });
    const hits = JSON.parse(await pageEval(targetId, "JSON.stringify(window.hits)"));
    await cli("reattach", ["tab", "close", "--id", tab]);
    await cli("reattach", ["cdp", "detach", B]);
    return { res, hits };
  };

  try {
    await check("item 7/20: after re-attach, swapped buttons: the old ref still clicks the original element", async () => {
      const { res, hits } = await scenario("const b = document.querySelector('#btn-b'); b.parentNode.insertBefore(b, document.querySelector('#btn-a')); 1");
      // The ref holds the node itself (backendNodeId), so a moved Alpha is still Alpha.
      assert.equal(res.success, true, JSON.stringify(res));
      assert.deepEqual(hits, ["btn-a"], "clicked the original Alpha, not whatever took its place");
    });
    await check("item 7/20: after re-attach, an element replaced in place: stale_ref, nothing clicked", async () => {
      const { res, hits } = await scenario("document.querySelector('#btn-a').outerHTML = '<button id=\"btn-c\">Danger Delete All</button>'; 1");
      assert.equal(res.success, false);
      assert.equal(res.code, "stale_ref");
      assert.deepEqual(hits, []);
    });
    await check("item 7/20: after re-attach with an unchanged page the old ref still clicks", async () => {
      const { res, hits } = await scenario(null);
      assert.equal(res.success, true, JSON.stringify(res));
      assert.deepEqual(hits, ["btn-a"]);
    });
  } finally {
    raw.close();
    site.close();
    if (chrome.exitCode === null) await new Promise((r) => { chrome.once("exit", r); chrome.kill(); });
  }
}
