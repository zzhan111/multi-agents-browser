#!/usr/bin/env node
// ma-guard: test-only — test or measurement tooling: it ends only the throwaway browsers, daemons and helpers it started itself (restart-guard.mjs)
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
    // Where chrome://crash leaves the renderer hung (sandboxed Linux), the
    // liveness check ends the call first; either way it ends within seconds.
    assert.match(stuckResult.error, /tab_crashed|tab_unresponsive/);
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

  await check("open chrome://crash (audit steps): the next command answers within seconds, other tabs unaffected", async () => {
    const healthy = (await cli(other, ["tab", "new", `${origin}/healthy-2`])).data.tab;
    const tab = (await cli(owner, ["tab", "new", `${origin.replace("127.0.0.1", "localhost")}/to-crash`])).data.tab;
    await sleep(500);
    await cli(owner, ["open", "chrome://crash", "--tab", tab], { allowFailure: true }); // reports net::ERR_ABORTED
    await sleep(1000);
    for (const args of [["snapshot"], ["get", "url"]]) {
      const [r, ms] = await timed(() => cli(owner, [...args, "--tab", tab], { allowFailure: true }));
      console.log(`  ${args[0]} after chrome://crash: ${r.code} in ${Math.round(ms)}ms`);
      assert.equal(r.success, false);
      assert.ok(["tab_crashed", "tab_unresponsive"].includes(r.code), JSON.stringify(r));
      assert.ok(r.hint && r.action === `ma-browser tab close --id ${tab}`, JSON.stringify(r));
      assert.ok(ms < 8000, `${args[0]} took ${Math.round(ms)}ms`);
    }
    const [next, nextMs] = await timed(() => cli(other, ["get", "url", "--tab", healthy]));
    assert.equal(next.data.value, `${origin}/healthy-2`);
    assert.ok(nextMs < 3000, `a command on another tab took ${Math.round(nextMs)}ms`);
    // Opening a new address answers within seconds: the page loads, or (where the
    // renderer stays stuck) a tab_unresponsive that says how to recover.
    const [opened, openMs] = await timed(() => cli(owner, ["open", `${origin}/after`, "--tab", tab], { allowFailure: true }));
    console.log(`  open after chrome://crash: ${opened.success ? opened.data.url : opened.code} in ${Math.round(openMs)}ms`);
    assert.ok(openMs < 10000, `open took ${Math.round(openMs)}ms`);
    if (opened.success) {
      assert.equal(opened.data.url, `${origin}/after`);
      assert.equal((await cli(owner, ["get", "url", "--tab", tab])).data.value, `${origin}/after`);
    } else {
      assert.equal(opened.code, "tab_unresponsive", JSON.stringify(opened));
      assert.match(opened.hint, /不同源/, "says how to recover");
    }
    await cli(owner, ["tab", "close", "--id", tab]);
    await sleep(300);
    assert.ok(!(await cli(owner, ["tab", "list"])).data.tabs.some((t) => t.tab === tab), "the broken tab closes");
  });

  await check("hung renderer: the first command times out on its budget, later ones fail in seconds, navigating away recovers it", async () => {
    const tab = (await cli(owner, ["tab", "new", `${origin.replace("127.0.0.1", "localhost")}/hang`])).data.tab;
    await sleep(1500); // the page is now stuck in a sync loop
    const [first, firstMs] = await timed(() => cli({ ...owner, BB_COMMAND_TIMEOUT_SNAPSHOT_MS: "5000" }, ["snapshot", "--tab", tab], { allowFailure: true }));
    assert.equal(first.code, "timeout", JSON.stringify(first));
    assert.match(first.hint, new RegExp(`tab close --id ${tab}`), "its opener is told it may close it");
    const [second, secondMs] = await timed(() => cli(owner, ["get", "title", "--tab", tab], { allowFailure: true }));
    assert.equal(second.code, "tab_unresponsive", JSON.stringify(second));
    assert.equal(second.action, `ma-browser tab close --id ${tab}`, "its opener may close it");
    assert.ok(secondMs < 5000, `a later command took ${Math.round(secondMs)}ms`);
    console.log(`  hung tab: first ${Math.round(firstMs)}ms (budget 5000), next ${Math.round(secondMs)}ms`);
    await cli(owner, ["open", `${origin}/recovered`, "--tab", tab], { allowFailure: true });
    await sleep(500);
    assert.equal((await cli(owner, ["get", "url", "--tab", tab])).data.value, `${origin}/recovered`, "a new page in the tab works again");
    await cli(owner, ["tab", "close", "--id", tab]);
  });

  await check("open on a hung tab returns in seconds and loads the page, same-origin or not; refresh recovers it too", async () => {
    const loc = origin.replace("127.0.0.1", "localhost");
    const cases = [
      ["same-origin, not yet known hung", `${loc}/same`, false],
      ["cross-origin, not yet known hung", `${origin}/cross`, false],
      ["same-origin, after tab_unresponsive", `${loc}/same-2`, true],
    ];
    for (const [name, url, marked] of cases) {
      const tab = (await cli(owner, ["tab", "new", `${loc}/hang`])).data.tab;
      await sleep(1500);
      if (marked) await cli({ ...owner, BB_COMMAND_TIMEOUT_GET_MS: "3000" }, ["get", "title", "--tab", tab], { allowFailure: true });
      const [r, ms] = await timed(() => cli(owner, ["open", url, "--tab", tab], { allowFailure: true }));
      console.log(`  open on hung tab (${name}): ${r.success ? r.data.url : r.code} in ${Math.round(ms)}ms`);
      assert.equal(r.success, true, `${name}: ${JSON.stringify(r)}`);
      assert.equal(r.data.url, url);
      assert.equal(r.data.readyState, "complete");
      assert.ok(ms < 6000, `${name}: open took ${Math.round(ms)}ms`);
      assert.equal((await cli(owner, ["get", "url", "--tab", tab])).data.value, url);
      await cli(owner, ["tab", "close", "--id", tab]);
    }
    const tab = (await cli(owner, ["tab", "new", `${loc}/hang`])).data.tab;
    await sleep(1500);
    await cli({ ...owner, BB_COMMAND_TIMEOUT_GET_MS: "3000" }, ["get", "title", "--tab", tab], { allowFailure: true });
    const [r, ms] = await timed(() => cli(owner, ["refresh", "--tab", tab], { allowFailure: true }));
    assert.equal(r.success, true, JSON.stringify(r));
    // The reloaded page hangs again 500 ms after load; ask before that.
    const url = await cli(owner, ["get", "url", "--tab", tab], { allowFailure: true });
    console.log(`  refresh on hung tab: ${Math.round(ms)}ms, then get url ${url.success ? "ok" : url.code}`);
    assert.equal(url.data?.value, `${loc}/hang`, JSON.stringify(url));
    await cli(owner, ["tab", "close", "--id", tab]);
  });

  await check("refresh and open on a hung or crashed tab: never a success that recovered nothing, never an unmarked tab_unresponsive", async () => {
    const loc = origin.replace("127.0.0.1", "localhost");
    // Hung but not yet marked: refresh stops the loop, reloads, and the page answers.
    let tab = (await cli(owner, ["tab", "new", `${loc}/hang-on-demand`])).data.tab;
    await cli(owner, ["eval", "window.__startHang()", "--tab", tab]);
    await sleep(600);
    let [r, ms] = await timed(() => cli(owner, ["refresh", "--tab", tab], { allowFailure: true }));
    console.log(`  refresh on unmarked hung tab: ${r.success ? "ok" : r.code} in ${Math.round(ms)}ms`);
    assert.equal(r.success, true, JSON.stringify(r));
    assert.ok(ms < 6000, `refresh took ${Math.round(ms)}ms`);
    let next;
    [next, ms] = await timed(() => cli({ ...owner, BB_COMMAND_TIMEOUT_GET_MS: "4000" }, ["get", "title", "--tab", tab], { allowFailure: true }));
    assert.equal(next.data?.value, "hang-on-demand", JSON.stringify(next));
    assert.ok(ms < 2000, `get title after refresh took ${Math.round(ms)}ms`);
    // A page that loops again on reload: refresh reports it, it does not claim success.
    await cli({ ...owner, BB_COMMAND_TIMEOUT_OPEN_MS: "5000" }, ["open", `${origin}/loop-on-load`, "--tab", tab], { allowFailure: true });
    [r, ms] = await timed(() => cli(owner, ["refresh", "--tab", tab], { allowFailure: true }));
    console.log(`  refresh on a page that loops on load: ${r.success ? "ok" : r.code} in ${Math.round(ms)}ms`);
    assert.equal(r.code, "tab_unresponsive", JSON.stringify(r));
    assert.ok(ms < 10000, `refresh took ${Math.round(ms)}ms`);
    await cli(owner, ["tab", "close", "--id", tab]);

    // Crashed, then open a page that loops while loading: tab_unresponsive, and the tab stays marked.
    tab = (await cli(owner, ["tab", "new", `${loc}/to-crash-2`])).data.tab;
    await cli(owner, ["open", "chrome://crash", "--tab", tab], { allowFailure: true });
    await sleep(500);
    [r, ms] = await timed(() => cli(owner, ["open", `${origin}/loop-on-load`, "--tab", tab], { allowFailure: true }));
    console.log(`  open loop-on-load after crash: ${r.success ? "ok" : r.code} in ${Math.round(ms)}ms`);
    assert.equal(r.code, "tab_unresponsive", JSON.stringify(r));
    assert.ok(ms < 10000, `open took ${Math.round(ms)}ms`);
    assert.match(r.hint, /可能还在加载，也可能卡住了/);
    assert.doesNotMatch(`${r.action}`, /tab close/);
    [next, ms] = await timed(() => cli({ ...owner, BB_COMMAND_TIMEOUT_SNAPSHOT_MS: "8000" }, ["snapshot", "--tab", tab], { allowFailure: true }));
    console.log(`  snapshot after that: ${next.code} in ${Math.round(ms)}ms`);
    assert.equal(next.code, "tab_unresponsive", JSON.stringify(next));
    assert.ok(ms < 4000, `snapshot took ${Math.round(ms)}ms`);
    await cli(owner, ["tab", "close", "--id", tab]);

    // Hung tab, open a page with a 7 s sync script that then finishes: either it
    // loads, or the error does not claim the page failed; either way it is fine after.
    tab = (await cli(owner, ["tab", "new", `${loc}/hang`])).data.tab;
    await sleep(1500);
    [r, ms] = await timed(() => cli(owner, ["open", `${origin}/heavy-7s`, "--tab", tab], { allowFailure: true }));
    console.log(`  open heavy-7s from hung tab: ${r.success ? "ok" : r.code} in ${Math.round(ms)}ms`);
    if (!r.success) {
      assert.equal(r.code, "tab_unresponsive", JSON.stringify(r));
      assert.match(r.hint, /可能还在加载/);
    }
    await sleep(2000);
    assert.equal((await cli(owner, ["get", "title", "--tab", tab])).data.value, "heavy");
    await cli(owner, ["tab", "close", "--id", tab]);
  });

  await check("a page that answers \"loading\" once and then loops: open and refresh report tab_unresponsive, not success", async () => {
    const loc = origin.replace("127.0.0.1", "localhost");
    const tab = (await cli(owner, ["tab", "new", `${loc}/hang`])).data.tab;
    await sleep(1500);
    for (const args of [["open", `${origin}/chunk-loop`], ["refresh"]]) {
      const [r, ms] = await timed(() => cli(owner, [...args, "--tab", tab], { allowFailure: true }));
      console.log(`  ${args[0]} chunk-loop: ${r.success ? `ok (${r.data?.readyState})` : r.code} in ${Math.round(ms)}ms`);
      assert.equal(r.code, "tab_unresponsive", JSON.stringify(r));
      assert.ok(ms < 12000, `${args[0]} took ${Math.round(ms)}ms`);
      assert.match(r.hint, /可能还在加载，也可能卡住了/, "the navigation was sent: the hint does not claim nothing happened");
      assert.doesNotMatch(r.hint, /没有发给页面/);
      const [snap, snapMs] = await timed(() => cli({ ...owner, BB_COMMAND_TIMEOUT_SNAPSHOT_MS: "8000" }, ["snapshot", "--tab", tab], { allowFailure: true }));
      console.log(`  snapshot after ${args[0]}: ${snap.code} in ${Math.round(snapMs)}ms`);
      assert.equal(snap.code, "tab_unresponsive", JSON.stringify(snap));
      assert.ok(snapMs < 4000, `snapshot took ${Math.round(snapMs)}ms`);
    }
    await cli(owner, ["tab", "close", "--id", tab]);
  });

  await check("busy but alive pages are never called unresponsive, and a click waits instead of failing", async () => {
    const tab = (await cli(owner, ["tab", "new", `${origin}/blocker`])).data.tab;
    // An agent's own 6 s sync eval, and an 8 s async one, both finish.
    const sync = await cli(owner, ["eval", "const t = Date.now(); while (Date.now() - t < 6000) {} return 'done'", "--tab", tab]);
    assert.equal(sync.data.result, "done");
    const slow = await cli(owner, ["eval", "new Promise((r) => setTimeout(() => r('late'), 8000))", "--tab", tab]);
    assert.equal(slow.data.result, "late");
    // The page's own script holds the main thread for 8 s; a click on another
    // button meanwhile waits and lands exactly once.
    const refs = (await cli(owner, ["snapshot", "-i", "--tab", tab])).data.snapshotData.refs;
    const count = Object.entries(refs).find(([, r]) => r.name === "Count")[0];
    await cli(owner, ["eval", "setTimeout(() => document.getElementById('block').click(), 0)", "--tab", tab]);
    await sleep(300);
    const [click, clickMs] = await timed(() => cli(owner, ["click", count, "--tab", tab], { allowFailure: true }));
    assert.equal(click.success, true, JSON.stringify(click));
    assert.ok(clickMs > 5000, `click returned after ${Math.round(clickMs)}ms, before the page was free`);
    await sleep(2000);
    assert.equal((await cli(owner, ["eval", "window.clicks || 0", "--tab", tab])).data.result, 1);
    await cli(owner, ["tab", "close", "--id", tab]);
  });

  await check("a hung tab the session did not open: neither the timeout nor tab_unresponsive tells the agent to close it", async () => {
    const noClose = (r, what) => {
      assert.doesNotMatch(`${r.action}`, /tab close/, `${what}: action ${JSON.stringify(r)}`);
      assert.doesNotMatch(`${r.hint}`, /tab close/, `${what}: hint`);
      assert.match(r.hint, /不要关闭/, `${what}: hint says not to close`);
    };
    // The user's own tab (opened outside ma-browser), and a tab another session opened.
    const created = await (await fetch(`http://127.0.0.1:${h.cdpPort}/json/new?${origin.replace("127.0.0.1", "localhost")}/hang`, { method: "PUT" })).json();
    await sleep(500);
    const userTab = (await cli(owner, ["tab", "list"])).data.tabs.find((t) => created.id.toLowerCase().endsWith(t.tab.toLowerCase())).tab;
    const otherTab = (await cli(other, ["tab", "new", `${origin.replace("127.0.0.1", "localhost")}/hang`])).data.tab;
    await sleep(1500);
    for (const [tab, whose] of [[userTab, "user tab"], [otherTab, "other session's tab"]]) {
      const timedOut = await cli({ ...owner, BB_COMMAND_TIMEOUT_GET_MS: "3000" }, ["get", "title", "--tab", tab], { allowFailure: true });
      assert.equal(timedOut.code, "timeout", JSON.stringify(timedOut));
      assert.equal(timedOut.action, "", `${whose}: timeout action is empty`);
      noClose(timedOut, `${whose} timeout`);
      assert.doesNotMatch(timedOut.error, /tab close/, `${whose}: error text`);
      const r = await cli(owner, ["get", "title", "--tab", tab], { allowFailure: true });
      assert.equal(r.code, "tab_unresponsive", JSON.stringify(r));
      assert.equal(r.action, "", "no close suggestion on someone else's tab");
      noClose(r, `${whose} tab_unresponsive`);
    }
    // The session that opened the tab is still told it may close it.
    assert.equal((await cli(other, ["get", "title", "--tab", otherTab], { allowFailure: true })).action, `ma-browser tab close --id ${otherTab}`);
    for (const tab of [userTab, otherTab]) await cli(owner, ["tab", "close", "--id", tab]);
  });
});
