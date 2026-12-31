#!/usr/bin/env node
// ma-guard: test-only — test or measurement tooling: it ends only the throwaway browsers, daemons and helpers it started itself (restart-guard.mjs)
// Batch 5 end-to-end verification across real Chrome, daemon, CLI, and MCP:
//   - Item 1 (#60): child tabs opened from mobile-emulated parents inherit viewport before first script
//   - Item 2 (#61): --allow-opener / allowOpener preserves window.opener & postMessage while default stays background
//   - Item 3 (#63): fetch --body-file / --body-file - (stdin) / --headers-file + MCP fetch preserve metacharacters
//   - Item 4 (#66): bin/ma-browser works through 1-level & multi-level symlinks in directories with spaces
//   - Item 6 (#64 phase 1): snapshot & snapshot -i annotate cross-origin iframes while keeping same-origin refs clickable
//   - Item 9 (WIN 9dc0): one hung renderer on reconnect is isolated & detached while normal + 1s slow tabs stay usable
// Usage: CHROMIUM=<chrome> node scripts/e2e-b5-fixes.mjs [dist]
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import WebSocket, { WebSocketServer } from "ws";
import { connectSpy, sleep } from "./lib/e2e-batch4.mjs";
import { startHarness } from "./lib/e2e-sessions-harness.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SPECIAL_JSON = '{"q":"a&b|c>d e<f"}';

const htmlPage = (title, body) => `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<script>window.first = { innerWidth, innerHeight, dpr: devicePixelRatio, touch: navigator.maxTouchPoints, ua: navigator.userAgent };</script>
<style>body{margin:0;font:16px sans-serif}</style></head><body>${body}</body></html>`;

function execCli(dist, args, { env, cwd, stdin } = {}) {
  return new Promise((resolveP, reject) => {
    const child = spawn(process.execPath, [join(dist, "cli.js"), ...args], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => resolveP({ code: code ?? 1, stdout, stderr }));
    if (stdin !== undefined) child.stdin.write(stdin);
    child.stdin.end();
  });
}

async function execCliJson(dist, args, opts = {}) {
  const r = await execCli(dist, [...args, "--json"], opts);
  let json;
  try {
    json = JSON.parse(r.stdout);
  } catch {
    throw new Error(`CLI ${args.join(" ")} produced non-JSON (exit ${r.code}): stdout=${r.stdout} stderr=${r.stderr}`);
  }
  return { code: r.code, json, data: json.success === false ? json : (json.data ?? json) };
}

async function connectMcp(dist, env, cwd) {
  const client = new Client({ name: "e2e-b5", version: "0" });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [join(dist, "mcp.js")],
    cwd,
    stderr: "ignore",
    env,
  }));
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name: `browser_${name}`, arguments: args });
    const first = r.content[0];
    if (r.isError) return { success: false, ...JSON.parse(first.text) };
    const body = first.text
      .replace(/^<untrusted-page-content[^>]*>\n[^\n]*\n/, "")
      .replace(/\n<\/untrusted-page-content>$/, "");
    let parsed;
    try { parsed = JSON.parse(body); } catch { parsed = { text: body }; }
    return { success: true, ...(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { result: parsed }) };
  };
  return { client, call, close: () => client.close() };
}

function findRefByName(snapshotText, refs, label) {
  for (const [id, info] of Object.entries(refs ?? {})) {
    if (info?.name === label) return `@${id}`;
  }
  const esc = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const mCompact = snapshotText?.match(new RegExp(`(@\\w+)\\s+[^\\n]*"${esc}"`));
  if (mCompact) return mCompact[1];
  const mFull = snapshotText?.match(new RegExp(`"${esc}"[^\\n]*\\[ref=(@?\\w+)\\]`));
  if (mFull) return mFull[1].startsWith("@") ? mFull[1] : `@${mFull[1]}`;
  throw new Error(`No ref found for "${label}" in:\n${snapshotText}`);
}

