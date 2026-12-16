#!/usr/bin/env node
// Item 20: a tab's state (lease, refs, event buffers) survives its browser
// being detached and attached again, and goes only when the tab is closed. A
// crashed tab reports tab_crashed at once and never holds up other commands.
// Usage: CHROMIUM=<chrome> node scripts/e2e-20-detach-crash.mjs [dist]
import assert from "node:assert/strict";
import { join } from "node:path";
import { freePort, sleep, startHarness } from "./lib/e2e-sessions-harness.mjs";

const h = await startHarness();
const { cli, origin, check } = h;
const owner = { BB_SESSION_ID: "owner" };
const other = { BB_SESSION_ID: "other" };
const timed = async (fn) => { const t = performance.now(); const r = await fn(); return [r, performance.now() - t]; };

/** One browser-level CDP call over a short-lived socket. */
async function browserCall(port, method, params = {}) {
  const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const ws = new WebSocket(webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.addEventListener("open", r, { once: true }); ws.addEventListener("error", j, { once: true }); });
  const reply = new Promise((r) => ws.addEventListener("message", (e) => { const m = JSON.parse(e.data); if (m.id === 1) r(m.result); }));
  ws.send(JSON.stringify({ id: 1, method, params }));
  try { return await reply; } finally { ws.close(); }
}
const rendererPids = async (port) => new Set((await browserCall(port, "SystemInfo.getProcessInfo")).processInfo.filter((p) => p.type === "renderer").map((p) => p.id));

/**
 * Crash a tab's renderer the way a user would, by loading chrome://crash over
 * the tab's own page socket, confirmed by Inspector.targetCrashed. On a CI
 * runner that navigation (and Page.crash) left the renderer dying without
 * Chrome ever reporting it, so after 5 s fall back to killing the tab's
 * renderer process, which Chrome always reports as a crash. `candidates` are
 * the renderers that appeared with the tab (it, plus spares or blank pages);
 * they are killed one at a time until the tab's crash is reported. Returns
 * when the crash was reported.
 */
