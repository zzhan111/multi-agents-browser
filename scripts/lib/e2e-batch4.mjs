// Shared parts of the batch 4 e2e checks (scripts/e2e-b4-*.mjs): the harness of
// e2e-sessions-harness.mjs with a fixture site for phone layouts, one interface
// over both surfaces (CLI and MCP), and an observer with its own connection to
// the browser, so that what a check asserts never comes from the daemon itself.
//
// E2E_HEADED=1 runs the browser with a window, only ever on the private X server
// of scripts/lib/with-xvfb.sh (`pnpm test:e2e:headed`): on a desktop the harness
// refuses, because the tests would work in front of whoever is using it.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { inflateSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import WebSocket from "ws";
import { PRIVATE_DISPLAY, sleep, startHarness } from "./e2e-sessions-harness.mjs";

export { assert, sleep };
export const HEADED = process.env.E2E_HEADED === "1";
/** xdotool sees and moves the windows of the private X server, and no others. */
export const xdo = (...a) => {
  assert.ok(PRIVATE_DISPLAY, "xdotool is only for the private X server");
  return execFileSync("xdotool", a, { encoding: "utf8" }).trim();
};

const page = (title, body, { meta = true } = {}) => `<!doctype html><html><head><meta charset="utf-8">
${meta ? `<meta name="viewport" content="width=device-width,initial-scale=1">` : ""}<title>${title}</title>
<script>window.first = { innerWidth, innerHeight, dpr: devicePixelRatio, touch: navigator.maxTouchPoints, ua: navigator.userAgent };</script>
<style>body{margin:0;font:16px sans-serif}</style></head><body>${body}</body></html>`;

const PAGES = {
  // Layout and input: corner button, covered button, long list.
  "/page": page("page", `<style>#corner{position:fixed;right:0;bottom:0;width:60px;height:40px}
    #covered{position:absolute;left:10px;top:200px;width:120px;height:40px} #overlay{position:absolute;left:0;top:190px;width:200px;height:80px;background:#0008}</style>
    <button id="corner" onclick="window.cornerClicks=(window.cornerClicks||0)+1">Corner</button>
    <button id="covered" onclick="window.coveredClicks=(window.coveredClicks||0)+1">Covered</button><div id="overlay"></div>
    <a id="next" href="/next">Next page</a><input id="name" aria-label="Name"><p id="out"></p>
    <div>${Array.from({ length: 200 }, (_, i) => `<p style="height:40px;margin:0">row ${i}</p>`).join("")}</div>`),
  "/next": page("next", `<p>next page</p>`),
  "/front": page("front", `<p>what the user is looking at</p>`),
  // One big block whose color a check changes before each screenshot.
  "/color": page("color", `<div id="block" style="width:200px;height:200px;background:#000"></div><p id="n">0</p>`),
  // Every way a page opens a tab by itself.
  "/links": page("links", `
    <p><a id="blank" target="_blank" href="/opened?by=blank">Blank link</a></p>
    <p><button id="open" onclick="window.handle = window.open('/opened?by=open')">Open button</button></p>
    <p><button id="late" onclick="setTimeout(() => window.open('/opened?by=late'), 600)">Late button</button></p>
    <p><a id="stopped" target="_blank" href="/opened?by=stopped" onclick="event.stopPropagation()">Stopped link</a></p>
    <p><a id="cancelled" target="_blank" href="/opened?by=cancelled" onclick="event.preventDefault(); window.cancelled = 1">Cancelled link</a></p>
    <p><a id="same" href="/next">Same tab link</a></p>
    <p><a id="file" target="_blank" href="/file.bin">File link</a></p>
    <p><button id="popup" onclick="window.open('/opened?by=popup', 'signin', 'width=400,height=300')">Popup button</button></p>
    <p><button id="feature" onclick="window.open('/opened?by=feature', 'x', 'popup')">Feature button</button></p>
    <p><a id="rel-opener" target="_blank" rel="opener" href="/opened?by=rel-opener">Rel opener link</a></p>
    <form target="_blank" action="/opened"><input type="hidden" name="by" value="form"><button id="form-blank" type="submit">Form blank</button></form>`),
  "/opened": page("opened", `<p>opened by the page</p>`),
};

