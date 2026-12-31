// ma-guard: test-only — test or measurement tooling: it ends only the throwaway browsers, daemons and helpers it started itself (restart-guard.mjs)
// Batch 2 item 13: every error carries error, hint and action; a lost CDP
// connection is reported as disconnected (not a wedged tab) and Linux is never
// sent to the Windows tray.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cliText, mcpClient } from "./lib/helpers.mjs";
import { seedNewProfileLocalState } from "../../packages/shared/src/chrome-local-state.mjs";

const hasShape = (r) => typeof r.error === "string" && r.error && typeof r.hint === "string" && r.hint && typeof r.action === "string";

export default async function (ctx) {
  const { check, cli, sleep, freePort } = ctx;

  await check("item 13: common errors carry error, hint and action (CLI and MCP)", async () => {
    const tab = (await cli("item13", ["open", ctx.origin + "/form"])).data.tab;
    await ctx.sleep(300);
    const failures = {
      badTab: await cli("item13", ["eval", "1", "--tab", "zzzz"], { allowFailure: true }),
      unknownRef: await cli("item13", ["click", "999", "--tab", tab], { allowFailure: true }),
      route: await cli("item13", ["network", "route", "*x*", "--tab", tab], { allowFailure: true }),
      evalThrows: await cli("item13", ["eval", "throw new Error('boom')", "--tab", tab], { allowFailure: true }),
    };
    for (const [name, r] of Object.entries(failures)) {
      assert.equal(r.success, false, name);
      assert.ok(hasShape(r), `${name} has error/hint/action: ${JSON.stringify(r)}`);
    }
    assert.equal(failures.badTab.code, "tab_not_found");
    assert.equal(failures.unknownRef.code, "unknown_ref");
    const text = await cliText(ctx, "item13", ["eval", "1", "--tab", "zzzz"]);
    assert.match(text.stderr, /提示：/);
    assert.match(text.stderr, /下一步：ma-browser tab list/);
    // Commands that throw (network, console, errors, trace) print one set of hints, not two.
    for (const args of [["console"], ["errors"], ["network", "requests"], ["trace", "status"], ["network", "route", "*x*"]]) {
      const r = await cliText(ctx, "item13", [...args, "--tab", args[1] === "route" ? tab : "zzzz"]);
      assert.equal((r.stderr.match(/提示：/g) ?? []).length, 1, `${args.join(" ")}: ${r.stderr}`);
      assert.equal((r.stderr.match(/下一步：/g) ?? []).length, 1, `${args.join(" ")}: ${r.stderr}`);
    }
    // Usage mistakes and unknown commands answer in JSON under --json.
    for (const args of [["click"], ["open"], ["not-a-command"]]) {
      const r = await cliText(ctx, "item13", [...args, "--json"]);
      assert.notEqual(r.code, 0);
      const json = JSON.parse(r.stdout);
      assert.ok(hasShape(json) && json.success === false, `${args[0]} --json: ${r.stdout}`);
    }
    // site run keeps the daemon's hint and action instead of a generic login hint.
    const site = await cli("item13", ["--browser", "99999", "site", "run", "e2e/whoami", "x"], { allowFailure: true });
    assert.ok(hasShape(site), JSON.stringify(site));
    assert.match(site.error, /Browser not attached: 99999/);
    assert.doesNotMatch(site.hint, /logged in/);
    const mcp = await mcpClient(ctx, "item13-mcp");
    try {
      const r = await mcp.call("browser_snapshot", { tab: "zzzz" });
      assert.equal(r.isError, true);
      assert.ok(hasShape(JSON.parse(r.text)), r.text);
    } finally {
      await mcp.close();
    }
    await cli("item13", ["tab", "close", "--id", tab]);
  });

  await check("item 13: CDP disconnect is reported as disconnected, with no Windows tray advice on Linux", async () => {
    // Own browser + daemon, so killing the browser leaves the shared e2e setup alone.
    const home = mkdtempSync(join(tmpdir(), "ma-e2e-13-"));
    const cdpPort = await freePort();
    const httpPort = await freePort();
    seedNewProfileLocalState(join(home, "profile"));
    const chrome = spawn(process.env.CHROMIUM ?? "/usr/lib/chromium/chromium", ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${join(home, "profile")}`, "--no-first-run", "--disable-background-networking", "--disable-component-update", "about:blank"], { stdio: "ignore" });
    const daemon = spawn(process.execPath, [join(ctx.dist, "daemon.js"), "--port", String(httpPort), "--cdp-port", String(cdpPort), "--strict-cdp"], { env: { ...process.env, BB_BROWSER_HOME: home, MA_BROWSER_NO_LAUNCH: "1" }, stdio: "ignore" });
    const run = (args) => cli("item13-cdp", args, { allowFailure: true, homeDir: home });
    try {
      for (let i = 0; i < 100; i++) {
        try {
          const { token } = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8"));
          if ((await (await fetch(`http://127.0.0.1:${httpPort}/status`, { headers: { authorization: `Bearer ${token}` } })).json()).cdpConnected) break;
        } catch { /* not up yet */ }
        await sleep(200);
      }
      const env = (args) => cliText({ ...ctx, home, CDP_PORT: cdpPort }, "item13-cdp", args);
      // A fresh session has no current tab (item 10); give it one so later tab-less commands reach CDP.
      const opened = await run(["open", ctx.origin + "/form"]);
      assert.equal(opened.success, true, `connected before the kill (open): ${JSON.stringify(opened)}`);
      const first = await run(["eval", "1"]);
      assert.equal(first.success, true, `connected before the kill (eval): ${JSON.stringify(first)}`);
      chrome.kill("SIGKILL");
      await sleep(500);
      const r = await run(["eval", "1"]);
      assert.equal(r.success, false);
      assert.ok(hasShape(r), JSON.stringify(r));
      assert.equal(r.code, "cdp_disconnected");
      const all = JSON.stringify(r) + (await env(["eval", "1"])).stderr;
      assert.match(all, /not connected|disconnected|断开/i);
      assert.doesNotMatch(all, /wedged|Do NOT restart|标签卡住/i, "not blamed on a stuck tab");
      if (process.platform !== "win32") assert.doesNotMatch(all, /Windows|托盘|tray/i, "no tray advice off Windows");
      const status = await run(["status"]);
      if (process.platform !== "win32") assert.doesNotMatch(JSON.stringify(status.health ?? {}), /Windows|tray/i);
    } finally {
      chrome.kill("SIGKILL");
      daemon.kill();
      await sleep(300);
      rmSync(home, { recursive: true, force: true });
    }
  });
}
