// Shared helpers for scripts/e2e.d checks (this directory is not loaded as a check).
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

/** Serve fixed HTML pages on 127.0.0.1; returns { origin, close }. */
export async function servePages(pages) {
  const server = createServer((req, res) => {
    const body = pages[new URL(req.url, "http://x").pathname];
    if (body === undefined) { res.writeHead(404); return res.end(); }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(body);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { origin: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

/** Run the CLI without --json; resolves { code, stdout, stderr }. */
export function cliText(ctx, session, args, env = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [join(ctx.dist, "cli.js"), ...args], {
      env: { ...process.env, BB_BROWSER_HOME: ctx.home, BB_BROWSER_CDP_URL: `http://127.0.0.1:${ctx.CDP_PORT}`, BB_SESSION_ID: session, ...env },
      timeout: 60000,
    }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }));
  });
}

/** Connect an MCP client to dist/mcp.js against the e2e daemon (default scope, like a real agent). */
export async function mcpClient(ctx, session) {
  const client = new Client({ name: "e2e", version: "0" });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [join(ctx.dist, "mcp.js")],
    env: { ...process.env, BB_BROWSER_HOME: ctx.home, BB_BROWSER_CDP_URL: `http://127.0.0.1:${ctx.CDP_PORT}`, BB_SESSION_ID: session, BB_SESSION_SCOPE: "" },
    stderr: "ignore",
  }));
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { isError: !!r.isError, text: r.content.map((c) => c.text ?? "").join("\n") };
  };
  return { client, call, close: () => client.close() };
}
