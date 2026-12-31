#!/usr/bin/env node
// ma-guard: test-only — test or measurement tooling: it ends only the throwaway browsers, daemons and helpers it started itself (restart-guard.mjs)
// Batch 2, command lifecycle (acceptance items 1, 2, 3, 5, 6), through the real
// CLI and MCP server against an isolated Chromium + daemon + BB_BROWSER_HOME:
//   1  a command that timed out is never executed afterwards
//   2  MCP does not resend a side-effecting command after a dropped connection
//   3  a background-tab screenshot returns quickly and does not hold the tab
//   5  wait @ref / wait <selector> really waits, and times out with an error
//   6  open returns once the page has finished loading
// Usage: CHROMIUM=/path/to/chrome node scripts/e2e-lifecycle.mjs [path/to/dist]   (E2E_ONLY=<regex>)
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { freePort } from "./lib/e2e-sessions-harness.mjs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { seedNewProfileLocalState } from "../packages/shared/src/chrome-local-state.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = resolve(process.argv[2] ?? join(repo, "dist"));
const { Client } = await import(join(repo, "node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js"));
const { StdioClientTransport } = await import(join(repo, "node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js"));

const home = mkdtempSync(join(tmpdir(), "ma-e2e-life-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CDP_PORT = await freePort();
const HTTP_PORT = await freePort();

// Test pages: click counter, late element, slow-loading page.
const site = createServer((req, res) => {
  res.setHeader("content-type", "text/html");
  if (req.url.startsWith("/slow.png")) {
    setTimeout(() => { res.setHeader("content-type", "image/png"); res.end(); }, 3000);
  } else if (req.url.startsWith("/slow")) {
    res.end(`<title>slow</title><p>loading</p><img src="/slow.png?${Math.random()}">`); // never cached
  } else if (req.url === "/late") {
    res.end(`<title>late</title>
<button id="flash">Flash</button><button id="gone">Gone</button>
<script>addEventListener("load", () => setTimeout(() => { const p = document.createElement("p"); p.id = "late"; p.textContent = "late"; document.body.append(p); }, 2000));</script>`);
  } else {
    res.end(`<title>click</title><input id="name" aria-label="Name"><button id="go" onclick="window.clicks = (window.clicks || 0) + 1">Go</button>`);
  }
});
await new Promise((r) => site.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${site.address().port}`;

let chrome;
let daemon;
const token = () => JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")).token;
const status = async () => (await fetch(`http://127.0.0.1:${HTTP_PORT}/status`, { headers: { authorization: `Bearer ${token()}` } })).json();

function cli(session, args, { env = {}, allowFailure = false } = {}) {
  return new Promise((resolveP, reject) => {
    const t = performance.now();
    execFile(process.execPath, [join(dist, "cli.js"), ...args, "--json"], {
      env: { ...process.env, BB_BROWSER_HOME: home, BB_SESSION_ID: session, ...env },
      timeout: 90000,
    }, (error, stdout) => {
      let json;
      try { json = JSON.parse(stdout); } catch { return reject(new Error(`${args.join(" ")}: ${stdout || error?.message}`)); }
      json.ms = Math.round(performance.now() - t);
      if (json.success === false && !allowFailure) return reject(new Error(`${args.join(" ")}: ${json.error}`));
      resolveP(json);
    });
  });
}
const refNamed = (snap, name) => Object.entries(snap.data.snapshotData.refs).find(([, r]) => r.name === name)?.[0];
const evalIn = async (tab, script) => (await cli("probe", ["eval", script, "--tab", tab])).data.result;

const results = [];
async function check(name, fn) {
  if (process.env.E2E_ONLY && !new RegExp(process.env.E2E_ONLY).test(name)) return results.push(`SKIP ${name}`);
  const t = performance.now();
  const notes = await fn();
  results.push(`PASS ${name} (${Math.round(performance.now() - t)}ms)${notes ? `\n     ${notes}` : ""}`);
}

// MCP goes through a proxy that can drop the connection after the daemon got a request.
const proxied = [];
let dropOnce = new Set();
const proxy = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", async () => {
    const body = Buffer.concat(chunks);
    let action;
    try { action = JSON.parse(body.toString()).action; } catch { /* GET */ }
    if (action) proxied.push(action);
    const headers = {};
    for (const h of ["authorization", "content-type", "x-bb-session", "x-bb-session-label", "x-bb-session-scope"]) {
      if (req.headers[h]) headers[h] = req.headers[h];
    }
    const upstream = await fetch(`http://127.0.0.1:${HTTP_PORT}${req.url}`, { method: req.method, headers, body: req.method === "POST" ? body : undefined });
    const text = await upstream.text();
    if (action && dropOnce.has(action)) {
      dropOnce.delete(action);
      req.socket.destroy(); // the daemon ran it; the caller never hears back
      return;
    }
    res.writeHead(upstream.status, { "content-type": "application/json" }).end(text);
  });
});
await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
const mcpHome = join(home, "mcp-home");
let mcp;
const tool = async (name, args) => {
  const r = await mcp.callTool({ name, arguments: args }, undefined, { timeout: 90000 });
  return { isError: r.isError === true, text: r.content[0].text, type: r.content[0].type };
};