async function crash(port, targetId, candidates) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/devtools/page/${targetId}`);
  await new Promise((r, j) => { ws.addEventListener("open", r, { once: true }); ws.addEventListener("error", j, { once: true }); });
  let crashed;
  const done = new Promise((r) => { crashed = r; });
  ws.addEventListener("message", (e) => { if (JSON.parse(e.data).method === "Inspector.targetCrashed") crashed(performance.now()); });
  const within = (ms) => Promise.race([done, sleep(ms).then(() => null)]);
  ws.send(JSON.stringify({ id: 1, method: "Inspector.enable" }));
  // E2E_CRASH_VIA=kill exercises the fallback alone.
  const viaUrl = process.env.E2E_CRASH_VIA !== "kill";
  if (viaUrl) ws.send(JSON.stringify({ id: 2, method: "Page.navigate", params: { url: "chrome://crash" } }));
  let method = "chrome://crash";
  const t0 = performance.now();
  let at = viaUrl ? await within(5000) : null;
  for (const pid of candidates) {
    if (at) break;
    method = `kill -9 renderer ${pid}`;
    try { process.kill(pid, "SIGKILL"); } catch { continue; }
    at = await within(3000);
  }
  if (!at) throw new Error(`the tab did not crash (renderers tried: ${candidates})`);
  console.log(`  crashed via ${method}, reported ${Math.round(at - t0)}ms after the first attempt`);
  ws.close();
  return at;
}

await h.run(async () => {
  await check("detach + attach: lease, refs and captured events survive; closing the tab drops them", async () => {
    const port = await freePort();
    const U = String(port);
    await h.startBrowser(port, join(h.home, "second-profile"));
    await cli(owner, ["cdp", "attach", U]);
    const tab = (await cli(owner, ["tab", "new", `${origin}/page`, "--browser", U])).data.tab;
    await sleep(500);
    await cli(owner, ["tab", "claim", "--id", tab]);
    const snap = await cli(owner, ["snapshot", "-i", "--tab", tab]);
    const go = Object.entries(snap.data.snapshotData.refs).find(([, r]) => r.tagName === "button")[0];
    await cli(owner, ["eval", "fetch('/ping-page').then((r) => r.status)", "--tab", tab]);
    assert.equal((await cli(owner, ["network", "requests", "ping-page", "--tab", tab])).data.networkRequests.length, 1);

    await cli(owner, ["cdp", "detach", U]);
    assert.ok(!(await cli(owner, ["tab", "list"])).data.tabs.some((t) => t.tab === tab), "a detached browser's tabs leave the tab list");
    assert.equal((await cli(owner, ["get", "url", "--tab", tab], { allowFailure: true })).success, false, "its short ID no longer resolves");

    await cli(owner, ["cdp", "attach", U]);
    assert.ok((await cli(owner, ["tab", "list"])).data.tabs.some((t) => t.tab === tab), "same short ID after re-attach");
    assert.match((await cli(other, ["get", "url", "--tab", tab], { allowFailure: true })).error, /exclusively held/, "lease kept");
    await cli(owner, ["click", go, "--tab", tab]);
    assert.equal((await cli(owner, ["eval", "window.clicks", "--tab", tab])).data.result, 1, "the old ref still clicks its button");
    assert.equal((await cli(owner, ["network", "requests", "ping-page", "--tab", tab])).data.networkRequests.length, 1, "events captured before the detach are kept");

    await cli(owner, ["tab", "close", "--id", tab]);
    await sleep(300);
    assert.ok(!(await h.status()).tabs.some((t) => t.shortId === tab), "closing the tab drops its state");
    assert.equal((await cli(owner, ["get", "url", "--tab", tab], { allowFailure: true })).success, false);
    await cli(owner, ["cdp", "detach", U]);
  });

  await check("crash: tab_crashed at once, in-flight call released, other tabs unaffected, lease kept until close", async () => {
    const healthy = (await cli(other, ["tab", "new", `${origin}/healthy`])).data.tab;
    await sleep(500);
    // Its own site (localhost, not 127.0.0.1), so site isolation gives it its own renderer process.
    const before = await rendererPids(h.cdpPort);
    const crashUrl = `${origin.replace("127.0.0.1", "localhost")}/crashme`;
    const opened = (await cli(owner, ["tab", "new", crashUrl])).data;
    const tab = opened.tab;
    for (let i = 0; i < 50 && (await cli(owner, ["get", "url", "--tab", tab])).data.value !== crashUrl; i++) await sleep(100);
    const fresh = [...(await rendererPids(h.cdpPort))].filter((pid) => !before.has(pid)).sort((a, b) => a - b);
    assert.ok(fresh.length > 0, "the crash tab got a renderer of its own");
    await cli(owner, ["tab", "claim", "--id", tab]);
    // A call stuck in the page (a 30 s promise) when the renderer dies.
    const stuck = timed(() => cli(owner, ["eval", "new Promise((r) => setTimeout(() => r('late'), 30000))", "--tab", tab], { allowFailure: true }));
    await sleep(800);
    const crashedAt = await crash(h.cdpPort, opened.tabId, fresh);
    const [stuckResult] = await stuck;
    assert.equal(stuckResult.success, false);
    assert.match(stuckResult.error, /tab_crashed/);
    assert.ok(performance.now() - crashedAt < 5000, `the stuck call ended ${Math.round(performance.now() - crashedAt)}ms after the crash`);

    const [snap, snapMs] = await timed(() => cli(owner, ["snapshot", "--tab", tab], { allowFailure: true }));
    assert.equal(snap.success, false);
    assert.match(snap.error, /tab_crashed/);
    assert.ok(snap.hint && snap.action === `ma-browser tab close --id ${tab}` && snap.code === "tab_crashed", JSON.stringify(snap));
    assert.ok(snapMs < 3000, `snapshot on the crashed tab took ${Math.round(snapMs)}ms`);
    const [next, nextMs] = await timed(() => cli(other, ["get", "url", "--tab", healthy]));
    assert.equal(next.data.value, `${origin}/healthy`);
    assert.ok(nextMs < 3000, `a command on another tab took ${Math.round(nextMs)}ms`);
    assert.equal((await h.status()).tabs.find((t) => t.shortId === tab)?.leaseOwner, "owner", "the crashed tab keeps its lease");

    await cli(owner, ["refresh", "--tab", tab]);
    await sleep(800);
    assert.equal((await cli(owner, ["get", "url", "--tab", tab])).data.value, crashUrl, "a reload brings the tab back");
    await cli(owner, ["tab", "close", "--id", tab]);
    await sleep(300);
    assert.ok(!(await h.status()).tabs.some((t) => t.shortId === tab));
  });
});