/** Width, height and a pixel reader of a PNG as Chrome writes it (8 bit RGB or RGBA, not interlaced). */
export function readPng(file) {
  const buf = readFileSync(file);
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const channels = buf[25] === 6 ? 4 : 3;
  const parts = [];
  for (let at = 8; at < buf.length;) {
    const size = buf.readUInt32BE(at);
    if (buf.toString("latin1", at + 4, at + 8) === "IDAT") parts.push(buf.subarray(at + 8, at + 8 + size));
    at += size + 12;
  }
  const raw = inflateSync(Buffer.concat(parts));
  const stride = width * channels;
  const rows = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? rows[y * stride + i - channels] : 0;
      const b = y ? rows[(y - 1) * stride + i] : 0;
      const c = y && i >= channels ? rows[(y - 1) * stride + i - channels] : 0;
      const p = a + b - c;
      const paeth = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
      rows[y * stride + i] = raw[y * (stride + 1) + 1 + i] + [0, a, b, (a + b) >> 1, paeth][filter];
    }
  }
  return { width, height, at: (x, y) => [...rows.subarray(y * stride + x * channels, y * stride + x * channels + 3)] };
}

/** Largest channel difference over all pixels of two images of the same size, and how many pixels differ by more than `over`. */
export function diffPng(a, b, over = 2) {
  assert.deepEqual([a.width, a.height], [b.width, b.height], "same size");
  let max = 0;
  let count = 0;
  for (let y = 0; y < a.height; y++) for (let x = 0; x < a.width; x++) {
    const p = a.at(x, y);
    const q = b.at(x, y);
    const d = Math.max(Math.abs(p[0] - q[0]), Math.abs(p[1] - q[1]), Math.abs(p[2] - q[2]));
    if (d > max) max = d;
    if (d > over) count++;
  }
  return { max, count, total: a.width * a.height };
}

/** An observer with its own browser connection. */
export async function connectSpy(cdpPort) {
  const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json();
  const ws = new WebSocket(webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.once("open", r); ws.once("error", j); });
  let n = 0;
  const pending = new Map();
  ws.on("message", (d) => {
    const m = JSON.parse(String(d));
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    clearTimeout(p.timer);
    if (m.error) p.reject(new Error(`${p.method}: ${m.error.message}`)); else p.resolve(m.result);
  });
  const send = (method, params = {}, sessionId) => new Promise((resolveP, reject) => {
    const id = ++n;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, 10_000);
    pending.set(id, { resolve: resolveP, reject, timer, method });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  const evalIn = async (targetId, expression) => {
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    try {
      const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    } finally {
      await send("Target.detachFromTarget", { sessionId }).catch(() => {});
    }
  };
  const pages = async () => (await send("Target.getTargets")).targetInfos.filter((t) => t.type === "page");
  /** Evaluate in the tab-group extension, which knows what the window shows. */
  const inExtension = async (expression) => {
    for (let i = 0; i < 100; i++) {
      const worker = (await send("Target.getTargets")).targetInfos.find((t) => t.type === "service_worker" && /^chrome-extension:.*\/sw\.js$/.test(t.url));
      // Chrome stopped it for being idle; loading the extension again starts it.
      if (!worker && i % 20 === 10) await send("Extensions.loadUnpacked", { path: resolve("packages/daemon/extension") });
      // Listed before its script has run.
      if (worker) return evalIn(worker.targetId, `(async () => { while (!globalThis.maTabGroups) await new Promise((r) => setTimeout(r, 20)); return ${expression}; })()`);
      await sleep(50);
    }
    throw new Error("the extension's worker did not start");
  };
  return {
    send, evalIn, pages, inExtension,
    close: () => ws.close(),
    /** Path of the page in front, per window. */
    active: async () => (await inExtension("chrome.tabs.query({ active: true }).then((t) => t.map((x) => x.url || x.pendingUrl))")).map((u) => u.replace(/^https?:\/\/[^/]+/, "")).join(" | "),
    groups: () => inExtension(`chrome.tabGroups.query({}).then((gs) => Promise.all(gs.map(async (g) => ({ title: g.title, color: g.color, tabs: (await chrome.tabs.query({ groupId: g.id })).map((t) => (t.url || t.pendingUrl).replace(/^https?:\\/\\/[^/]+/, "")) }))))`),
    /** Names of the extensions loaded over the debugging port. */
    extensions: async () => (await send("Extensions.getExtensions")).extensions.map((e) => e.name),
    /** What the page itself sees. */
    view: (targetId) => evalIn(targetId, `({ innerWidth, innerHeight, dpr: devicePixelRatio, narrow: matchMedia("(max-width: 640px)").matches, coarse: matchMedia("(pointer: coarse)").matches, touch: navigator.maxTouchPoints, ua: navigator.userAgent, platform: navigator.platform, uaMobile: navigator.userAgentData?.mobile })`),
  };
}

