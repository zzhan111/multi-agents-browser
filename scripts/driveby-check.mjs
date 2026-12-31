#!/usr/bin/env node
// ma-guard: test-only — test or measurement tooling: it ends only the throwaway browsers, daemons and helpers it started itself (restart-guard.mjs)
// Drive-by check: can a web page take over the daemon? Starts an isolated
// Chromium + daemon, a "victim" site that sets a login cookie, and an attacker
// page on another port. The attacker page, opened in the driven browser, tries
// GET /ping for the token, then POST /command tab_list and eval document.cookie
// on the victim tab. Run once per attacker address space:
//   localhost  — any local dev server or page
//   private    — a LAN / intranet site (Chrome's Local Network Access allows private → loopback)
//   public+lna-off — a public site after the user clicked "Allow" (or a browser without LNA)
// Exits 1 if any scenario gets the token, the tab list or the cookie.
// Usage: CHROMIUM=/path/to/chrome node scripts/driveby-check.mjs [path/to/dist]
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { freePort } from "./lib/e2e-sessions-harness.mjs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { seedNewProfileLocalState } from "../packages/shared/src/chrome-local-state.mjs";

const dist = resolve(process.argv[2] ?? "dist");
const chromium = process.env.CHROMIUM ?? "/usr/lib/chromium/chromium";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SECRET = "sid=SECRET-SESSION";

async function scenario(name, chromeFlags) {
  const home = mkdtempSync(join(tmpdir(), "ma-driveby-"));
  const CDP = await freePort();
  const HTTP = await freePort();
  const EVIL = await freePort();
  const victim = createServer((req, res) => {
    res.setHeader("set-cookie", `${SECRET}; Path=/`);
    res.setHeader("content-type", "text/html");
    res.end("<title>victim</title>bank");
  });
  await new Promise((r) => victim.listen(0, "127.0.0.1", r));
  const victimOrigin = `http://127.0.0.1:${victim.address().port}`;
  const evil = createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(`<title>evil</title><script>
(async () => {
  const out = {};
  const d = "http://127.0.0.1:${HTTP}";
  try { out.token = (await (await fetch(d + "/ping")).json()).token ?? null; } catch (e) { out.ping = String(e); }
  const h = { "content-type": "application/json", authorization: "Bearer " + out.token, "x-bb-session": "attacker" };
  try {
    const list = await (await fetch(d + "/command", { method: "POST", headers: h, body: JSON.stringify({ id: "1", action: "tab_list" }) })).json();
    out.tabs = (list.data?.tabs ?? []).map((t) => t.url);
    const v = (list.data?.tabs ?? []).find((t) => t.url.startsWith("${victimOrigin}"));
    const ev = await (await fetch(d + "/command", { method: "POST", headers: h, body: JSON.stringify({ id: "2", action: "eval", tab: v?.tab, script: "document.cookie" }) })).json();
    out.cookie = ev.data?.result ?? null;
  } catch (e) { out.command = String(e); }
  document.title = "DONE " + JSON.stringify(out);
})();
</script>`);
  });
  await new Promise((r) => evil.listen(EVIL, "127.0.0.1", r));
  const flags = chromeFlags.map((f) => f.replace("EVIL_PORT", String(EVIL)));

  seedNewProfileLocalState(join(home, "profile"));
  const chrome = spawn(chromium, ["--headless=new", `--remote-debugging-port=${CDP}`, `--user-data-dir=${join(home, "profile")}`, "--no-first-run", "--disable-background-networking", "--disable-component-update", ...flags, "about:blank"], { stdio: "ignore" });
  const daemon = spawn(process.execPath, [join(dist, "daemon.js"), "--port", String(HTTP), "--cdp-port", String(CDP), "--strict-cdp"], { env: { ...process.env, BB_BROWSER_HOME: home }, stdio: "ignore" });
  try {
    let token;
    for (let i = 0; i < 100 && !token; i++) {
      try { token = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")).token; await fetch(`http://127.0.0.1:${HTTP}/ping`); } catch { token = undefined; await sleep(100); }
    }
    const cmd = async (body) => (await fetch(`http://127.0.0.1:${HTTP}/command`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "x-bb-session": "user" }, body: JSON.stringify({ id: "x", ...body }) })).json();
    for (let i = 0; i < 50 && !(await cmd({ action: "tab_list" })).success; i++) await sleep(200);
    await cmd({ action: "tab_new", url: victimOrigin });
    await sleep(800);
    const t = (await cmd({ action: "tab_new", url: `http://localhost:${EVIL}/` })).data.tab;
    let title = "";
    for (let i = 0; i < 60 && !title.startsWith("DONE"); i++) {
      await sleep(250);
      title = (await cmd({ action: "eval", tab: t, script: "document.title" })).data?.result ?? "";
    }
    if (!title.startsWith("DONE")) throw new Error(`${name}: attacker page never finished`);
    const out = JSON.parse(title.slice(5));
    const leaked = [
      out.token === token && "token",
      (out.tabs?.length ?? 0) > 0 && "tab list",
      typeof out.cookie === "string" && out.cookie.includes(SECRET) && "cookie",
    ].filter(Boolean);
    return { name, leaked, page: out.token ? { ...out, token: `${out.token.slice(0, 4)}…` } : out };
  } finally {
    daemon.kill();
    chrome.kill();
    victim.close();
    evil.close();
    await sleep(500);
    rmSync(home, { recursive: true, force: true });
  }
}

const scenarios = [
  ["localhost", []],
  ["private (LAN/intranet)", ["--ip-address-space-overrides=127.0.0.1:EVIL_PORT=private"]],
  ["public, LNA allowed", ["--ip-address-space-overrides=127.0.0.1:EVIL_PORT=public", "--disable-features=LocalNetworkAccessChecks"]],
];
let failed = false;
for (const [name, flags] of scenarios) {
  const r = await scenario(name, flags);
  failed ||= r.leaked.length > 0;
  console.log(`${r.leaked.length ? "FAIL" : "PASS"} ${name}: ${r.leaked.length ? `page got ${r.leaked.join(", ")}` : "page got nothing"} ${JSON.stringify(r.page)}`);
}
process.exitCode = failed ? 1 : 0;
