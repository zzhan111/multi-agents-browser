/**
 * Batch 4 against a fake CDP browser with one "user" tab: whose viewport may be
 * changed and when it ends, that a command never brings a tab to the front,
 * and that input and screenshots keep the tab drawing. What the pages see is
 * checked with a real browser in scripts/e2e-b4-*.mjs.
 */

import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import type { ManagedLaunchProblem, ResponseData } from "@ma-browser/shared";
import { errorInfoProblems } from "@ma-browser/shared";
import { BrowserPool } from "../browser-pool.js";
import { CdpConnection } from "../cdp-connection.js";
import { HttpServer } from "../http-server.js";
import { launchProblemError } from "../launch-problem.js";
import { StateStore } from "../state-store.js";
import { groupColor } from "../tab-groups.js";
import { TabStateManager } from "../tab-state.js";

type Json = Record<string, unknown>;
type Call = { method: string; params: Json; targetId?: string };
const TOKEN = "background-tabs-token";
const USER = "USER0000AAAA1111";
const PAGE = { innerWidth: 390, innerHeight: 844, devicePixelRatio: 3, maxTouchPoints: 5, userAgent: "fake" };

/** `name` keeps the tab IDs of two browsers apart. */
async function startFakeBrowser(name = "") {
  const targets = [{ targetId: USER + name, type: "page", title: "user mail", url: "https://mail.example/" }];
  const calls: Call[] = [];
  /** Commands the page of a tab does not answer. */
  const mute = new Set<string>();
  let created = 0;
  let sessions = 0;
  const server: Server = createServer((_req, res) => {
    const { port } = server.address() as AddressInfo;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ Browser: "Chrome/158.0.0.0", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/x` }));
  });
  const wss = new WebSocketServer({ server });
  wss.on("connection", (ws) => {
    const bySession = new Map<string, string>();
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as { id: number; method: string; params?: Json; sessionId?: string };
      const params = msg.params ?? {};
      calls.push({ method: msg.method, params, targetId: msg.sessionId ? bySession.get(msg.sessionId) : (params.targetId as string | undefined) });
      if (mute.has(msg.method)) return;
      const reply = (result: Json) => ws.send(JSON.stringify({ id: msg.id, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}), result }));
      switch (msg.method) {
        case "Target.getTargets":
          return reply({ targetInfos: targets });
        case "Target.attachToTarget": {
          const sessionId = `S${++sessions}`;
          bySession.set(sessionId, String(params.targetId));
          return reply({ sessionId });
        }
        case "Target.createTarget": {
          const targetId = `AGENT${name}${String(++created).padStart(6, "0")}CCC${created}`;
          targets.push({ targetId, type: "page", title: "agent", url: "about:blank" });
          reply({ targetId });
          return ws.send(JSON.stringify({ method: "Target.targetCreated", params: { targetInfo: targets.at(-1) } }));
        }
        case "Extensions.loadUnpacked":
          return reply({ id: "e".repeat(32) });
        case "Page.captureScreenshot":
          return reply({ data: Buffer.from("png").toString("base64") });
        case "Runtime.evaluate": {
          const expression = String(params.expression);
          if (expression.includes("maxTouchPoints: navigator")) return reply({ result: { type: "object", value: PAGE } });
          return reply({ result: { type: "boolean", value: true } });
        }
        default:
          return reply({});
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: (server.address() as AddressInfo).port,
    calls, mute,
    async close() {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

type Reply = { success: boolean; data?: ResponseData; error?: string; hint?: string; action?: string; code?: string };

describe("background tabs and phone viewports (batch 4)", () => {
  let home: string;
  let savedHome: string | undefined;
  let fake: Awaited<ReturnType<typeof startFakeBrowser>>;
  let daemon: { cdp: CdpConnection; pool: BrowserPool; http: HttpServer; post: (body: Json, session?: string) => Promise<Reply>; stop: () => Promise<void> };

  async function startDaemon() {
    const cdp = new CdpConnection("127.0.0.1", fake.port, new TabStateManager());
    const pool = new BrowserPool(cdp, new StateStore(home));
    await cdp.connect();
    const port = await freePort();
    const http = new HttpServer({ host: "127.0.0.1", port, cdp: pool, token: TOKEN });
    await http.start();
    return {
      cdp, pool, http, port,
      post: async (body: Json, session = "owner") => {
        const res = await fetch(`http://127.0.0.1:${port}/command`, {
          method: "POST",
          headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", "X-BB-Session": session },
          body: JSON.stringify({ id: `t-${Math.random()}`, ...body }),
        });
        return await res.json() as Reply;
      },
      stop: async () => {
        await http.stop();
        pool.disconnectAll();
      },
    };
  }

  /** What was sent to a tab since the last call, by method name. */
  const sent = (targetId: string, pattern: RegExp) => fake.calls.filter((c) => c.targetId === targetId && pattern.test(c.method));
  const emulation = (targetId: string) => sent(targetId, /^Emulation\.(set|clear)(DeviceMetrics|Touch|UserAgent)/).map((c) => c.method.slice("Emulation.".length));
  const SET = ["setDeviceMetricsOverride", "setTouchEmulationEnabled", "setUserAgentOverride"];
  const CLEARED = ["clearDeviceMetricsOverride", "setTouchEmulationEnabled", "setUserAgentOverride"];
  /** The settings a response reports. */
  const shown = (data: ResponseData) => data.viewport as unknown as Json & { page?: unknown };
  const must = async (body: Json, session?: string) => {
    const r = await daemon.post(body, session);
    assert.equal(r.success, true, `${body.action}: ${JSON.stringify(r)}`);
    return r.data!;
  };
  const refused = async (body: Json, code: string, session?: string) => {
    const r = await daemon.post(body, session);
    assert.equal(r.success, false, JSON.stringify(r));
    assert.equal(r.code, code);
    assert.deepEqual(errorInfoProblems(r), []);
    return r;
  };
  const newTab = async (body: Json = {}, session?: string) => (await must({ action: "tab_new", ...body }, session)).tabId as string;

  before(async () => {
    home = mkdtempSync(join(tmpdir(), "ma-background-tabs-"));
    savedHome = process.env.BB_BROWSER_HOME;
    process.env.BB_BROWSER_HOME = home;
    fake = await startFakeBrowser();
    daemon = await startDaemon();
  });
  after(async () => {
    await daemon.stop();
    await fake.close();
    if (savedHome === undefined) delete process.env.BB_BROWSER_HOME;
    else process.env.BB_BROWSER_HOME = savedHome;
    rmSync(home, { recursive: true, force: true });
  });
  afterEach(() => {
    assert.deepEqual(emulation(USER), [], "the user's tab was never emulated");
    fake.mute.clear();
    fake.calls.length = 0;
  });

  it("a new tab is emulated on its only session, before it loads its address", async () => {
    const tab = await newTab({ url: "https://app.example/", viewport: { size: "390x844", dpr: 3, mobile: true, touch: true } });
    assert.equal(sent(tab, /^Target\.attachToTarget$/).length, 1, "the command and the targetCreated event share one session");
    const order = sent(tab, /^(Emulation\.set(DeviceMetrics|Touch|UserAgent)|Page\.navigate)/).map((c) => c.method);
    assert.deepEqual(order, [...SET.map((m) => `Emulation.${m}`), "Page.navigate"]);
    const metrics = sent(tab, /setDeviceMetricsOverride/)[0].params;
    assert.deepEqual([metrics.width, metrics.height, metrics.deviceScaleFactor, metrics.mobile], [390, 844, 3, true]);
    assert.deepEqual(sent(tab, /setTouchEmulation/)[0].params, { enabled: true, maxTouchPoints: 5 });
  });

  it("a wrong viewport or group opens nothing", async () => {
    await refused({ action: "open", url: "https://app.example/", viewport: { device: "iphone-99" } }, "unknown_device");
    await refused({ action: "tab_new", viewport: { size: "big" } }, "bad_request");
    await refused({ action: "open", url: "https://app.example/", group: "  " }, "bad_request");
    assert.equal(fake.calls.filter((c) => c.method === "Target.createTarget").length, 0);
  });

  it("set, status and reset; a preset sends its user agent and client hints", async () => {
    const tab = await newTab();
    const set = await must({ action: "viewport", tabId: tab, viewportCommand: "set", viewport: { device: "pixel-8" } });
    assert.deepEqual(emulation(tab), SET);
    const ua = sent(tab, /setUserAgentOverride/)[0].params as { userAgent: string; platform: string; userAgentMetadata: Json };
    assert.match(ua.userAgent, /Pixel 8/);
    assert.equal(ua.userAgentMetadata.platform, "Android");
    assert.deepEqual([shown(set).emulated, shown(set).device, shown(set).width], [true, "pixel-8", 412]);

    const status = await must({ action: "viewport", tabId: tab, viewportCommand: "status" });
    assert.equal(shown(status).device, "pixel-8");
    assert.deepEqual(shown(status).page, PAGE, "and what the page itself sees");

    fake.calls.length = 0;
    assert.equal((await must({ action: "viewport", tabId: tab, viewportCommand: "reset" })).viewport?.emulated, false);
    assert.deepEqual(emulation(tab), CLEARED);
    assert.deepEqual(sent(tab, /setUserAgentOverride/)[0].params, { userAgent: "" });
    assert.equal((await must({ action: "viewport", tabId: tab, viewportCommand: "status" })).viewport?.emulated, false);
  });

  it("only a tab of one's own can be emulated; looking is allowed", async () => {
    const theirs = await newTab({}, "someone-else");
    const viewport = { size: "390x844" };
    for (const tabId of [USER, theirs]) {
      for (const body of [
        { action: "viewport", viewportCommand: "set", viewport },
        { action: "viewport", viewportCommand: "reset" },
        { action: "open", url: "https://app.example/", viewport },
      ]) {
        const r = await refused({ ...body, tabId }, "permission");
        assert.match(String(r.error), /its viewport was not changed/);
      }
      assert.equal((await must({ action: "viewport", tabId, viewportCommand: "status" })).viewport?.emulated, false);
      assert.deepEqual(emulation(tabId), []);
      assert.equal(sent(tabId, /^Page\.navigate$/).length, 0);
    }
  });

  it("the emulation ends when the tab is released or taken over", async () => {
    const phone = { action: "viewport", viewportCommand: "set", viewport: { size: "390x844" } };
    const released = await newTab();
    await must({ ...phone, tabId: released });
    await must({ action: "tab_claim", tabId: released });
    assert.equal(daemon.pool.viewportOf(released)?.settings.width, 390, "claiming one's own tab keeps it");
    fake.calls.length = 0;
    await must({ action: "tab_release", tabId: released });
    assert.deepEqual(emulation(released), CLEARED);
    assert.equal(daemon.pool.viewportOf(released), undefined);

    const taken = await newTab();
    await must({ ...phone, tabId: taken });
    fake.calls.length = 0;
    await must({ action: "tab_claim", tabId: taken }, "new-owner");
    assert.deepEqual(emulation(taken), CLEARED);
  });

  it("the emulation ends with its session, at once when it expires and later when it never came back", async () => {
    const viewport = { size: "390x844" };
    const tab = await newTab({ viewport }, "leaving");
    const isKnown = (id: string) => id === "leaving";
    await daemon.pool.dropOrphanedViewports(new Set(), isKnown, 0, Date.now() + 1000);
    assert.ok(daemon.pool.viewportOf(tab), "a live session keeps it however long it idles");
    await daemon.pool.dropOrphanedViewports(new Set(), () => false, 60_000);
    assert.ok(daemon.pool.viewportOf(tab), "after a restart the session has time to come back");
    fake.calls.length = 0;
    await daemon.pool.dropOrphanedViewports(new Set(), () => false, 60_000, Date.now() + 61_000);
    assert.equal(daemon.pool.viewportOf(tab), undefined);
    assert.deepEqual(emulation(tab), CLEARED);

    const other = await newTab({ viewport }, "expiring");
    await daemon.pool.dropOrphanedViewports(new Set(["expiring"]), () => false, 60_000);
    assert.equal(daemon.pool.viewportOf(other), undefined);
  });

  it("a restarted daemon applies the saved settings again and forgets tabs that are gone", async () => {
    const tab = await newTab({ viewport: { device: "iphone-15" } });
    new StateStore(home).write("viewports.json", {
      ...new StateStore(home).read<Json>("viewports.json"),
      CLOSED0000MEANWHILE: { ...daemon.pool.viewportOf(tab), since: 1 },
    });
    await daemon.stop();
    fake.calls.length = 0;
    daemon = await startDaemon();
    await daemon.cdp.waitUntilReady();
    assert.ok(daemon.pool.viewportOf(tab));
    assert.deepEqual(emulation(tab), SET);
    assert.equal(sent(tab, /setDeviceMetricsOverride/)[0].params.width, 393);
    assert.equal(daemon.pool.viewportOf("CLOSED0000MEANWHILE"), undefined);
    assert.equal(shown(await must({ action: "viewport", tabId: tab, viewportCommand: "status" })).device, "iphone-15");
    // The restarted daemon does not know the tab as this session's own, but the emulation is.
    await must({ action: "viewport", tabId: tab, viewportCommand: "reset" });
    assert.equal(daemon.pool.viewportOf(tab), undefined);
  });

  it("no command brings a tab or window to the front, except open with front, once", async () => {
    const tab = await newTab({ url: "https://app.example/" });
    for (const body of [
      { action: "viewport", viewportCommand: "set", viewport: { size: "390x844" } },
      { action: "screenshot" }, { action: "press", key: "a" }, { action: "scroll", direction: "down", pixels: 100 },
      { action: "eval", script: "1" }, { action: "viewport", viewportCommand: "reset" }, { action: "tab_claim" }, { action: "tab_release" },
    ]) await must({ ...body, tabId: tab });
    const raising = () => fake.calls.filter((c) => /^(Target\.activateTarget|Page\.bringToFront|Browser\.setWindowBounds)$/.test(c.method));
    assert.deepEqual(raising(), []);
    const front = await newTab({ url: "https://app.example/", front: true });
    assert.deepEqual(raising().map((c) => [c.method, c.targetId]), [["Target.activateTarget", front]]);
    assert.ok(fake.calls.filter((c) => c.method === "Target.createTarget").every((c) => c.params.background === true));
  });

  it("screenshots and input keep the tab drawing, and only as long as they take", async () => {
    const tab = await newTab();
    for (const body of [{ action: "screenshot" }, { action: "press", key: "a" }, { action: "scroll", direction: "down", pixels: 100 }]) {
      fake.calls.length = 0;
      await must({ ...body, tabId: tab });
      await daemon.pool.sessionCommand(tab, "Runtime.enable"); // everything before it has arrived
      const order = sent(tab, /^(Page\.(start|stop)Screencast|Page\.captureScreenshot|Input\.)/).map((c) => c.method);
      assert.equal(order[0], "Page.startScreencast", `${body.action}: ${order}`);
      assert.equal(order.at(-1), "Page.stopScreencast", `${body.action}: ${order}`);
      assert.equal(order.filter((m) => /Screencast/.test(m)).length, 2);
      assert.ok(order.length > 2);
    }
    // Two at once share one screencast.
    fake.calls.length = 0;
    await daemon.pool.withFrames(tab, () => daemon.pool.withFrames(tab, async () => {}));
    await assert.rejects(daemon.pool.withFrames(tab, () => Promise.reject(new Error("click failed"))), /click failed/);
    await daemon.pool.sessionCommand(tab, "Runtime.enable");
    assert.deepEqual(sent(tab, /Screencast/).map((c) => c.method.slice("Page.".length)), ["startScreencast", "stopScreencast", "startScreencast", "stopScreencast"]);
  });

  it("tabs opened from an emulated parent inherit its phone viewport before navigating (#60)", async () => {
    const parentId = await newTab({ url: "https://shop.example/", viewport: { size: "390x844", dpr: 3, mobile: true, touch: true } });
    const parent = daemon.pool.tabManager.getTab(parentId)!;
    fake.calls.length = 0;

    // Blank link / unnamed window.open inherits mobile emulation before Page.navigate.
    const childId = await daemon.pool.openFromPage(parent, { url: "https://shop.example/item/1", referrer: "https://shop.example/" });
    await daemon.pool.sessionCommand(childId, "Runtime.enable"); // flush pending async navigate
    const methods = sent(childId, /^(Emulation\.(set|clear)(DeviceMetrics|Touch|UserAgent)|Page\.navigate)/).map((c) => c.method);
    const navIdx = methods.indexOf("Page.navigate");
    assert.ok(navIdx >= 3, `expected emulation before Page.navigate: ${methods.join(", ")}`);
    assert.deepEqual(methods.slice(0, 3), [
      "Emulation.setDeviceMetricsOverride",
      "Emulation.setTouchEmulationEnabled",
      "Emulation.setUserAgentOverride",
    ]);
    const metrics = sent(childId, /^Emulation\.setDeviceMetricsOverride$/)[0].params;
    assert.deepEqual(
      { width: metrics.width, height: metrics.height, dpr: metrics.deviceScaleFactor, mobile: metrics.mobile },
      { width: 390, height: 844, dpr: 3, mobile: true },
    );
    const status = await must({ action: "viewport", viewportCommand: "status", tabId: childId });
    assert.equal(shown(status).emulated, true);
    assert.equal(shown(status).width, 390);
    assert.equal(shown(status).dpr, 3);
    assert.equal(shown(status).mobile, true);
    assert.equal(shown(status).touch, true);

    // Named window reuse navigates the same emulated child instead of opening a second tab.
    fake.calls.length = 0;
    const named1 = await daemon.pool.openFromPage(parent, { url: "https://shop.example/step1", name: "checkout" });
    const named2 = await daemon.pool.openFromPage(parent, { url: "https://shop.example/step2", name: "checkout" });
    assert.equal(named2, named1);
    const namedStatus = await must({ action: "viewport", viewportCommand: "status", tabId: named1 });
    assert.equal(shown(namedStatus).emulated, true);

    // Non-emulated parent leaves opened child un-emulated.
    const plainParentId = await newTab({ url: "https://desktop.example/" });
    const plainParent = daemon.pool.tabManager.getTab(plainParentId)!;
    fake.calls.length = 0;
    const plainChildId = await daemon.pool.openFromPage(plainParent, { url: "https://desktop.example/next" });
    assert.deepEqual(emulation(plainChildId), []);
    const plainStatus = await must({ action: "viewport", viewportCommand: "status", tabId: plainChildId });
    assert.equal(shown(plainStatus).emulated, false);
  });

  it("allowOpener skips NewTabGuard and disarms any lingering watch on click and press (#61)", async () => {
    const tab = await newTab({ url: "https://app.example/" });
    // Default press installs NewTabGuard via Runtime.evaluate (`function () { ... window.open ...`).
    fake.calls.length = 0;
    await must({ action: "press", key: "Enter", tabId: tab });
    const guardInstalls = () =>
      sent(tab, /^Runtime\.evaluate$/).filter((c) => String(c.params.expression ?? "").includes("window.open"));
    assert.ok(guardInstalls().length >= 1, "default press should install NewTabGuard");

    // allowOpener press must NOT install NewTabGuard.
    fake.calls.length = 0;
    await must({ action: "press", key: "Enter", allowOpener: true, tabId: tab });
    assert.equal(guardInstalls().length, 0, "allowOpener press must skip NewTabGuard");
    assert.ok(sent(tab, /^Input\.dispatchKeyEvent$/).length >= 2, "key event still dispatched");

    // Also verify screenshot_timeout hint mentions both lock/sleep and fullscreen occlusion (#68).
    fake.mute.add("Page.captureScreenshot");
    const prevTimeout = process.env.BB_CMD_TIMEOUT_SCREENSHOT_MS;
    process.env.BB_CMD_TIMEOUT_SCREENSHOT_MS = "150";
    try {
      const err = await refused({ action: "screenshot", tabId: tab }, "screenshot_timeout");
      assert.match(String(err.hint), /点亮屏幕/);
      assert.match(String(err.hint), /全屏窗口盖住/);
      assert.doesNotMatch(String(err.hint), /tab select/);
    } finally {
      if (prevTimeout === undefined) delete process.env.BB_CMD_TIMEOUT_SCREENSHOT_MS;
      else process.env.BB_CMD_TIMEOUT_SCREENSHOT_MS = prevTimeout;
    }
  });

  it("the tab-group extension never goes into a browser that is not ma-browser's own", async () => {
    const named = await must({ action: "tab_new", group: "my-app" });
    assert.match(String(named.groupWarning), /不往里面装标签组扩展/);
    assert.equal(named.group, undefined);
    const byDefault = await must({ action: "tab_new", group: "my-app", groupIsDefault: true });
    assert.equal(byDefault.groupWarning, undefined, "nobody asked for it, so nothing is said");
    assert.equal(fake.calls.filter((c) => c.method.startsWith("Extensions.")).length, 0);
  });

  it("an attached browser gets no extension and no group, even with its profile in the temporary directory", async () => {
    const attached = await startFakeBrowser("OTHER");
    // What the process list shows for a browser started with a throw-away profile.
    const proc = spawn(process.execPath, ["-e", "console.log(1); setInterval(() => {}, 1000)", "--", `--remote-debugging-port=${attached.port}`, `--user-data-dir=${join(home, "throw-away")}`], { stdio: ["ignore", "pipe", "ignore"] });
    await once(proc.stdout, "data");
    const { id } = await daemon.pool.attach({ host: "127.0.0.1", port: attached.port }, { persist: false });
    try {
      const r = await must({ action: "tab_new", browser: id, group: "x" });
      assert.equal(r.browser, id);
      assert.equal(r.group, undefined);
      assert.match(String(r.groupWarning), /不是 ma-browser 自己起的/);
      assert.deepEqual(attached.calls.filter((c) => c.method.startsWith("Extensions.")), []);
    } finally {
      await daemon.pool.detach(id);
      proc.kill();
      await attached.close();
    }
  });

  it("the default browser counts as managed, and gets the extension, only when it is ma-browser's own", async () => {
    const loads = () => fake.calls.filter((c) => c.method === "Extensions.loadUnpacked").length;
    const loaded = async (n: number) => { for (let i = 0; i < 100 && loads() < n; i++) await new Promise((r) => setTimeout(r, 20)); return loads(); };
    /** What `status` says about the default browser. */
    const managed = async (d: Awaited<ReturnType<typeof startDaemon>>) => {
      const res = await fetch(`http://127.0.0.1:${d.port}/status`, { headers: { Authorization: `Bearer ${TOKEN}` } });
      const { browsers } = await res.json() as { browsers: Array<{ default: boolean; managed: boolean }> };
      return browsers.find((b) => b.default)?.managed;
    };
    const dir = join(home, "browser");
    mkdirSync(dir);
    let proc: ReturnType<typeof spawn> | undefined;
    const started: Array<Awaited<ReturnType<typeof startDaemon>>> = [];
    const start = async () => { const d = await startDaemon(); started.push(d); return d; };
    try {
      // The port and the PID on record say nothing about who listens there now.
      writeFileSync(join(dir, "cdp-port"), String(fake.port));
      writeFileSync(join(dir, "browser-pid"), String(process.pid));
      const stranger = await start();
      assert.equal(await managed(stranger), false);
      assert.match(String(await stranger.pool.groupTab(USER, "x")), /不是 ma-browser 自己起的/);
      assert.equal(loads(), 0);
      const mode = await stranger.post({ action: "browser_mode", modeAction: "headed" });
      assert.deepEqual([mode.success, mode.code], [false, "unsupported"], "nor is its window switched");

      // The one that ma-browser launched.
      writeFileSync(join(dir, "debugger-url"), `ws://127.0.0.1:${fake.port}/devtools/browser/x`);
      assert.equal(await managed(await start()), true);
      assert.equal(await loaded(1), 1);

      // One that restarted itself: another debugger URL, still ma-browser's profile, whatever port is on record.
      writeFileSync(join(dir, "debugger-url"), `ws://127.0.0.1:${fake.port}/devtools/browser/before-the-restart`);
      writeFileSync(join(dir, "cdp-port"), "1");
      proc = spawn(process.execPath, ["-e", "console.log(1); setInterval(() => {}, 1000)", "--", `--remote-debugging-port=${fake.port}`, `--user-data-dir=${join(dir, "profile")}`], { stdio: ["ignore", "pipe", "ignore"] });
      await once(proc.stdout!, "data");
      assert.equal(await managed(await start()), true);
      assert.equal(await loaded(2), 2);
    } finally {
      proc?.kill();
      for (const d of started) await d.stop();
      rmSync(dir, { recursive: true });
    }
  });
});

