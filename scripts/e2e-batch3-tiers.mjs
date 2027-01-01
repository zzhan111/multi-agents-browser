#!/usr/bin/env node
// Batch 3, browser tiers (items 11 and 12). Everything here is headless. Windows
// are checked on a private X server, never on a desktop somebody uses: the gray
// one (item 15) by e2e-b3-15, the class of the orange one by e2e-b4-08.
//   gray:   `isolated start` gives a disposable browser (temp profile, no cookies,
//           random loopback port, headless by default); two run side by side;
//           `isolated stop` leaves no directory, process or port behind, and the
//           daemon's other browser is untouched.
//   orange: with the orange marker the daemon launches ma's own login browser on its
//           fixed port (19901; here MA_BROWSER_ORANGE_PORT, a port of the test's own, so
//           the real orange browser is never probed; never 0 or 19825), reports it
//           managed, keeps it across a daemon restart, and never adopts another browser.
//   #65:    a browser saved by `cdp attach` that is down when the daemon restarts
//           shows as offline, with its next retry, in status, cdp list and the
//           tray's mode data, and reconnects once it is back.
// Usage: CHROMIUM=<chrome> node scripts/e2e-batch3-tiers.mjs [dist]
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { freePort, sleep, startHarness, useOwnTmpdir, useTestGuard } from "./lib/e2e-sessions-harness.mjs";
import { seedNewProfileLocalState } from "../packages/shared/src/chrome-local-state.mjs";

const CHROMIUM = process.env.CHROMIUM ?? "/usr/lib/chromium/chromium";
useOwnTmpdir();
// Refuses and records any connection to the user's browsers' ports; the last check fails on one.
const guardLog = await useTestGuard();
const h = await startHarness();
const { cli, origin, check } = h;
const me = { BB_SESSION_ID: "tiers" };

// Other runs may share this tmpdir: only ever look at our own instances' directories.
const grayDirs = () => readdirSync(tmpdir()).filter((e) => e.startsWith("ma-browser-gray-"));
// Chromium may rewrite its process title into one space-joined string.
const cmdlineOf = (pid) => readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean).flatMap((a) => a.split(" "));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** Listening addresses for `port` (ss), e.g. ["127.0.0.1"]. */
function listeners(port) {
  const out = execFileSync("ss", ["-Hltn"], { encoding: "utf8" });
  return out.split("\n").map((l) => l.trim().split(/\s+/)[3]).filter((a) => a && a.endsWith(`:${port}`)).map((a) => a.slice(0, a.lastIndexOf(":")));
}
const loopbackOnly = (port) => {
  const addrs = listeners(port);
  assert.ok(addrs.length > 0, `nothing listens on ${port}`);
  for (const a of addrs) assert.ok(a === "127.0.0.1" || a === "[::1]", `port ${port} listens on ${a}`);
};
/** Cookies of every context in the browser at `port`, via its own CDP socket. */
async function allCookies(port) {
  const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const ws = new WebSocket(webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.once("open", r); ws.once("error", j); });
  const res = await new Promise((r) => { ws.once("message", (d) => r(JSON.parse(String(d)))); ws.send(JSON.stringify({ id: 1, method: "Storage.getCookies" })); });
  ws.close();
  return res.result.cookies;
}
/** Thread one's hint rule (scripts/e2e-b3-hints.mjs): Chinese only, each sentence once. */
function hintProblem(hint) {
  if (!/\p{Script=Han}/u.test(hint)) return "no Chinese";
  const prose = hint.replace(/(?:https?|chrome):\/\/\S+/g, " ").replace(/ma-browser(?: [-\w<>@:./=]+)*/g, " ");
  const english = prose.match(/[A-Za-z][\w.-]*(?:[ ,;:]+[A-Za-z][\w.-]*){2,}/);
  if (english) return `English prose "${english[0]}"`;
  const sentences = hint.split(/[。；！？\n]/).map((x) => x.trim()).filter(Boolean);
  const repeated = sentences.find((x, i) => sentences.indexOf(x) !== i);
  return repeated ? `repeated "${repeated}"` : null;
}

