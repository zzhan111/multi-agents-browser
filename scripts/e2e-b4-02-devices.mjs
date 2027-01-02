#!/usr/bin/env node
// Batch 4 item 2: `viewport devices` lists the presets, each one gives the tab
// exactly the values SKILL.md documents (size, DPR, mobile, touch, user agent),
// and an unknown name is refused with the names that exist. CLI and MCP.
// Usage: CHROMIUM=<chrome> [E2E_HEADED=1] node scripts/e2e-b4-02-devices.mjs [dist]
import { readFileSync } from "node:fs";
import { assert, runBatch4 } from "./lib/e2e-batch4.mjs";
import { useOwnNamespaces } from "./lib/own-namespaces.mjs";

await useOwnNamespaces();

/** The table in SKILL.md: | `name` | 390x844 | 3 | iPhone ... | */
const documented = [...readFileSync(new URL("../skills/ma-browser/SKILL.md", import.meta.url), "utf8")
  .matchAll(/^\| `([\w-]+)` \| (\d+)x(\d+) \| ([\d.]+) \| ([^|]+?) \|$/gm)]
  .map(([, device, width, height, dpr, ua]) => ({ device, width: Number(width), height: Number(height), dpr: Number(dpr), ua }));

await runBatch4(async (h) => {
  assert.ok(documented.length >= 5, "SKILL.md documents the presets");
  for (const s of await h.surfaces("dev")) {
    await h.check(`item 2 (${s.name}): every preset gives the documented values; an unknown name lists the presets`, async () => {
      const { tab, tabId } = await s.call("open", { url: `${h.origin}/page` });
      const { devices } = await s.call("viewport", { command: "devices" });
      assert.deepEqual(devices.map((d) => d.device).sort(), documented.map((d) => d.device).sort(), "the list is the documented one");
      for (const d of documented) {
        await s.call("viewport", { tab, device: d.device });
        const v = await h.spy.view(tabId);
        assert.deepEqual([v.innerWidth, v.innerHeight, v.dpr], [d.width, d.height, d.dpr], d.device);
        assert.ok(v.touch > 0 && v.coarse, `${d.device}: touch`);
        // Shown in SKILL.md with the version numbers left out.
        for (const part of d.ua.split("…")) assert.ok(v.ua.includes(part.trim()), `${d.device}: "${part.trim()}" in ${v.ua}`);
        assert.equal(v.ua, devices.find((x) => x.device === d.device).userAgent);
        if (/Android/.test(v.ua)) assert.equal(v.uaMobile, true, `${d.device}: client hints say mobile`);
        // The server sees the phone's user agent as well.
        await s.call("open", { tab, url: `${h.origin}/ua-${s.name}-${d.device}` });
        assert.equal(h.requests.find((r) => r.path === `/ua-${s.name}-${d.device}`).ua, v.ua);
        if (s.name === "CLI") console.log(`  ${d.device}: ${v.innerWidth}x${v.innerHeight} @${v.dpr} touch ${v.touch} ${v.platform}; ${v.ua}`);
      }
      const bad = await s.try("viewport", { tab, device: "iphone-99" });
      assert.equal(bad.success, false);
      assert.equal(bad.code, "unknown_device");
      for (const d of documented) assert.ok(bad.error.includes(d.device) && bad.hint.includes(d.device), `names ${d.device}: ${bad.error}`);
      assert.equal((await h.spy.view(tabId)).innerWidth, documented.at(-1).width, "a refused name changes nothing");
      console.log(`  ${s.name}: unknown name -> ${bad.error}`);
      await s.call("close", { tab });
    });
  }
});