/** Transparent CDP proxy to inject a hung renderer on target A and a 1s slow renderer on target C. */
async function startFaultyCdpProxy(realPort, { hungTargetId, slowTargetId, slowMs }) {
  const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${realPort}/json/version`)).json();
  const realUrl = new URL(webSocketDebuggerUrl);
  let hungDetaches = 0;
  let hungAttaches = 0;
  const server = createServer((req, res) => {
    if (req.url === "/json/version") {
      const port = server.address().port;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        Browser: "Chrome/Proxy",
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}${realUrl.pathname}`,
      }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  const wss = new WebSocketServer({ server });
  wss.on("connection", (clientWs) => {
    const upstream = new WebSocket(webSocketDebuggerUrl);
    const pendingToUpstream = [];
    const pendingAttachTarget = new Map();
    const sessionToTarget = new Map();
    const hungSessions = new Set();

    upstream.on("open", () => {
      for (const raw of pendingToUpstream.splice(0)) upstream.send(raw);
    });
    upstream.on("message", (raw) => {
      const text = raw.toString();
      try {
        const msg = JSON.parse(text);
        if (typeof msg.id === "number" && pendingAttachTarget.has(msg.id)) {
          const targetId = pendingAttachTarget.get(msg.id);
          pendingAttachTarget.delete(msg.id);
          const sessionId = msg.result?.sessionId;
          if (sessionId && targetId) {
            sessionToTarget.set(sessionId, targetId);
            if (targetId === hungTargetId) {
              hungSessions.add(sessionId);
              hungAttaches++;
            }
          }
        }
      } catch {}
      if (clientWs.readyState === WebSocket.OPEN) clientWs.send(text);
    });
    upstream.on("close", () => { if (clientWs.readyState === WebSocket.OPEN) clientWs.close(); });
    clientWs.on("close", () => { if (upstream.readyState === WebSocket.OPEN) upstream.close(); });

    const forward = (text) => {
      if (upstream.readyState === WebSocket.OPEN) upstream.send(text);
      else pendingToUpstream.push(text);
    };

    clientWs.on("message", (raw) => {
      const text = raw.toString();
      let msg;
      try { msg = JSON.parse(text); } catch { return forward(text); }
      if (msg.method === "Target.attachToTarget" && msg.params?.targetId) {
        pendingAttachTarget.set(msg.id, msg.params.targetId);
        return forward(text);
      }
      if (msg.method === "Target.detachFromTarget" && msg.params?.sessionId) {
        if (hungSessions.has(msg.params.sessionId)) {
          hungDetaches++;
          hungSessions.delete(msg.params.sessionId);
        }
        sessionToTarget.delete(msg.params.sessionId);
        return forward(text);
      }
      const targetId = msg.sessionId ? sessionToTarget.get(msg.sessionId) : undefined;
      if (targetId === hungTargetId && /^(Page|Runtime|Network|DOM|Inspector)\.enable$/.test(msg.method ?? "")) {
        // Swallow domain enable replies so this renderer appears wedged (WIN 9dc0).
        return;
      }
      if (targetId === slowTargetId && msg.method === "Page.enable") {
        setTimeout(() => forward(text), slowMs);
        return;
      }
      forward(text);
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: server.address().port,
    stats: () => ({ hungAttaches, hungDetaches }),
    async close() {
      for (const ws of wss.clients) ws.terminate();
      await new Promise((r) => wss.close(() => r()));
      server.closeAllConnections();
      await new Promise((r) => server.close(() => r()));
    },
  };
}

// Local fixture server supporting both 127.0.0.1 and localhost (cross-origin)
const echoRequests = [];
const site = createServer((req, res) => {
  const path = (req.url ?? "/").split("?")[0];
  if (path === "/echo") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const entry = {
        method: req.method,
        rawBody,
        contentType: req.headers["content-type"] ?? "",
        xSpecial: req.headers["x-special"] ?? "",
      };
      echoRequests.push(entry);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(entry));
    });
    return;
  }
  res.setHeader("content-type", "text/html; charset=utf-8");
  const port = site.address().port;
  if (path === "/front") return void res.end(htmlPage("front", `<p>foreground tab</p>`));
  if (path === "/input") return void res.end(htmlPage("input", `<input id="payload" aria-label="Payload">`));
  if (path === "/mobile-parent") {
    return void res.end(htmlPage("mobile-parent", `
      <p><a id="blank" target="_blank" href="/opened?by=blank">Blank link</a></p>
      <p><button id="open" onclick="window.open('/opened?by=open')">Open button</button></p>
      <p><button id="named1" onclick="window.open('/opened?by=named1', 'reuseWin')">Named 1</button></p>
      <p><button id="named2" onclick="window.open('/opened?by=named2', 'reuseWin')">Named 2</button></p>`));
  }
  if (path === "/oauth-parent") {
    return void res.end(htmlPage("oauth-parent", `
      <script>
        window.oauthMessages = [];
        window.addEventListener('message', (e) => window.oauthMessages.push(e.data));
      </script>
      <p><button id="oauth-btn" onclick="window.oauthWin = window.open('/opened-oauth', 'oauth')">Start OAuth</button></p>`));
  }
  if (path === "/opened-oauth") {
    return void res.end(htmlPage("opened-oauth", `
      <script>
        window.hasOpener = !!window.opener;
        if (window.opener) {
          try { window.opener.postMessage('oauth-ok', '*'); window.posted = true; } catch (e) { window.postError = String(e); }
        }
      </script>
      <p>oauth callback</p>`));
  }
  if (path === "/opened") return void res.end(htmlPage("opened", `<p>opened child</p>`));
  if (path === "/iframes") {
    return void res.end(htmlPage("iframes", `
      <h1>Iframe Host</h1>
      <button id="host-btn">Host Button</button>
      <iframe id="same-frame" src="http://127.0.0.1:${port}/frame-same" style="width:320px;height:120px;border:1px solid #333"></iframe>
      <iframe id="xorigin-frame" src="http://localhost:${port}/frame-xorigin" style="width:320px;height:120px;border:1px solid #900"></iframe>`));
  }
  if (path === "/frame-same") {
    return void res.end(htmlPage("frame-same", `
      <button id="same-btn" onclick="window.clicked = (window.clicked || 0) + 1; this.textContent = 'Clicked ' + window.clicked">Same Origin Button</button>`));
  }
  if (path === "/frame-xorigin") {
    return void res.end(htmlPage("frame-xorigin", `<button id="xorigin-btn">Cross Origin Secret Button</button>`));
  }
  res.end(htmlPage(path, `<p>page ${path}</p>`));
});