// The fixture page sets a cookie, so a profile that shares state would show it.
await h.run(async () => {
  await check("gray: isolated start is headless, temp profile, random loopback port, no cookies", async () => {
    await cli(me, ["open", `${origin}/set-cookie`]);
    await cli(me, ["eval", "document.cookie = 'tier=orange; path=/; max-age=3600'"]);
    assert.ok((await allCookies(h.cdpPort)).some((c) => c.name === "tier"), "control: the main browser holds the cookie");

    const a = await cli(me, ["isolated", "start"]);
    const port = a.data.isolated.port;
    assert.equal(a.data.isolated.headed, false);
    assert.notEqual(port, 19825);
    assert.notEqual(port, h.cdpPort);
    assert.ok(a.data.isolated.dir.includes("ma-browser-gray-") && existsSync(a.data.isolated.dir));
    assert.ok(grayDirs().includes(a.data.isolated.dir.split("/").pop()));
    loopbackOnly(port);
    const isoPid = JSON.parse(readFileSync(join(a.data.isolated.dir, "owner.json"), "utf8")).pid;
    assert.ok(cmdlineOf(isoPid).includes("--headless=new"), "headless by default");
    assert.deepEqual(await allCookies(port), [], "a fresh instance has no cookies");

    const opened = await cli(me, ["open", `${origin}/set-cookie`, "--browser", a.data.browser]);
    assert.equal(opened.data.browser, a.data.browser);
    assert.equal((await cli(me, ["eval", "document.cookie", "--tab", opened.data.tab])).data.result, "", "the main browser's cookie is not here");
    const shot = join(h.home, "gray.png");
    await cli(me, ["screenshot", shot, "--tab", opened.data.tab]);
    assert.ok(readFileSync(shot).subarray(1, 4).toString() === "PNG");

    await cli(me, ["isolated", "stop", a.data.browser]);
    await sleep(300);
    assert.ok(!existsSync(a.data.isolated.dir), "temp profile removed");
    assert.ok(!grayDirs().includes(a.data.isolated.dir.split("/").pop()));
    assert.deepEqual(listeners(port), [], "port closed");
    const st = await h.status();
    assert.ok(!st.browsers.some((b) => b.id === a.data.browser), "no longer listed");
    assert.ok(!st.tabs.some((t) => t.browser === a.data.browser), "its tabs are gone");
    console.log(`  gray instance on 127.0.0.1:${port}: no cookies, screenshot ok, removed on stop`);
  });

  await check("gray: two instances run side by side and stopping one leaves the other and the main browser alone", async () => {
    const mainTabs = (await cli(me, ["tab", "list"])).data.tabs.filter((t) => t.browser === String(h.cdpPort)).map((t) => t.tab);
    const [a, b] = await Promise.all([cli(me, ["isolated", "start"]), cli(me, ["isolated", "start"])]);
    assert.notEqual(a.data.isolated.port, b.data.isolated.port);
    assert.notEqual(a.data.isolated.dir, b.data.isolated.dir);
    const ta = (await cli(me, ["open", `${origin}/a`, "--browser", a.data.browser])).data.tab;
    const tb = (await cli(me, ["open", `${origin}/b`, "--browser", b.data.browser])).data.tab;
    await cli(me, ["eval", "localStorage.x = 'a'", "--tab", ta]);
    assert.equal((await cli(me, ["eval", "localStorage.x ?? null", "--tab", tb])).data.result, null, "storage is not shared");
    const pidA = JSON.parse(readFileSync(join(a.data.isolated.dir, "owner.json"), "utf8")).pid;
    await cli(me, ["isolated", "stop", a.data.browser]);
    await sleep(300);
    assert.ok(!alive(pidA), "process ended");
    assert.equal((await cli(me, ["get", "title", "--tab", tb])).data.value, "/b", "the other instance still works");
    await cli(me, ["isolated", "stop", b.data.browser]);
    const after = (await cli(me, ["tab", "list"])).data.tabs.filter((t) => t.browser === String(h.cdpPort)).map((t) => t.tab);
    for (const t of mainTabs) assert.ok(after.includes(t), `main browser tab ${t} untouched`);
    const err = await cli(me, ["isolated", "stop", String(h.cdpPort)], { allowFailure: true });
    assert.equal(err.success, false, "isolated stop refuses a browser it did not start");
    assert.equal(err.code, "not_isolated", JSON.stringify(err));
    const ro = await cli({ ...me, BB_SESSION_SCOPE: "read-only" }, ["isolated", "start"], { allowFailure: true });
    assert.equal(ro.success, false, "a read-only session cannot start an isolated browser");
    const bad = await cli(me, ["isolated"], { allowFailure: true });
    for (const [name, e] of [["not isolated", err], ["read-only", ro], ["usage", bad]]) {
      assert.ok(e.hint, `${name}: has a hint`);
      assert.equal(hintProblem(e.hint), null, `${name}: ${e.hint}`);
      assert.doesNotMatch(e.error, /\p{Script=Han}/u, `${name}: the error is English`);
      assert.ok(!e.error.includes(e.hint), `${name}: the hint is not repeated in the error`);
    }
    assert.equal(bad.action, "ma-browser isolated start");
  });

  await check("gray: a daemon that dies leaves nothing behind once the next daemon starts", async () => {
    const a = await cli(me, ["isolated", "start"]);
    const pid = JSON.parse(readFileSync(join(a.data.isolated.dir, "owner.json"), "utf8")).pid;
    const daemonPid = JSON.parse(readFileSync(join(h.home, "daemon.json"), "utf8")).pid;
    process.kill(daemonPid, "SIGKILL");
    await sleep(500);
    await h.startDaemon();
    await sleep(500);
    assert.ok(!existsSync(a.data.isolated.dir), "leftover temp profile swept");
    assert.ok(!alive(pid), "leftover browser stopped");
  });

  await check("orange: the daemon launches ma's own browser on its fixed port (never 0), managed, kept across restart, never adopting another", async () => {
    const home = mkdtempSync(join(tmpdir(), "ma-e2e-orange-"));
    const httpPort = await freePort();
    const decoyPort = await freePort();
    const orangePort = await freePort();
    mkdirSync(join(home, "browser"), { recursive: true });
    writeFileSync(join(home, "browser", "orange"), "");
    mkdirSync(join(home, "state"), { recursive: true });
    writeFileSync(join(home, "state", "attached-browsers.json"), JSON.stringify([{ host: "127.0.0.1", port: decoyPort }]));
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !["MA_BROWSER_NO_LAUNCH", "BB_BROWSER_CDP_URL", "BB_BROWSER_CDP_URLS", "BB_SESSION_ID"].includes(k)));
    Object.assign(env, {
      BB_BROWSER_HOME: home,
      MA_BROWSER_EXECUTABLE: CHROMIUM,
      // The orange tier's fixed port, but this test's own: 19901 is the real orange browser.
      MA_BROWSER_ORANGE_PORT: String(orangePort),
      // A decoy debuggable browser saved as attached by an earlier run: orange
      // must not restore it. (BB_CDP_DISCOVERY=all is not used here: its scan
      // always includes 19825, which would reach the user's Work browser.)
      MA_BROWSER_HEADLESS: "1",
    });
    let decoy = null;
    const run = (args) => new Promise((r, j) => execFile(process.execPath, [join(h.dist, "cli.js"), ...args, "--json"], { env, timeout: 60000 }, (e, so) => { try { r(JSON.parse(so)); } catch { j(new Error(`${args.join(" ")}: ${so || e?.message}`)); } }));
    let daemon;
    const startDaemon = async () => {
      daemon = spawn(process.execPath, [join(h.dist, "daemon.js"), "--port", String(httpPort)], { env, stdio: "ignore" });
      for (let i = 0; i < 150; i++) {
        try {
          const { token } = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8"));
          const st = await (await fetch(`http://127.0.0.1:${httpPort}/status`, { headers: { authorization: `Bearer ${token}` } })).json();
          if (st.cdpConnected) return;
        } catch {}
        await sleep(200);
      }
      throw new Error("orange daemon did not connect");
    };
    try {
      seedNewProfileLocalState(join(home, "decoy"));
      decoy = spawn(CHROMIUM, ["--headless=new", `--remote-debugging-port=${decoyPort}`, `--user-data-dir=${join(home, "decoy")}`, "--no-first-run", "--disable-background-networking", "--disable-component-update", "about:blank"], { stdio: "ignore" });
      for (let i = 0; i < 100; i++) { try { await fetch(`http://127.0.0.1:${decoyPort}/json/version`); break; } catch { await sleep(100); } }
      await startDaemon();
      const st = await run(["status"]);
      const main = st.browsers.find((b) => b.default);
      assert.equal(main.managed, true, JSON.stringify(st.browsers));
      const port = Number(readFileSync(join(home, "browser", "cdp-port"), "utf8"));
      assert.equal(main.id, String(port));
      assert.notEqual(port, 19825);
      assert.notEqual(port, decoyPort, "the decoy was not adopted");
      await sleep(4000); // auto-attach runs after the default browser is up
      const later = await run(["status"]);
      assert.ok(!later.browsers.some((b) => b.id === String(decoyPort)), `the decoy is not attached at all: ${JSON.stringify(later.browsers)}`);
      loopbackOnly(port);
      const profile = join(home, "browser", "profile");
      assert.equal(statSync(profile).mode & 0o777, 0o700, "profile is private");
      const pid = Number(readFileSync(join(home, "browser", "browser-pid"), "utf8"));
      const cmdline = cmdlineOf(pid);
      assert.ok(cmdline.includes(`--user-data-dir=${profile}`), "runs on ma's profile");
      // The fixed port (or the next free odd one after it), never 0: port 0 sets navigator.webdriver.
      assert.ok(port === orangePort || (port > orangePort && port % 2 === 1), `fixed orange port ${orangePort}, got ${port}`);
      assert.ok(cmdline.includes(`--remote-debugging-port=${port}`), cmdline);
      assert.ok(!/--remote-debugging-port=0\b|--remote-debugging-pipe|--enable-automation/.test(cmdline), cmdline);
      console.log(`  orange browser pid ${pid} on 127.0.0.1:${port}, profile ${profile}`);

      // Restart: the same browser is found again and still reported managed.
      daemon.kill("SIGTERM");
      await new Promise((r) => daemon.once("exit", r));
      await startDaemon();
      const st2 = await run(["status"]);
      const main2 = st2.browsers.find((b) => b.default);
      assert.equal(main2.id, String(port), "same browser after a daemon restart");
      assert.equal(main2.managed, true);
      assert.ok(alive(pid));
    } finally {
      if (daemon) { daemon.kill("SIGTERM"); await new Promise((r) => (daemon.exitCode !== null ? r() : daemon.once("exit", r))); }
      const pid = Number(readFileSync(join(home, "browser", "browser-pid"), "utf8").trim() || 0);
      // Close it the way a user would.
      try {
        const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${readFileSync(join(home, "browser", "cdp-port"), "utf8").trim()}/json/version`)).json();
        const ws = new WebSocket(webSocketDebuggerUrl);
        await new Promise((r, j) => { ws.once("open", r); ws.once("error", j); });
        ws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
        for (let i = 0; i < 50 && pid && alive(pid); i++) await sleep(100);
      } catch {}
      if (pid && alive(pid)) { try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch {} } }
      if (decoy) { decoy.kill(); await new Promise((r) => (decoy.exitCode !== null || decoy.signalCode !== null ? r() : decoy.once("exit", r))); }
      for (let i = 0; i < 50 && pid && alive(pid); i++) await sleep(100);
      // Helpers (crashpad, GPU) leave the group a moment after the browser.
      if (pid) { try { process.kill(-pid, "SIGKILL"); } catch {} }
      await sleep(300);
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });

  await check("#65: a saved browser that is offline after a daemon restart is listed with its next retry, then reconnects", async () => {
    const home = mkdtempSync(join(tmpdir(), "ma-e2e-offline-"));
    const [httpPort, mainPort, xPort] = [await freePort(), await freePort(), await freePort()];
    const X = String(xPort);
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !["BB_BROWSER_CDP_URL", "BB_BROWSER_CDP_URLS", "BB_CDP_DISCOVERY", "BB_SESSION_ID"].includes(k)));
    // `cdp list` probes only this case's two browsers, never the user's (19901 on omega).
    Object.assign(env, { BB_BROWSER_HOME: home, MA_BROWSER_NO_LAUNCH: "1", BB_CDP_ONLY_PORTS: `${mainPort},${xPort}` });
    const exec = (args) => new Promise((r) => execFile(process.execPath, [join(h.dist, "cli.js"), ...args], { env, timeout: 60000 }, (_e, so) => r(so)));
    const run = async (args) => { const so = await exec([...args, "--json"]); try { return JSON.parse(so); } catch { throw new Error(`${args.join(" ")}: ${so}`); } };
    const chrome = (port) => {
      seedNewProfileLocalState(join(home, `p${port}`));
      return spawn(CHROMIUM, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${join(home, `p${port}`)}`, "--no-first-run", "--disable-background-networking", "--disable-component-update", "about:blank"], { stdio: "ignore" });
    };
    const up = async (port) => { for (let i = 0; i < 100; i++) { try { await fetch(`http://127.0.0.1:${port}/json/version`); return; } catch { await sleep(100); } } throw new Error(`no CDP on ${port}`); };
    const exited = (p) => new Promise((r) => (p.exitCode !== null || p.signalCode !== null ? r() : (p.once("exit", r), p.kill())));
    let daemon, main, x;
    // Not --strict-cdp: only a normal daemon restores the browsers saved by `cdp attach`.
    const startDaemon = async () => {
      rmSync(join(home, "daemon.json"), { force: true });
      daemon = spawn(process.execPath, [join(h.dist, "daemon.js"), "--port", String(httpPort), "--cdp-port", String(mainPort)], { env, stdio: "ignore" });
      for (let i = 0; i < 150; i++) { try { if ((await run(["status"])).cdpConnected) return; } catch {} await sleep(200); }
      throw new Error("daemon did not connect");
    };
    try {
      main = chrome(mainPort); x = chrome(xPort);
      await Promise.all([up(mainPort), up(xPort)]);
      await startDaemon();
      assert.deepEqual((await run(["cdp", "attach", X])).data.attached, [X]);
      await exited(daemon);
      await exited(x);
      await startDaemon();
      await sleep(500); // the one restore try fails, a retry is scheduled
      const row = (await run(["status"])).browsers.find((b) => b.id === X);
      assert.deepEqual([row?.offline, row?.connected], [true, false], JSON.stringify(row));
      assert.ok(Date.parse(row.nextRetryAt) > Date.now() - 5000, `nextRetryAt ${row.nextRetryAt}`);
      assert.ok(row.lastError, "the reason of the last failed try is shown");
      assert.equal((await run(["cdp", "list"])).data.browsers.find((b) => b.id === X)?.offline, true, "cdp list --json");
      assert.match(await exec(["cdp", "list"]), new RegExp(`${X}\\s+\\[已接管·离线，\\d\\d:\\d\\d:\\d\\d 重试\\]`), "cdp list text");
      assert.match(await exec(["status"]), new RegExp(`${X}\\s+offline, next retry \\d\\d:\\d\\d:\\d\\d`), "status text");
      const trayRow = (await run(["mode", "status"])).browsers.find((b) => b.id === X);
      assert.deepEqual([trayRow?.offline, trayRow?.canToggle], [true, false], `tray data: ${JSON.stringify(trayRow)}`);
      assert.match(trayRow.readonlyReason, /^离线，\d\d:\d\d:\d\d 重试$/);

      x = chrome(xPort);
      await up(xPort);
      let back;
      for (let i = 0; i < 80 && !(back = (await run(["status"])).browsers.filter((b) => b.id === X))[0]?.connected; i++) await sleep(250);
      assert.deepEqual(back.map((b) => [b.connected, b.offline]), [[true, undefined]], "back online, listed once");
      assert.equal((await run(["cdp", "detach", X])).data.detached, X);
      assert.ok(!(await run(["status"])).browsers.some((b) => b.id === X), "gone after detach");
    } finally {
      for (const p of [daemon, x, main]) if (p) await exited(p);
      await sleep(300);
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });
  await check("no process of this run connected to the user's browsers' ports (scripts/lib/test-guard.mjs)", async () => {
    const { violations } = guardLog();
    assert.deepEqual(violations, [], `${violations.length} refused`);
  });
});