/** The CLI as a set of tools with the MCP's names and arguments. */
function cliSurface(h, env, cwd) {
  const run = (args, options = {}) => new Promise((resolveP) => {
    execFile(process.execPath, [join(h.dist, "cli.js"), ...args, "--json"], {
      env: { ...h.baseEnv, ...h.clientEnv(), ...env },
      cwd: options.cwd ?? cwd, timeout: 60_000,
    }, (error, stdout) => {
      let json;
      try { json = JSON.parse(stdout); } catch { json = { success: false, error: `no JSON: ${stdout || error?.message}` }; }
      resolveP(json.success === false ? json : { success: true, ...(json.data ?? json) });
    });
  });
  const flags = (args, names) => names.flatMap((n) => (args[n] === undefined || args[n] === false ? [] : args[n] === true ? [`--${n}`] : [`--${n}`, String(args[n])]));
  const NEW_TAB = ["browser", "group", "front", "viewport", "device", "dpr", "mobile", "touch"];
  const refOf = async (args) => {
    const snap = await run(["snapshot", "-i", ...flags(args, ["tab"])]);
    const id = (await h.spy.evalIn(await h.targetOf(args.tab), `document.querySelector(${JSON.stringify(args.selector)}).id`));
    const refs = snap.snapshotData?.refs ?? {};
    const hit = Object.entries(refs).find(([, r]) => r.xpath?.includes(`"${id}"`) || r.name === args.name);
    if (!hit) throw new Error(`no ref for ${args.selector} in ${JSON.stringify(refs)}`);
    return `@${hit[0]}`;
  };
  const argv = {
    open: (a) => ["open", a.url, ...flags(a, ["tab", ...NEW_TAB]), ...(a.noGroup ? ["--no-group"] : [])],
    tab_new: (a) => ["tab", "new", a.url, ...flags(a, NEW_TAB), ...(a.noGroup ? ["--no-group"] : [])],
    viewport: (a) => ["viewport", ...[a.command, a.size].filter(Boolean), ...flags(a, ["tab", "device", "dpr", "mobile", "touch"])],
    screenshot: (a) => ["screenshot", a.path, ...flags(a, ["tab"])],
    eval: (a) => ["eval", a.script, ...flags(a, ["tab"])],
    click: async (a) => ["click", await refOf(a), ...flags(a, ["tab"]), ...(a.allowOpener ? ["--allow-opener"] : [])],
    hover: async (a) => ["hover", await refOf(a), ...flags(a, ["tab"])],
    fill: async (a) => ["fill", await refOf(a), a.text, ...flags(a, ["tab"])],
    press: (a) => ["press", a.key, ...flags(a, ["tab"]), ...(a.allowOpener ? ["--allow-opener"] : [])],
    scroll: (a) => ["scroll", a.direction, String(a.pixels), ...flags(a, ["tab"])],
    wait: (a) => ["wait", String(a.ms), ...flags(a, ["tab"])],
    snapshot: (a) => ["snapshot", ...(a.interactive === false ? [] : ["-i"]), ...flags(a, ["tab"])],
    download: async (a) => ["download", await refOf(a), "--out", a.dir, ...flags(a, ["tab"])],
    refresh: (a) => ["refresh", ...flags(a, ["tab"])],
    close: (a) => ["tab", "close", "--id", a.tab],
    tab_list: () => ["tab", "list"],
    tab_claim: (a) => ["tab", "claim", "--id", a.tab],
    tab_release: (a) => ["tab", "release", "--id", a.tab],
  };
  return {
    name: "CLI",
    raw: run,
    call: async (tool, args = {}, options) => run(await argv[tool](args), options),
    close: async () => {},
  };
}

/** The MCP server, one process (and session) per surface. */
async function mcpSurface(h, env, cwd) {
  const client = new Client({ name: "e2e", version: "0" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [join(h.dist, "mcp.js")], cwd, stderr: "ignore",
    env: { ...h.baseEnv, BB_BROWSER_HOME: h.home, MA_BROWSER_CONNECT_ONLY: "1", BB_SESSION_SCOPE: "full", ...env },
  }));
  return {
    name: "MCP",
    client,
    call: async (tool, { path, name: _name, ...args } = {}) => {
      const r = await client.callTool({ name: `browser_${tool}`, arguments: args });
      const first = r.content[0];
      if (first.type === "image") {
        writeFileSync(path, Buffer.from(first.data, "base64"));
        return { success: true, path };
      }
      if (r.isError) return { success: false, ...JSON.parse(first.text) };
      const body = first.text.replace(/^<untrusted-page-content[^>]*>\n[^\n]*\n/, "").replace(/\n<\/untrusted-page-content>$/, "");
      let data;
      try { data = JSON.parse(body); } catch { data = { text: body }; }
      return { success: true, ...(data && typeof data === "object" && !Array.isArray(data) ? data : { result: data }) };
    },
    close: () => client.close(),
  };
}