await new Promise((r) => site.listen(0, "127.0.0.1", r));
const sitePort = site.address().port;
const origin = `http://127.0.0.1:${sitePort}`;
const otherOrigin = `http://localhost:${sitePort}`;

const h = await startHarness({ browserArgs: ["--window-size=900,700"] });
const mcpClients = [];
try {
  await h.run(async () => {
    const spy = await connectSpy(h.cdpPort);
    const cliEnv = (session) => ({ ...h.baseEnv, ...h.clientEnv(), BB_SESSION_ID: session });
    const mcpEnv = (session) => ({
      ...h.baseEnv,
      BB_BROWSER_HOME: h.home,
      MA_BROWSER_CONNECT_ONLY: "1",
      BB_SESSION_SCOPE: "full",
      BB_SESSION_ID: session,
    });
    const targetOf = async (tab) => (await h.status()).tabs.find((t) => t.shortId === tab || t.tab === tab || t.targetId === tab)?.targetId;

    try {
      // Establish a foreground user tab.
      await execCliJson(h.dist, ["open", `${origin}/front`, "--front"], { env: cliEnv("user") });
      assert.equal(await spy.active(), "/front");

      const mcp = await connectMcp(h.dist, mcpEnv("b5-mcp"), h.home);
      mcpClients.push(mcp);

      // -----------------------------------------------------------------------
      // Item 1 (#60): Phone viewport inheritance (CLI & MCP)
      // -----------------------------------------------------------------------
      for (const surface of ["CLI", "MCP"]) {
        await h.check(`item 1 (#60, ${surface}): child tabs inherit phone viewport before first script`, async () => {
          const env = cliEnv(`b5-item1-${surface}`);
          const openParent = async (mobile) => {
            if (surface === "CLI") {
              const args = ["open", `${origin}/mobile-parent`, ...(mobile ? ["--viewport", "390x844", "--dpr", "3", "--mobile", "--touch"] : [])];
              return (await execCliJson(h.dist, args, { env })).data;
            }
            return await mcp.call("open", {
              url: `${origin}/mobile-parent`,
              ...(mobile ? { viewport: "390x844", dpr: 3, mobile: true, touch: true } : {}),
            });
          };
          const clickLabel = async (tab, label) => {
            if (surface === "CLI") {
              const snap = (await execCliJson(h.dist, ["snapshot", "-i", "--tab", tab], { env })).data;
              const ref = findRefByName(snap.snapshotData?.snapshot, snap.snapshotData?.refs, label);
              return (await execCliJson(h.dist, ["click", ref, "--tab", tab], { env })).data;
            }
            const snap = await mcp.call("snapshot", { tab, interactive: true });
            const ref = findRefByName(snap.text, null, label);
            return await mcp.call("click", { tab, ref });
          };
          const viewportStatus = async (tab) => {
            if (surface === "CLI") {
              return (await execCliJson(h.dist, ["viewport", "status", "--tab", tab], { env })).data.viewport;
            }
            return (await mcp.call("viewport", { tab, command: "status" })).viewport;
          };
          const closeTab = async (tab) => {
            if (surface === "CLI") await execCliJson(h.dist, ["tab", "close", "--id", tab], { env });
            else await mcp.call("tab_close", { tab });
          };

          const { tab: parentTab } = await openParent(true);
          for (const [label, by] of [["Blank link", "blank"], ["Open button", "open"]]) {
            const clicked = await clickLabel(parentTab, label);
            assert.equal(clicked.openedTabs?.length, 1, `${surface} ${by}: ${JSON.stringify(clicked)}`);
            const childTab = clicked.openedTabs[0].tab;
            const childTarget = await targetOf(childTab);
            for (let i = 0; i < 40 && !(await spy.evalIn(childTarget, "document.title === 'opened'").catch(() => false)); i++) await sleep(50);
            const first = await spy.evalIn(childTarget, "window.first");
            assert.equal(first.innerWidth, 390, `${surface} ${by}: first innerWidth=${JSON.stringify(first)}`);
            assert.equal(first.dpr, 3, `${surface} ${by}: first dpr=${JSON.stringify(first)}`);
            assert.ok(first.touch > 0, `${surface} ${by}: first touch=${JSON.stringify(first)}`);
            const vp = await viewportStatus(childTab);
            assert.equal(vp.emulated, true, `${surface} ${by}: viewport status=${JSON.stringify(vp)}`);
            assert.equal(vp.width, 390);
            assert.equal(vp.dpr, 3);
            assert.equal(vp.mobile, true);
            assert.equal(vp.touch, true);
            await closeTab(childTab);
          }

          // Named window reuse keeps mobile emulation and reuses the same tab.
          const n1 = await clickLabel(parentTab, "Named 1");
          assert.equal(n1.openedTabs?.length, 1);
          const reusedTab = n1.openedTabs[0].tab;
          const n2 = await clickLabel(parentTab, "Named 2");
          assert.equal(n2.openedTabs?.[0]?.tab, reusedTab, `${surface}: named window reused same tab`);
          const reusedTarget = await targetOf(reusedTab);
          for (let i = 0; i < 40 && !(await spy.evalIn(reusedTarget, "location.search.includes('named2')").catch(() => false)); i++) await sleep(50);
          const reusedFirst = await spy.evalIn(reusedTarget, "window.first");
          assert.equal(reusedFirst.innerWidth, 390);
          assert.equal((await viewportStatus(reusedTab)).emulated, true);
          await closeTab(reusedTab);
          await closeTab(parentTab);

          // Non-emulated parent leaves opened child un-emulated.
          const { tab: plainParent } = await openParent(false);
          const plainClick = await clickLabel(plainParent, "Blank link");
          const plainChild = plainClick.openedTabs[0].tab;
          assert.equal((await viewportStatus(plainChild)).emulated, false);
          await closeTab(plainChild);
          await closeTab(plainParent);
          assert.equal(await spy.active(), "/front");
        });
      }

      // -----------------------------------------------------------------------
      // Item 2 (#61): --allow-opener / allowOpener (CLI & MCP)
      // -----------------------------------------------------------------------
      for (const surface of ["CLI", "MCP"]) {
        await h.check(`item 2 (#61, ${surface}): default drops opener in background; allowOpener preserves window.opener + postMessage`, async () => {
          const env = cliEnv(`b5-item2-${surface}`);
          const { tab: parentTab } = surface === "CLI"
            ? (await execCliJson(h.dist, ["open", `${origin}/oauth-parent`], { env })).data
            : await mcp.call("open", { url: `${origin}/oauth-parent` });
          const parentTarget = await targetOf(parentTab);

          // 1) Default click stays in background, no opener, no postMessage.
          const defaultClick = surface === "CLI"
            ? await (async () => {
                const snap = (await execCliJson(h.dist, ["snapshot", "-i", "--tab", parentTab], { env })).data;
                const ref = findRefByName(snap.snapshotData?.snapshot, snap.snapshotData?.refs, "Start OAuth");
                return (await execCliJson(h.dist, ["click", ref, "--tab", parentTab], { env })).data;
              })()
            : await (async () => {
                const snap = await mcp.call("snapshot", { tab: parentTab, interactive: true });
                const ref = findRefByName(snap.text, null, "Start OAuth");
                return await mcp.call("click", { tab: parentTab, ref });
              })();
          assert.equal(defaultClick.openedTabs?.length, 1, `${surface}: default click intercepts in background`);
          assert.equal(await spy.active(), "/front");
          const bgTab = defaultClick.openedTabs[0].tab;
          const bgTarget = await targetOf(bgTab);
          for (let i = 0; i < 40 && !(await spy.evalIn(bgTarget, "document.title === 'opened-oauth'").catch(() => false)); i++) await sleep(50);
          assert.equal(await spy.evalIn(bgTarget, "window.hasOpener"), false, `${surface}: default has no window.opener`);
          assert.deepEqual(await spy.evalIn(parentTarget, "window.oauthMessages"), []);
          if (surface === "CLI") await execCliJson(h.dist, ["tab", "close", "--id", bgTab], { env });
          else await mcp.call("tab_close", { tab: bgTab });

          // 2) Click with --allow-opener / allowOpener: true on the SAME tab disarms lingering guard and preserves opener + postMessage.
          if (surface === "CLI") {
            const snap = (await execCliJson(h.dist, ["snapshot", "-i", "--tab", parentTab], { env })).data;
            const ref = findRefByName(snap.snapshotData?.snapshot, snap.snapshotData?.refs, "Start OAuth");
            await execCliJson(h.dist, ["click", ref, "--tab", parentTab, "--allow-opener"], { env });
          } else {
            const snap = await mcp.call("snapshot", { tab: parentTab, interactive: true });
            const ref = findRefByName(snap.text, null, "Start OAuth");
            await mcp.call("click", { tab: parentTab, ref, allowOpener: true });
          }
          let oauthPage;
          for (let i = 0; i < 50 && !(oauthPage = (await spy.pages()).find((t) => t.url.endsWith("/opened-oauth") && t.title === "opened-oauth")); i++) await sleep(100);
          assert.ok(oauthPage, `${surface}: allow-opener click opened oauth page`);
          assert.equal(await spy.evalIn(oauthPage.targetId, "window.hasOpener"), true, `${surface}: window.opener is preserved`);
          assert.deepEqual(await spy.evalIn(parentTarget, "window.oauthMessages"), ["oauth-ok"], `${surface}: postMessage delivered to parent`);
          await spy.send("Target.closeTarget", { targetId: oauthPage.targetId });
          for (let i = 0; i < 30 && (await spy.pages()).some((t) => t.targetId === oauthPage.targetId); i++) await sleep(50);

          // 3) press Enter with --allow-opener / allowOpener: true also preserves opener + postMessage.
          await spy.evalIn(parentTarget, "window.oauthMessages = []; document.querySelector('#oauth-btn').focus();");
          if (surface === "CLI") {
            await execCliJson(h.dist, ["press", "Enter", "--tab", parentTab, "--allow-opener"], { env });
          } else {
            await mcp.call("press", { tab: parentTab, key: "Enter", allowOpener: true });
          }
          let oauthPress;
          for (let i = 0; i < 50 && !(oauthPress = (await spy.pages()).find((t) => t.url.endsWith("/opened-oauth") && t.title === "opened-oauth")); i++) await sleep(100);
          assert.ok(oauthPress, `${surface}: allow-opener press opened oauth page`);
          assert.equal(await spy.evalIn(oauthPress.targetId, "window.hasOpener"), true);
          assert.deepEqual(await spy.evalIn(parentTarget, "window.oauthMessages"), ["oauth-ok"]);
          await spy.send("Target.closeTarget", { targetId: oauthPress.targetId });
          for (let i = 0; i < 30 && (await spy.pages()).some((t) => t.targetId === oauthPress.targetId); i++) await sleep(50);

          // Restore /front as active tab for subsequent checks.
          const frontPage = (await spy.pages()).find((t) => t.url.endsWith("/front"));
          await spy.send("Target.activateTarget", { targetId: frontPage.targetId });
          if (surface === "CLI") await execCliJson(h.dist, ["tab", "close", "--id", parentTab], { env });
          else await mcp.call("tab_close", { tab: parentTab });
        });
      }

      // -----------------------------------------------------------------------
      // Item 3 (#63): fetch --body-file / stdin / --headers-file + MCP metachar JSON
      // -----------------------------------------------------------------------
      await h.check("item 3 (#63): CLI --body-file/--headers-file/stdin and MCP JSON transmit metacharacters verbatim", async () => {
        const env = cliEnv("b5-item3");
        const work = mkdtempSync(join(h.home, "fetch-work-"));
        const bodyPath = join(work, "body.json");
        const headersPath = join(work, "headers.json");
        writeFileSync(bodyPath, `\uFEFF${SPECIAL_JSON}`, "utf8");
        writeFileSync(headersPath, `\uFEFF{"Content-Type":"application/json","X-Special":"a&b|c>d e<f"}`, "utf8");
        const beforeFiles = readdirSync(work).sort();

        const { tab: cliTab } = (await execCliJson(h.dist, ["open", `${origin}/front`], { env })).data;
        echoRequests.length = 0;
        const rFile = await execCliJson(
          h.dist,
          ["fetch", "/echo", "--method", "POST", "--body-file", bodyPath, "--headers-file", headersPath, "--tab", cliTab],
          { env, cwd: work },
        );
        assert.equal(rFile.code, 0);
        assert.equal(echoRequests.at(-1)?.rawBody, SPECIAL_JSON);
        assert.equal(echoRequests.at(-1)?.xSpecial, "a&b|c>d e<f");

        const rStdin = await execCliJson(
          h.dist,
          ["fetch", "/echo", "--method", "POST", "--body-file", "-", "--headers-file", headersPath, "--tab", cliTab],
          { env, cwd: work, stdin: SPECIAL_JSON },
        );
        assert.equal(rStdin.code, 0);
        assert.equal(echoRequests.at(-1)?.rawBody, SPECIAL_JSON);
        assert.deepEqual(readdirSync(work).sort(), beforeFiles, "no stray redirected files in cwd");
        await execCliJson(h.dist, ["tab", "close", "--id", cliTab], { env });

        // MCP path: metacharacter JSON passes cleanly over JSON-RPC without shell mangling.
        const { tab: mcpTab } = await mcp.call("open", { url: `${origin}/input` });
        const mcpSnap = await mcp.call("snapshot", { tab: mcpTab, interactive: true });
        const inputRef = findRefByName(mcpSnap.text, null, "Payload");
        const rMcp = await mcp.call("fill", { tab: mcpTab, ref: inputRef, text: SPECIAL_JSON });
        assert.equal(rMcp.success, true);
        const mcpTarget = await targetOf(mcpTab);
        assert.equal(await spy.evalIn(mcpTarget, "document.querySelector('#payload').value"), SPECIAL_JSON);
        await mcp.call("tab_close", { tab: mcpTab });
      });

      // -----------------------------------------------------------------------
      // Item 4 (#66): bin/ma-browser through 1-level & multi-level symlinks (with spaces)
      // -----------------------------------------------------------------------
      await h.check("item 4 (#66): bin/ma-browser works through 1-level and multi-level symlinks with spaces", async () => {
        const dir = mkdtempSync(join(tmpdir(), "ma b5 sym "));
        try {
          const dir1 = join(dir, "level one");
          const dir2 = join(dir, "level two");
          mkdirSync(dir1);
          mkdirSync(dir2);
          const link1 = join(dir1, "ma-browser");
          const link2 = join(dir2, "ma-browser-chain");
          symlinkSync(join(REPO_ROOT, "bin/ma-browser"), link1);
          symlinkSync(relative(dir2, link1), link2);
          const env = cliEnv("b5-item4");
          for (const binPath of [link1, link2]) {
            const ver = execFileSync(binPath, ["--version"], { env, encoding: "utf8" }).trim();
            assert.match(ver, /^\d+\.\d+\.\d+/, `${binPath} --version: ${ver}`);
            const st = JSON.parse(execFileSync(binPath, ["tab", "list", "--json"], { env, encoding: "utf8" }));
            assert.equal(st.success, true, `${binPath} tab list`);
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });

      // -----------------------------------------------------------------------
      // Item 6 (#64 phase 1): cross-origin iframe annotation (CLI & MCP)
      // -----------------------------------------------------------------------
      for (const surface of ["CLI", "MCP"]) {
        await h.check(`item 6 (#64 phase 1, ${surface}): snapshot & snapshot -i annotate cross-origin iframe while same-origin iframe ref works`, async () => {
          const env = cliEnv(`b5-item6-${surface}`);
          const { tab } = surface === "CLI"
            ? (await execCliJson(h.dist, ["open", `${origin}/iframes`], { env })).data
            : await mcp.call("open", { url: `${origin}/iframes` });
          const targetId = await targetOf(tab);
          // Wait until both iframes have loaded.
          for (let i = 0; i < 40; i++) {
            const ready = await spy.evalIn(targetId, "!!document.querySelector('#same-frame')?.contentDocument?.querySelector('#same-btn')").catch(() => false);
            if (ready) break;
            await sleep(50);
          }

          for (const interactive of [false, true]) {
            const snapText = surface === "CLI"
              ? (await execCliJson(h.dist, ["snapshot", ...(interactive ? ["-i"] : []), "--tab", tab], { env })).data.snapshotData?.snapshot
              : (await mcp.call("snapshot", { tab, interactive })).text;
            assert.ok(snapText, `${surface} interactive=${interactive}: non-empty snapshot`);
            assert.ok(snapText.includes("Same Origin Button"), `${surface} interactive=${interactive}: same-origin button present\n${snapText}`);
            assert.ok(snapText.includes(otherOrigin), `${surface} interactive=${interactive}: cross-origin origin ${otherOrigin} shown\n${snapText}`);
            assert.match(snapText, /\[cross-origin .*内容未展开 \/ content not expanded\]/, `${surface} interactive=${interactive}: cross-origin hint shown\n${snapText}`);
          }

          // Click same-origin iframe button via ref and verify click landed inside the iframe.
          if (surface === "CLI") {
            const snap = (await execCliJson(h.dist, ["snapshot", "-i", "--tab", tab], { env })).data;
            const ref = findRefByName(snap.snapshotData?.snapshot, snap.snapshotData?.refs, "Same Origin Button");
            await execCliJson(h.dist, ["click", ref, "--tab", tab], { env });
          } else {
            const snap = await mcp.call("snapshot", { tab, interactive: true });
            const ref = findRefByName(snap.text, null, "Same Origin Button");
            await mcp.call("click", { tab, ref });
          }
          const clicks = await spy.evalIn(targetId, "document.querySelector('#same-frame').contentWindow.clicked");
          assert.equal(clicks, 1, `${surface}: same-origin iframe button click succeeded`);

          if (surface === "CLI") await execCliJson(h.dist, ["tab", "close", "--id", tab], { env });
          else await mcp.call("tab_close", { tab });
        });
      }

      // -----------------------------------------------------------------------
      // Item 9 (WIN 9dc0): Single hung tab isolated on reconnect (CLI & MCP)
      // -----------------------------------------------------------------------
      await h.check("item 9 (WIN 9dc0): one hung renderer on reconnect is isolated & detached while normal + 1s slow tabs stay usable (CLI & MCP)", async () => {
        const env = cliEnv("b5-item9-setup");
        const tabA = (await execCliJson(h.dist, ["open", `${origin}/tab-a`], { env })).data;
        const tabB = (await execCliJson(h.dist, ["open", `${origin}/tab-b`], { env })).data;
        const tabC = (await execCliJson(h.dist, ["open", `${origin}/tab-c`], { env })).data;
        const targetA = await targetOf(tabA.tab);
        const targetB = await targetOf(tabB.tab);
        const targetC = await targetOf(tabC.tab);

        const proxy = await startFaultyCdpProxy(h.cdpPort, {
          hungTargetId: targetA,
          slowTargetId: targetC,
          slowMs: 1000,
        });
        const home2 = mkdtempSync(join(tmpdir(), "ma-b5-9dc0-"));
        const daemon2Port = await new Promise((resolveP, reject) => {
          const s = createServer();
          s.on("error", reject);
          s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolveP(p)); });
        });
        const daemonProc = spawn(
          process.execPath,
          [join(h.dist, "daemon.js"), "--port", String(daemon2Port), "--cdp-port", String(proxy.port), "--strict-cdp"],
          {
            env: {
              ...h.baseEnv,
              BB_BROWSER_HOME: home2,
              BB_CDP_ATTACH_TIMEOUT_MS: "2500",
              MA_BROWSER_SYSTEMCTL: "/bin/false",
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        let mcp2;
        try {
          const started = Date.now();
          let status2;
          for (let i = 0; i < 80; i++) {
            const daemonJsonPath = join(home2, "daemon.json");
            if (existsSync(daemonJsonPath)) {
              const info = JSON.parse(readFileSync(daemonJsonPath, "utf8"));
              const res = await fetch(`http://${info.host}:${info.port}/status`, {
                headers: { Authorization: `Bearer ${info.token}` },
              }).catch(() => null);
              if (res?.ok) {
                const body = await res.json();
                if (body.cdpConnected) {
                  status2 = body;
                  break;
                }
              }
            }
            await sleep(150);
          }
          const connectMs = Date.now() - started;
          assert.ok(status2?.cdpConnected, "daemon connected to proxy despite hung tab A");
          assert.ok(connectMs < 10_000, `daemon connected quickly (${connectMs}ms)`);

          const env2Cli = { ...h.baseEnv, BB_BROWSER_HOME: home2, MA_BROWSER_CONNECT_ONLY: "1", BB_SESSION_ID: "b5-9dc0-cli" };
          const cliStatus = (await execCliJson(h.dist, ["status"], { env: env2Cli })).data;
          const cliTabs = (await execCliJson(h.dist, ["tab", "list"], { env: env2Cli })).data.tabs;

          mcp2 = await connectMcp(h.dist, {
            ...h.baseEnv,
            BB_BROWSER_HOME: home2,
            MA_BROWSER_CONNECT_ONLY: "1",
            BB_SESSION_SCOPE: "full",
            BB_SESSION_ID: "b5-9dc0-mcp",
          }, home2);
          const mcpTabsRes = await mcp2.call("tab_list");
          const mcpTabs = mcpTabsRes.tabs ?? mcpTabsRes.result;

          const findTab = (list, targetId, suffix) =>
            list.find((t) => (t.targetId && t.targetId === targetId) || (typeof t.url === "string" && t.url.endsWith(suffix)));
          for (const [label, list] of [["CLI status", cliStatus.tabs], ["CLI tab list", cliTabs], ["MCP tab_list", mcpTabs]]) {
            const a = findTab(list, targetA, "/tab-a");
            const b = findTab(list, targetB, "/tab-b");
            const c = findTab(list, targetC, "/tab-c");
            assert.ok(a && b && c, `${label}: all 3 tabs listed (${JSON.stringify(list)})`);
            assert.equal(a.unresponsive, true, `${label}: tab A flagged unresponsive`);
            assert.match(String(a.unresponsiveReason), /timed out|attach/i, `${label}: tab A has reason`);
            assert.equal(Boolean(b.unresponsive), false, `${label}: normal tab B healthy`);
            assert.equal(Boolean(c.unresponsive), false, `${label}: 1s slow tab C NOT misclassified as hung`);
          }

          // Normal tab B and 1s slow tab C both work via CLI and MCP.
          const shortB = cliTabs.find((t) => t.url.endsWith("/tab-b")).tab;
          const shortC = cliTabs.find((t) => t.url.endsWith("/tab-c")).tab;
          const snapBCli = await execCliJson(h.dist, ["snapshot", "--tab", shortB], { env: env2Cli });
          assert.equal(snapBCli.code, 0);
          assert.ok(snapBCli.data.snapshotData?.snapshot?.includes("page /tab-b"));
          const snapCCli = await execCliJson(h.dist, ["snapshot", "--tab", shortC], { env: env2Cli });
          assert.equal(snapCCli.code, 0);
          assert.ok(snapCCli.data.snapshotData?.snapshot?.includes("page /tab-c"));
          const snapBMcp = await mcp2.call("snapshot", { tab: shortB, interactive: false });
          assert.equal(snapBMcp.success, true);
          assert.ok(snapBMcp.text?.includes("page /tab-b"), `MCP snapB: ${JSON.stringify(snapBMcp)}`);
          const snapCMcp = await mcp2.call("snapshot", { tab: shortC, interactive: false });
          assert.equal(snapCMcp.success, true);
          assert.ok(snapCMcp.text?.includes("page /tab-c"), `MCP snapC: ${JSON.stringify(snapCMcp)}`);

          // Verify zero leaked sessions on hung tab A.
          const stats = proxy.stats();
          assert.ok(stats.hungAttaches >= 1, `expected hung attach attempt: ${JSON.stringify(stats)}`);
          assert.equal(stats.hungDetaches, stats.hungAttaches, `no leaked sessions on hung tab A: ${JSON.stringify(stats)}`);
          console.log(`  9dc0 proxy: connected in ${connectMs}ms; hung tab A detached (${stats.hungDetaches}/${stats.hungAttaches}); tab B & 1s slow tab C usable on CLI + MCP`);
        } finally {
          await mcp2?.close().catch(() => {});
          if (daemonProc.exitCode === null) {
            daemonProc.kill("SIGTERM");
            await Promise.race([new Promise((r) => daemonProc.once("exit", r)), sleep(3000)]);
          }
          await proxy.close();
          rmSync(home2, { recursive: true, force: true });
          for (const targetId of [targetA, targetB, targetC]) {
            await spy.send("Target.closeTarget", { targetId }).catch(() => {});
          }
        }
      });
    } finally {
      for (const c of mcpClients) await c.close().catch(() => {});
      spy.close();
    }
  });
} finally {
  site.close();
  site.closeAllConnections();
}
