#!/usr/bin/env node
// Batch 4 item 8: `open --group <name>` puts tabs into a named tab group: the
// same name reuses the group, another name gets its own; without --group the
// name is the git repository's (or the folder's) the caller runs in; a group
// goes away with its last tab. CLI and MCP.
// E2E_WINDOW_SHOT=<file> with E2E_HEADED=1 keeps a picture of the whole window.
// Usage: CHROMIUM=<chrome> [E2E_HEADED=1] node scripts/e2e-b4-08-groups.mjs [dist]
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { HEADED, HYPR, assert, hypr, runBatch4, sleep, xdo } from "./lib/e2e-batch4.mjs";

await runBatch4(async (h) => {
  // A repository (seen from a folder inside it) and a plain folder.
  const repo = h.dir("my-repo");
  execFileSync("git", ["init", "-q", repo]);
  const inside = join(repo, "packages", "web");
  mkdirSync(inside, { recursive: true });
  const plain = h.dir("plain-folder");
  const names = async () => Object.fromEntries((await h.spy.groups()).map((g) => [g.title, g.tabs.length]));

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
      assert.equal(await h.spy.active(), front, "grouping does not bring a tab forward");
      if (HEADED && process.env.E2E_WINDOW_SHOT && kind === "CLI") {
        await sleep(500);
        if (HYPR) {
          const win = JSON.parse(hypr("clients", "-j")).find((w) => w.class === h.windowClass);
          execFileSync("grim", ["-g", `${win.at[0]},${win.at[1]} ${win.size[0]}x${win.size[1]}`, process.env.E2E_WINDOW_SHOT]);
        } else {
          execFileSync("import", ["-window", xdo("search", "--onlyvisible", "--class", h.windowClass).split("\n")[0], process.env.E2E_WINDOW_SHOT]);
        }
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
}, {});
