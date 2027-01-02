#!/usr/bin/env node
// Batch 4 item 8: `open --group <name>` puts tabs into a named tab group: the
// same name reuses the group, another name gets its own; without --group the
// name is the git repository's (or the folder's) the caller runs in; a group
// goes away with its last tab. Only in browsers the daemon started, the managed
// one and an isolated one: an attached browser gets no extension and no group,
// wherever its profile is. Batch 8 item 6: --no-group / noGroup groups nothing.
// CLI and MCP.
// E2E_WINDOW_SHOT=<file> with E2E_HEADED=1 keeps a picture of the whole window.
// Usage: CHROMIUM=<chrome> [E2E_HEADED=1] node scripts/e2e-b4-08-groups.mjs [dist]
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freePort } from "./lib/e2e-sessions-harness.mjs";
import { HEADED, assert, connectSpy, runBatch4, sleep, xdo } from "./lib/e2e-batch4.mjs";
import { useOwnNamespaces } from "./lib/own-namespaces.mjs";

await useOwnNamespaces();

const EXTENSION = "ma-browser tab groups";

await runBatch4(async (h) => {
  // A repository (seen from a folder inside it) and a plain folder.
  const repo = h.dir("my-repo");
  execFileSync("git", ["init", "-q", repo]);
  const inside = join(repo, "packages", "web");
  mkdirSync(inside, { recursive: true });
  const plain = h.dir("plain-folder");
  const names = async () => Object.fromEntries((await h.spy.groups()).map((g) => [g.title, g.tabs.length]));

  if (HEADED) {
    await h.check("batch 3 item 12: the window of ma's own browser has the class ma-browser-orange", async () => {
      const wins = xdo("search", "--onlyvisible", "--class", "^ma-browser-orange$").split("\n").filter(Boolean);
      const pid = readFileSync(join(h.home, "browser", "browser-pid"), "utf8").trim();
      assert.ok(wins.some((w) => xdo("getwindowpid", w) === pid), `one of the windows ${wins.join(", ")} belongs to browser process ${pid}`);
    });
  }

  for (const kind of ["CLI", "MCP"]) {
    await h.check(`item 8 (${kind}): groups by name, by repository, by folder, and gone with the last tab`, async () => {
      const s = await h.surface(kind, `grp-${kind}`, inside);
      const p = kind === "CLI" ? s : await h.surface(kind, `grp-plain-${kind}`, plain);
      const front = await h.spy.active();
      const url = (n) => `${h.origin}/${kind}-${n}`;
      const a = await s.call("open", { url: url("a"), group: "my-app" });
      const b = await s.call("open", { url: url("b"), group: "my-app" });
      const c = await s.call("open", { url: url("c"), group: "other" });
      const d = await s.call("open", { url: url("d") });
      const e = await p.call("open", { url: url("e") }, { cwd: plain });
      const f = await s.call("tab_new", { url: url("f") });
      assert.deepEqual([a, b, c, d, e, f].map((r) => r.group), ["my-app", "my-app", "other", "my-repo", "plain-folder", "my-repo"], "each response names the group");
      const groups = await names();
      assert.deepEqual(groups, { "my-app": 2, other: 1, "my-repo": 2, "plain-folder": 1 });
      // Batch 8 item 6: --no-group (MCP noGroup) puts the tab in no group, default group included.
      const loose = [await s.call("open", { url: url("g"), noGroup: true }), await s.call("tab_new", { url: url("h"), noGroup: true })];
      assert.deepEqual(loose.map((r) => r.group), [undefined, undefined], "no group is named");
      assert.deepEqual(await names(), groups, "and none was joined or made");
      for (const r of loose) await s.call("close", { tab: r.tab });
      assert.equal(await h.spy.active(), front, "grouping does not bring a tab forward");
      if (HEADED && process.env.E2E_WINDOW_SHOT && kind === "CLI") {
        await sleep(500);
        execFileSync("import", ["-window", xdo("search", "--onlyvisible", "--class", h.windowClass).split("\n")[0], process.env.E2E_WINDOW_SHOT]);
      }
      // A tab opened by a grouped page joins its group, as it would in the browser.
      const links = await s.call("open", { url: `${h.origin}/links`, group: "my-app" });
      const clicked = await s.call("click", { tab: links.tab, selector: "#blank", name: "Blank link" });
      assert.equal(clicked.openedTabs?.length, 1, JSON.stringify(clicked));
      for (let i = 0; i < 30 && (await names())["my-app"] !== 4; i++) await sleep(100);
      assert.equal((await names())["my-app"], 4);

      const seen = [];
      for (const t of [a.tab, b.tab, links.tab, clicked.openedTabs[0].tab]) {
        await s.call("close", { tab: t });
        await sleep(100);
        seen.push((await names())["my-app"] ?? 0);
      }
      assert.deepEqual(seen, [3, 2, 1, 0], "the group shrinks and goes away with its last tab");
      for (const t of [c, d, e, f]) await s.call("close", { tab: t.tab });
      await sleep(200);
      assert.deepEqual(await names(), {}, "no group is left");
      console.log(`  ${kind}: ${JSON.stringify(groups)}; my-app while its tabs close: ${seen.join(", ")}`);
    });
  }

  const [cli, mcp] = await h.surfaces("grp-other");
  await h.check("item 8: an isolated browser has groups as well", async () => {
    assert.ok((await h.spy.extensions()).includes(EXTENSION), "control: the extension is in the managed browser");
    const { browser, isolated } = await cli.raw(["isolated", "start"]);
    const spy = await connectSpy(isolated.port);
    try {
      for (const s of [cli, mcp]) {
        const r = await s.call("open", { url: `${h.origin}/${s.name}-iso`, browser, group: "iso" });
        assert.deepEqual([r.browser, r.group, r.groupWarning], [browser, "iso", undefined]);
      }
      assert.deepEqual((await spy.groups()).map((g) => [g.title, g.tabs.length]), [["iso", 2]]);
      assert.ok((await spy.extensions()).includes(EXTENSION));
    } finally {
      spy.close();
      await cli.raw(["isolated", "stop", browser]);
    }
  });

  await h.check("item 8: an attached browser gets no extension and no group, even with its profile in the temporary directory", async () => {
    const port = await freePort();
    const profile = join(h.home, "somebody-elses-profile");
    assert.ok(profile.startsWith(join(tmpdir(), "/")));
    const proc = await h.startBrowser(port, profile, { window: false });
    const spy = await connectSpy(port);
    const browser = String(port);
    try {
      const before = await spy.extensions();
      await cli.raw(["cdp", "attach", browser]);
      for (const s of [cli, mcp]) {
        for (const tool of ["open", "tab_new"]) {
          const r = await s.call(tool, { url: `${h.origin}/${s.name}-${tool}`, browser, group: "x" });
          assert.deepEqual([r.browser, r.group], [browser, undefined], JSON.stringify(r));
          assert.match(r.groupWarning, /不是 ma-browser 自己起的/);
          const shown = async () => (await spy.pages()).some((t) => t.url.endsWith(`/${s.name}-${tool}`));
          for (let i = 0; i < 30 && !(await shown()); i++) await sleep(100);
          assert.ok(await shown(), "the page opened all the same");
          console.log(`  ${s.name} ${tool} group "x" in attached browser ${browser}: group ${r.group}, groupWarning "${r.groupWarning}"`);
        }
        const byDefault = await s.call("open", { url: `${h.origin}/${s.name}-default`, browser });
        assert.deepEqual([byDefault.group, byDefault.groupWarning], [undefined, undefined], "nobody asked for a group, so nothing is said");
      }
      const after = await spy.extensions();
      console.log(`  extensions in the attached browser (profile ${profile}): ${JSON.stringify(after)}`);
      assert.deepEqual(after, before);
      assert.ok(!after.includes(EXTENSION));
      assert.deepEqual((await spy.send("Target.getTargets")).targetInfos.filter((t) => /^chrome-extension:.*\/sw\.js$/.test(t.url)), []);
      await cli.raw(["cdp", "detach", browser]);
    } finally {
      spy.close();
      await h.stopped(proc);
    }
  });
}, { ownBrowser: true });
