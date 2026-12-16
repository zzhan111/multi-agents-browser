// Batch 2 item 12: MCP snapshot defaults to the compact interactive view under a
// size cap; CLI -i -c applies both flags.
import assert from "node:assert/strict";
import { mcpClient, servePages } from "./lib/helpers.mjs";

// A Wikipedia-sized page: ~2500 links inside long prose (full tree several hundred KB).
const para = (i) => `<p>${"Python is a high-level, general-purpose programming language. ".repeat(6)}${Array.from({ length: 25 }, (_, j) => `<a href="/wiki/T${i}_${j}">Topic ${i}.${j} reference link</a>`).join(" ")}</p>`;
const bigPage = `<title>big</title><main>${Array.from({ length: 100 }, (_, i) => `<h2>Section ${i}</h2><div><div><span></span></div></div>${para(i)}<span onclick="1">x</span>`).join("")}</main>`;

export default async function (ctx) {
  const { check, cli } = ctx;
  const pages = await servePages({ "/big": bigPage });
  try {
    await check("item 12: MCP snapshot defaults to interactive+compact under 40KB; CLI -i -c applies both", async () => {
      const tab = (await cli("item12", ["open", `${pages.origin}/big`])).data.tab;
      await ctx.sleep(500);
      const size = async (...flags) => (await cli("item12", ["snapshot", ...flags, "--tab", tab])).data.snapshotData.snapshot.length;
      const [full, i, ic] = [await size(), await size("-i"), await size("-i", "-c")];
      assert.ok(full > 150_000, `fixture is large (${full})`);
      assert.ok(ic < i, `-c shrinks -i output (${ic} < ${i})`);
      const icText = (await cli("item12", ["snapshot", "-i", "-c", "--tab", tab])).data.snapshotData.snapshot;
      assert.match(icText, /^@\d+ link "Topic/m, "-c writes refs as @N");
      assert.doesNotMatch(icText, /^@\d+ span$/m, "-c drops nameless structural elements");

      const mcp = await mcpClient(ctx, "item12-mcp");
      try {
        const snap = await mcp.call("browser_snapshot", { tab });
        assert.equal(snap.isError, false);
        assert.ok(Buffer.byteLength(snap.text) < 40_000, `MCP default snapshot ${Buffer.byteLength(snap.text)} bytes`);
        assert.ok(snap.text.startsWith("<untrusted-page-content>"), "still wrapped as untrusted");
        assert.match(snap.text, /已截断|truncated/);
        const whole = await mcp.call("browser_snapshot", { tab, interactive: false, compact: false, maxChars: 0 });
        assert.ok(Buffer.byteLength(whole.text) > 150_000, "full tree on request");
      } finally {
        await mcp.close();
      }
      await cli("item12", ["tab", "close", "--id", tab]);
    });
  } finally {
    pages.close();
  }
}
