// Batch 2 item 16: the global `--browser <id>` never swallows the next option,
// and `site generate --browser --json` honours both flags. The full login-only
// generation flow is the "login-only news site" check in e2e.mjs.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { cliText } from "./lib/helpers.mjs";

export default async function (ctx) {
  const { check, cli } = ctx;
  await check("item 16: --browser does not swallow --json (site generate, tab list)", async () => {
    const body = "Flag fixture article content. ".repeat(6);
    const site = createServer((req, res) => {
      const base = `http://${req.headers.host}/`;
      if (req.url === "/") { res.writeHead(200, { "content-type": "text/html" }); return res.end('<link rel="alternate" type="application/rss+xml" href="/rss.xml">'); }
      if (req.url === "/rss.xml") { res.writeHead(200, { "content-type": "application/rss+xml" }); return res.end(`<rss><item><title>Flag</title><link>${base}a</link></item></rss>`); }
      if (req.url === "/a") { res.writeHead(200, { "content-type": "text/html" }); return res.end(`<title>Flag</title><article><p>${body}</p></article>`); }
      res.writeHead(404); res.end();
    });
    await new Promise((r) => site.listen(0, "localhost", r));
    const base = `http://localhost:${site.address().port}/`;
    try {
      await cli("item16", ["open", base]);
      await ctx.sleep(500);
      // --browser right before --json, as in the batch-1 failure.
      const raw = await cliText(ctx, "item16", ["site", "generate", "e2e-flag16", base, "--browser", "--json"]);
      const gen = JSON.parse(raw.stdout);
      assert.equal(gen.success !== false, true, raw.stdout + raw.stderr);
      assert.equal(gen.manifest.feedUrl, `${base}rss.xml`, "--browser took effect");
      assert.ok(existsSync(join(ctx.home, "sites", "e2e-flag16")));
      // --json still works when --browser carries a value.
      const list = JSON.parse((await cliText(ctx, "item16", ["tab", "list", "--browser", String(ctx.CDP_PORT), "--json"])).stdout);
      assert.ok(list.data.tabs.every((t) => t.browser === String(ctx.CDP_PORT)));
      // --browser followed directly by another option is not taken as an ID.
      const noValue = JSON.parse((await cliText(ctx, "item16", ["tab", "list", "--browser", "--json"])).stdout);
      assert.equal(noValue.success, true, JSON.stringify(noValue));
      // site run still takes `--browser <id>` (only generate/heal use it as a switch).
      const routed = await cli("item16", ["site", "run", "e2e/whoami", "x", "--browser", "99999"], { allowFailure: true });
      assert.equal(routed.success, false, "the id was routed, not dropped");
      assert.match(routed.error, /Browser not attached: 99999/);
      // The adapter runs in the first 127.0.0.1 tab; earlier checks leave 127.0.0.1 tabs
      // whose test servers are gone, so close those first to make the pick deterministic.
      for (const t of (await cli("item16", ["tab", "list"])).data.tabs) {
        if (t.url.startsWith("http://127.0.0.1:") && !t.url.startsWith(ctx.origin)) await cli("item16", ["tab", "close", "--id", t.tab]);
      }
      await cli("item16", ["open", `${ctx.origin}/form`]);
      await ctx.sleep(300);
      assert.equal((await cli("item16", ["site", "run", "e2e/whoami", "x", "--browser", String(ctx.CDP_PORT)])).data.tag, "x");
    } finally {
      site.close();
    }
  });
}
