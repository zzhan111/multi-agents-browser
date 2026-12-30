// Batch 3 item 19: an argument a tool does not know is an error naming it and
// the right name, and nothing reaches the daemon. The SDK used to drop it, so
// browser_tab_close { tabId } closed the session's current tab instead.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("MCP tools refuse unknown arguments such as tabId and send nothing to the daemon", async () => {
  const home = mkdtempSync(join(tmpdir(), "ma-mcp-unknown-args-"));
  const commands: Array<Record<string, unknown>> = [];
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/status") return res.end(JSON.stringify({ running: true, cdpConnected: true }));
    if (req.url !== "/command") return res.writeHead(404).end();
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      commands.push(JSON.parse(body));
      res.end(JSON.stringify({ id: "t", success: true, data: { tab: "abcd" } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  writeFileSync(join(home, "daemon.json"), JSON.stringify({ pid: process.pid, host: "127.0.0.1", port, token: "t" }));
  const client = new Client({ name: "unknown-args-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [resolve(dirname(fileURLToPath(import.meta.url)), "../../dist/index.js")],
      env: { ...process.env as Record<string, string>, BB_BROWSER_HOME: home, BB_SESSION_ID: "unknown-args", MA_BROWSER_CONNECT_ONLY: "1" },
    }));
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = await client.callTool({ name, arguments: args });
      return { isError: r.isError === true, text: (r.content as Array<{ text: string }>)[0].text };
    };

    for (const [tool, args, meant] of [
      ["browser_tab_select", { tabId: "a1b2" }, "tab"],
      ["browser_tab_close", { tabId: "a1b2" }, "tab"],
      ["browser_close", { tab_id: "a1b2" }, "tab"],
      ["browser_click", { selector: "#go", targetId: "a1b2" }, "tab"],
      ["site_run", { name: "x/y", tabId: "a1b2" }, "tab"],
    ] as const) {
      const r = await call(tool, args);
      assert.equal(r.isError, true, `${tool} refuses`);
      const info = JSON.parse(r.text) as Record<string, string>;
      const unknown = Object.keys(args).find((k) => k !== "selector" && k !== "name")!;
      assert.equal(info.code, "unknown_argument", tool);
      assert.match(info.error, new RegExp(`"${unknown}" \\(expected "${meant}"\\)`), `${tool}: names both: ${info.error}`);
      assert.match(info.error, new RegExp(`for ${tool};`));
      assert.match(info.hint, new RegExp(`\`${unknown}\` 应写作 \`${meant}\``), tool);
    }
    const plain = JSON.parse((await call("browser_tab_select", { tab: "a1b2", foo: 1 })).text) as Record<string, string>;
    assert.match(plain.error, /Unknown argument "foo" for browser_tab_select; accepted: tab, index$/);
    // Batch 6 item 12: a misspelt and a missing argument are named in one error.
    const both = JSON.parse((await call("site_run", { tabId: "a1b2" })).text) as Record<string, string>;
    assert.equal(both.code, "unknown_argument");
    assert.match(both.error, /Unknown argument "tabId" \(expected "tab"\) for site_run; missing required "name"; accepted: /);
    assert.match(both.hint, /`tabId` 应写作 `tab`；缺少必填参数 `name`/);
    const missingOnly = JSON.parse((await call("site_run", {})).text) as Record<string, string>;
    assert.equal(missingOnly.code, "invalid_argument");
    assert.match(missingOnly.error, /^missing required "name" for site_run; accepted: /);
    const wrongType = JSON.parse((await call("browser_tab_select", { tab: 5 })).text) as Record<string, string>;
    assert.match(wrongType.error, /^"tab": Expected string, received number; accepted: tab, index$/);
    assert.equal(commands.length, 0, "no refused call reached the daemon");

    // The right name still works and reaches the daemon as tabId.
    assert.equal((await call("browser_tab_close", { tab: "a1b2" })).isError, false);
    assert.deepEqual(commands.map((c) => [c.action, c.tabId]), [["tab_close", "a1b2"]]);
  } finally {
    await client.close();
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(home, { recursive: true, force: true });
  }
});