it("a project's tab group always has the same color", () => {
  assert.equal(groupColor("my-app"), groupColor("my-app"));
  const colors = new Set(["a", "b", "c", "d", "项目", "my-app", "other", "x1", "x2", "x3"].map(groupColor));
  assert.ok(colors.size > 2);
  assert.ok(!colors.has("grey") && !colors.has("red"));
});

it("every launch problem is worded for the log and the caller", () => {
  const problems: ManagedLaunchProblem[] = [
    { kind: "disabled" }, { kind: "no_executable" }, { kind: "no_display" }, { kind: "starting" },
    { kind: "exited", exit: "exit code 1", stderr: ["Missing X server or $DISPLAY", "The platform failed to initialize."] },
    { kind: "exited", exit: "signal SIGSEGV", stderr: [] },
    { kind: "handed_over", stderr: ["Opening in existing browser session."] },
  ];
  for (const problem of problems) {
    const err = launchProblemError(problem);
    assert.equal(err.code, "cdp_unreachable", problem.kind);
    assert.deepEqual(errorInfoProblems({ error: err.message.split("; last stderr lines")[0], hint: err.hint, action: err.action }), [], problem.kind);
  }
  assert.match(launchProblemError({ kind: "no_display" }).hint, /^图形会话还没起来/);
  assert.match(launchProblemError(problems[4]).message, /exit code 1\); last stderr lines:\n {2}Missing X server or \$DISPLAY\n {2}The platform/);
});
