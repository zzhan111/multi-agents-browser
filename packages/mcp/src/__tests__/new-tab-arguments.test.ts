// Batch 4: how the MCP tools' flat viewport, group and front arguments reach
// the daemon, and that tabs a page opened by itself count as this session's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("browser_open, browser_tab_new and browser_viewport send viewport, group and front", async () => {
  const home = mkdtempSync(join(tmpdir(), "ma-mcp-new-tab-"));
  const project = join(home, "my-project");
  mkdirSync(join(project, ".git"), { recursive: true });
  const commands: Array<Record<string, unknown>> = [];
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/status") return res.end(JSON.stringify({ running: true, cdpConnected: true }));
    if (req.url !== "/command") return res.writeHead(404).end();
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const command = JSON.parse(body) as Record<string, unknown>;
      commands.push(command);
      const data = command.action === "click" ? { tab: "abcd", openedTabs: [{ tab: "beef", tabId: "OPENED", url: "https://b.example/" }] } : { tab: "abcd", tabId: "MINE" };
      res.end(JSON.stringify({ id: "t", success: true, data }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  writeFileSync(join(home, "daemon.json"), JSON.stringify({ pid: process.pid, host: "127.0.0.1", port, token: "t" }));
  const client = new Client({ name: "new-tab-arguments-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [resolve(dirname(fileURLToPath(import.meta.url)), "../../dist/index.js")],
      cwd: project,
      env: { ...process.env as Record<string, string>, BB_BROWSER_HOME: home, BB_SESSION_ID: "new-tab", MA_BROWSER_CONNECT_ONLY: "1" },
    }));
    const call = async (name: string, args: Record<string, unknown>) => {
      commands.length = 0;
      const r = await client.callTool({ name, arguments: args });
      assert.notEqual(r.isError, true, `${name}: ${JSON.stringify(r.content)}`);
      const { id: _id, timeoutMs: _timeoutMs, ...command } = commands[0];
      return command;
    };
    const url = "https://a.example/";
    const project_ = { group: "my-project", groupIsDefault: true };

    for (const [tool, action] of [["browser_open", "open"], ["browser_tab_new", "tab_new"]] as const) {
      assert.deepEqual(await call(tool, { url }), { action, url, ...project_ }, `${tool} groups by the project it runs in`);
      assert.deepEqual(await call(tool, { url, viewport: "390x844", dpr: 3, mobile: true, touch: true, group: "other", front: true }),
        { action, url, viewport: { size: "390x844", dpr: 3, mobile: true, touch: true }, group: "other", front: true });
      assert.deepEqual(await call(tool, { url, device: "iphone-15" }), { action, url, viewport: { device: "iphone-15" }, ...project_ });
      assert.deepEqual(await call(tool, { url, noGroup: true }), { action, url }, `${tool} with noGroup names no group`);
      // Batch 8: group with noGroup is refused, as the CLI refuses --group with --no-group, and nothing is sent.
      commands.length = 0;
      const both = await client.callTool({ name: tool, arguments: { url, group: "other", noGroup: true } });
      assert.equal(both.isError, true, `${tool}: ${JSON.stringify(both.content)}`);
      const info = JSON.parse((both.content as Array<{ text: string }>)[0].text) as Record<string, string>;
      assert.deepEqual([info.code, info.error], ["bad_request", "group and noGroup contradict each other"]);
      assert.deepEqual(commands, [], `${tool} sent nothing`);
      assert.deepEqual(await call(tool, { url, group: "other", noGroup: false }), { action, url, group: "other" }, "noGroup: false is no conflict");
    }

    const viewport = (args: Record<string, unknown>) => call("browser_viewport", { tab: "abcd", ...args });
    const base = { action: "viewport", tabId: "abcd" };
    assert.deepEqual(await viewport({ size: "390x844", mobile: true }), { ...base, viewportCommand: "set", viewport: { size: "390x844", mobile: true } });
    assert.deepEqual(await viewport({ device: "pixel-8" }), { ...base, viewportCommand: "set", viewport: { device: "pixel-8" } });
    assert.deepEqual(await viewport({ command: "reset" }), { ...base, viewportCommand: "reset" });
    assert.deepEqual(await viewport({}), { ...base, viewportCommand: "status" }, "no arguments: report, change nothing");

    await call("browser_click", { selector: "#open" });
    commands.length = 0;
    await client.callTool({ name: "browser_close_all", arguments: {} });
    const closed = commands.filter((c) => c.action === "tab_close" || c.action === "close").map((c) => c.tabId);
    assert.ok(closed.includes("OPENED"), `the tab the page opened is closed too: ${JSON.stringify(commands)}`);
  } finally {
    await client.close();
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(home, { recursive: true, force: true });
  }
});