/**
 * Start everything and run `main(h)`. h: origin and otherOrigin (another site
 * for the browser), spy, surface(kind, session, cwd), surfaces(session).
 */
export async function runBatch4(main, options = {}) {
  const requests = [];
  const site = createServer((req, res) => {
    const path = req.url.split("?")[0];
    requests.push({ path, url: req.url, ua: req.headers["user-agent"], referer: req.headers.referer });
    if (path === "/file.bin") {
      res.setHeader("content-disposition", 'attachment; filename="file.bin"');
      return void res.end("file");
    }
    res.setHeader("content-type", "text/html");
    res.end(PAGES[path] ?? page(path, `<p>${path}</p>`));
  });
  await new Promise((r) => site.listen(0, "127.0.0.1", r));
  const port = site.address().port;

  // The daemon names the window of a browser it starts itself.
  const cls = options.ownBrowser ? "ma-browser-orange" : `ma-e2e-b4-${process.pid}`;
  // options.windowSize null: no --window-size, which would override the window size and state
  // Chromium's session restore brings back (e2e-b8-restore.mjs checks that state).
  const size = options.windowSize === undefined ? ["--window-size=900,700"] : options.windowSize ? [`--window-size=${options.windowSize}`] : [];
  const h = await startHarness({ ...options, headed: HEADED, browserArgs: [...size, ...(HEADED ? [...(options.ownBrowser ? [] : [`--class=${cls}`]), ...(process.env.E2E_BROWSER_ARGS ?? "").split(" ").filter(Boolean)] : [])] });
  // Downloads stay in the test's own directory, not in ~/Downloads.
  const downloads = join(h.home, "downloads");
  mkdirSync(join(h.home, "browser", "profile", "Default"), { recursive: true });
  writeFileSync(join(h.home, "browser", "profile", "Default", "Preferences"), JSON.stringify({ download: { default_directory: downloads, prompt_for_download: false } }));
  const opened = [];
  Object.assign(h, {
    downloads,
    origin: `http://127.0.0.1:${port}`,
    otherOrigin: `http://localhost:${port}`,
    requests, windowClass: cls,
    targetOf: async (tab) => (await h.status()).tabs.find((t) => t.shortId === tab || t.tab === tab || t.targetId === tab)?.targetId,
    async surface(kind, session, cwd = h.home) {
      const s = kind === "CLI" ? cliSurface(h, { BB_SESSION_ID: session }, cwd) : await mcpSurface(h, { BB_SESSION_ID: session }, cwd);
      const must = s.call;
      s.try = must;
      s.call = async (tool, args, opts) => {
        const r = await must(tool, args, opts);
        assert.equal(r.success, true, `${s.name} ${tool} ${JSON.stringify(args)}: ${JSON.stringify(r)}`);
        return r;
      };
      s.shot = async (tab, label) => {
        const file = join(h.home, `${label ?? tab}-${s.name}-${Date.now()}.png`);
        const t = performance.now();
        await s.call("screenshot", { tab, path: file });
        return { ms: Math.round(performance.now() - t), file, png: readPng(file) };
      };
      opened.push(s);
      return s;
    },
    surfaces: async (session) => [await h.surface("CLI", `${session}-cli`), await h.surface("MCP", `${session}-mcp`)],
    /** The window with the keyboard focus, or null without windows. */
    focused: () => (HEADED ? xdo("getactivewindow", "getwindowname") : null),
    /** The user works in another window. */
    async lookAway() {
      if (!HEADED) return;
      xdo("windowactivate", "--sync", xdo("search", "--name", "^user-window$"));
      assert.equal(h.focused(), "user-window");
    },
    dir: (name) => { const d = join(h.home, name); mkdirSync(d, { recursive: true }); return d; },
  });
  try {
    await h.run(async () => {
      h.spy = await connectSpy(h.cdpPort);
      try {
        await h.lookAway();
        console.log(`  browser: ${(await h.spy.send("Browser.getVersion")).product}, ${HEADED ? "headed" : "headless"}`);
        await main(h);
      } finally {
        for (const s of opened) await s.close().catch(() => {});
        h.spy.close();
      }
    });
  } finally {
    site.close();
    site.closeAllConnections();
  }
}