try {
  seedNewProfileLocalState(join(home, "profile"));
  chrome = spawn(process.env.CHROMIUM ?? "/usr/lib/chromium/chromium", ["--headless=new", `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${join(home, "profile")}`, "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-component-update", "about:blank"], { stdio: ["ignore", "ignore", openSync(join(home, "chromium.log"), "a")] });
  for (let i = 0; i < 100; i++) { try { await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`); break; } catch { await sleep(100); } }
  daemon = spawn(process.execPath, [join(dist, "daemon.js"), "--port", String(HTTP_PORT), "--cdp-port", String(CDP_PORT), "--strict-cdp"], { env: { ...process.env, BB_BROWSER_HOME: home }, stdio: "ignore" });
  for (let i = 0; i < 100; i++) { try { if ((await status()).cdpConnected) break; } catch { /* not up */ } await sleep(200); }
  assert.equal((await status()).cdpPort, CDP_PORT, "daemon drives the isolated Chromium");

  mkdirSync(mcpHome, { recursive: true });
  writeFileSync(join(mcpHome, "daemon.json"), JSON.stringify({ pid: process.pid, host: "127.0.0.1", port: proxy.address().port, token: token() }), { mode: 0o600 });
  mcp = new Client({ name: "e2e-lifecycle", version: "1" });
  await mcp.connect(new StdioClientTransport({
    command: process.execPath,
    args: [join(dist, "mcp.js")],
    env: { ...process.env, BB_BROWSER_HOME: mcpHome, MA_BROWSER_CONNECT_ONLY: "1", BB_SESSION_ID: "mcp-agent" },
    stderr: "ignore",
  }));

  await check("item 1: a click that timed out behind a 10 s command is never executed", async () => {
    const tab = (await cli("agent", ["open", `${origin}/click`])).data.tab;
    const snap = await cli("agent", ["snapshot", "-i", "--tab", tab]);
    const blocker = cli("blocker", ["wait", "10000", "--tab", tab]);
    await sleep(300);
    const click = await cli("agent", ["click", refNamed(snap, "Go"), "--tab", tab], { env: { BB_COMMAND_TIMEOUT_CLICK_MS: "3000" }, allowFailure: true });
    assert.equal(click.success, false);
    assert.match(click.error, /timed out after 3s/);
    assert.match(click.error, /will not run afterwards/);
    assert.ok(click.ms < 6000, `click answered at its budget (${click.ms}ms)`);
    await sleep(15000);
    assert.equal((await blocker).success, true, "the 10 s command itself finished");
    const st = await status();
    assert.equal(st.scheduler.queueDepth, 0);
    assert.ok(!st.health.inflight.some((c) => c.action === "click"), "no click left in the daemon");
    const t = performance.now();
    const clicks = await evalIn(tab, "window.clicks ?? 0");
    const nextMs = Math.round(performance.now() - t);
    assert.equal(clicks, 0, "the button was never clicked");
    assert.ok(nextMs < 1000, `next command on the tab ran in ${nextMs}ms`);
    return `click: ${click.ms}ms → ${click.error.slice(0, 70)}…; after 15 s clicks=${clicks}, queueDepth=0, next command ${nextMs}ms`;
  });

  await check("item 2: MCP returns outcome_unknown instead of resending a click; snapshot still retries", async () => {
    const tab = (await cli("agent", ["open", `${origin}/click`])).data.tab;
    // Refs belong to the session that took the snapshot (item 9): snapshot as the MCP's session.
    const snap = await cli("mcp-agent", ["snapshot", "-i", "--tab", tab]);
    proxied.length = 0;
    dropOnce = new Set(["click", "snapshot"]);
    const click = await tool("browser_click", { ref: refNamed(snap, "Go"), tab });
    assert.equal(click.isError, true);
    const err = JSON.parse(click.text);
    assert.match(err.error, /^outcome_unknown/);
    assert.equal(err.code, "outcome_unknown");
    assert.ok(err.hint && err.action, "error carries hint and action");
    assert.equal(proxied.filter((a) => a === "click").length, 1, "click sent once");
    assert.equal(await evalIn(tab, "window.clicks ?? 0"), 1, "clicked exactly once");
    const snapshot = await tool("browser_snapshot", { tab });
    assert.equal(snapshot.isError, false);
    assert.equal(proxied.filter((a) => a === "snapshot").length, 2, "snapshot retried once");
    const evalTry = await tool("browser_eval", { script: "1+1", tab });
    assert.equal(evalTry.isError, true, "batch 1 guard: MCP cannot eval by default");
    return `click sent ${proxied.filter((a) => a === "click").length}x, page clicks=1, error=${err.error.slice(0, 60)}…; snapshot sent 2x and succeeded`;
  });

  await check("item 3: background-tab screenshots return fast and leave the tab usable", async () => {
    const tab = (await cli("agent", ["open", `${origin}/click`])).data.tab;
    await cli("agent", ["open", `${origin}/click?front`]); // newer tab in front
    const shot = await cli("agent", ["screenshot", "--tab", tab], { allowFailure: true });
    assert.ok(shot.ms < 10000, `CLI screenshot ${shot.ms}ms`);
    assert.ok(shot.success || (shot.hint && shot.action), "image, or an error with hint and action");
    const mtab = (await cli("agent", ["open", `${origin}/click`])).data.tab;
    await cli("agent", ["open", `${origin}/click?front2`]);
    let t = performance.now();
    const mshot = await tool("browser_screenshot", { tab: mtab });
    const mms = Math.round(performance.now() - t);
    assert.ok(mms < 10000, `MCP screenshot ${mms}ms`);
    assert.ok(mshot.type === "image" || /hint/.test(mshot.text));
    const snap = await cli("agent", ["snapshot", "-i", "--tab", mtab]);
    const c = await cli("agent", ["click", refNamed(snap, "Go"), "--tab", mtab]);
    const f = await cli("agent", ["fill", refNamed(snap, "Name"), "x", "--tab", mtab]);
    t = performance.now();
    const close = await tool("browser_tab_close", { tab: mtab });
    const cms = Math.round(performance.now() - t);
    assert.equal(close.isError, false);
    for (const [n, ms] of [["click", c.ms], ["fill", f.ms], ["tab_close", cms]]) assert.ok(ms < 3000, `${n} took ${ms}ms`);
    return `CLI shot ${shot.ms}ms (${shot.success ? "image" : "error"}), MCP shot ${mms}ms (${mshot.type}), then click ${c.ms}ms, fill ${f.ms}ms, tab_close ${cms}ms`;
  });

  await check("item 5: wait really waits for an element, and times out with an error", async () => {
    const tab = (await cli("agent", ["open", `${origin}/late`])).data.tab;
    const late = await cli("agent", ["wait", "#late", "--tab", tab]);
    assert.ok(late.data.waitedMs >= 1500 && late.data.waitedMs < 4000, `#late waited ${late.data.waitedMs}ms`);
    const snap = await cli("agent", ["snapshot", "-i", "--tab", tab]);
    const flash = refNamed(snap, "Flash");
    const gone = refNamed(snap, "Gone");
    // Refs belong to the session that took the snapshot (item 9): the MCP session takes its own.
    const mcpGone = refNamed(await cli("mcp-agent", ["snapshot", "-i", "--tab", tab]), "Gone");
    await evalIn(tab, "flash.style.display = 'none'; setTimeout(() => { flash.style.display = ''; }, 2000); gone.remove(); 1");
    const shown = await cli("agent", ["wait", `@${flash}`, "--tab", tab]);
    assert.ok(shown.data.waitedMs >= 1500, `@${flash} returned after ${shown.data.waitedMs}ms, once it was shown`);
    const never = await cli("agent", ["wait", `@${gone}`, "3000", "--tab", tab], { allowFailure: true });
    assert.equal(never.success, false);
    assert.match(never.error, /^wait_timeout/);
    assert.equal(never.code, "wait_timeout");
    assert.ok(never.hint && never.action);
    assert.ok(never.ms >= 2900 && never.ms < 6000, `timed out after ${never.ms}ms`);
    const mcpNever = await tool("browser_wait", { ref: mcpGone, ms: 2000, tab });
    assert.equal(mcpNever.isError, true);
    assert.match(mcpNever.text, /wait_timeout/);
    return `selector waited ${late.data.waitedMs}ms; @ref waited ${shown.data.waitedMs}ms; missing @ref failed after ${never.ms}ms: ${never.error}`;
  });

  await check("item 6: open returns only after the page has loaded", async () => {
    const url = `${origin}/slow`;
    const opened = await cli("agent", ["open", url]);
    assert.ok(opened.ms >= 2500, `open returned after ${opened.ms}ms`);
    assert.equal(opened.data.readyState, "complete");
    assert.equal(opened.data.url, url);
    assert.equal(await evalIn(opened.data.tab, "document.readyState"), "complete");
    const t = performance.now();
    const nav = JSON.parse((await tool("browser_open", { url: `${url}?again`, tab: opened.data.tab })).text);
    const navMs = Math.round(performance.now() - t);
    assert.equal(nav.readyState, "complete");
    assert.equal(nav.url, `${url}?again`);
    assert.ok(navMs >= 2500, `navigation in the same tab returned after ${navMs}ms`);
    const blank = await cli("agent", ["open", "about:blank"]);
    assert.equal(blank.data.url, "about:blank", "about:blank is not rewritten to https://about:blank");
    assert.ok(blank.ms < 5000, `open about:blank took ${blank.ms}ms`);
    return `new tab: ${opened.ms}ms, readyState=${opened.data.readyState}, url=${opened.data.url}; same tab via MCP: ${navMs}ms, readyState=${nav.readyState}; open about:blank ${blank.ms}ms`;
  });

  console.log(results.join("\n"));
} catch (error) {
  console.log(results.join("\n"));
  console.error(`FAIL ${error.message}`);
  try { console.error(readFileSync(join(home, "logs", "daemon.log"), "utf8").split("\n").slice(-10).join("\n").replaceAll(token(), "<token>")); } catch { /* no log */ }
  process.exitCode = 1;
} finally {
  await mcp?.close().catch(() => {});
  for (const child of [daemon, chrome]) if (child && child.exitCode === null) { const done = new Promise((r) => child.once("exit", r)); child.kill(); await done; }
  site.close();
  proxy.close();
  await sleep(300);
  rmSync(home, { recursive: true, force: true });
}
