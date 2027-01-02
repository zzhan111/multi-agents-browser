/**
 * Batch 6 item 12: the CLI refuses what it would otherwise drop silently, reads
 * what MCP reads, and never starts a daemon it must not start.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI = resolve(import.meta.dirname, "../../dist/index.js");
const requests: Array<Record<string, unknown>> = [];
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; }).on("end", () => {
    if (req.url === "/command") requests.push(JSON.parse(body));
    const answer = req.url === "/status" ? { running: true } : { id: JSON.parse(body).id, success: true, data: {} };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
  });
});
let port = 0;
const homes: string[] = [];

function home(withDaemon: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), "ma-cli-args-"));
  homes.push(dir);
  if (withDaemon) writeFileSync(join(dir, "daemon.json"), JSON.stringify({ pid: process.pid, host: "127.0.0.1", port, token: "t" }));
  return dir;
}

function run(dir: string, args: string[], extra: Record<string, string> = {}): Promise<{ code: number; out: Record<string, unknown> | null; text: string }> {
  const { MA_BROWSER_REMOTE: _remote, MA_BROWSER_CONNECT_ONLY: _connectOnly, ...env } = process.env;
  return new Promise((done) => {
    execFile(process.execPath, [CLI, ...args], { cwd: dir, env: { ...env, BB_BROWSER_HOME: dir, BB_SESSION_ID: "cli-args", ...extra } }, (error, stdout, stderr) => {
      let out: Record<string, unknown> | null = null;
      try { out = JSON.parse(stdout); } catch { /* text output */ }
      done({ code: error ? Number(error.code) : 0, out, text: stdout + stderr });
    });
  });
}

before(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as AddressInfo).port;
});
after(() => {
  server.close();
  for (const dir of homes) rmSync(dir, { recursive: true, force: true });
});

test("unknown, repeated and misplaced options and extra arguments are refused before anything is sent", async () => {
  const dir = home(true);
  requests.length = 0;
  for (const [args, expected] of [
    [["--frobnicate", "tab", "list", "--json"], /Unknown option "--frobnicate"/],
    [["snapshot", "--bogus", "--json"], /Unknown option "--bogus"/],
    [["tab", "list", "--json", "--json"], /Option --json is given more than once/],
    [["--ssh", "host", "remote", "add", "w", "--json"], /Option --ssh stands before the command/],
    [["-i", "snapshot", "--json"], /Option --interactive stands before the command/],
    [["remote", "list", "extra", "--json"], /remote list: unexpected argument "extra"/],
  ] as const) {
    const r = await run(dir, [...args]);
    assert.equal(r.code, 1, `${args.join(" ")}: ${r.text}`);
    assert.equal(r.out?.success, false, args.join(" "));
    assert.match(String(r.out?.error), expected, args.join(" "));
  }
  assert.deepEqual(requests, [], "nothing reached the daemon");
  // Global options still go anywhere, and a site adapter keeps its own options.
  assert.equal((await run(dir, ["--json", "tab", "list"])).code, 0);
  assert.equal((await run(dir, ["tab", "list", "--tab", "a1f3", "--json"])).code, 0);
});

test("click takes a CSS selector as MCP does, tab select takes --tab as --id, and close takes --id", async () => {
  const dir = home(true);
  requests.length = 0;
  for (const args of [["click", "button.go"], ["click", "@3"], ["tab", "select", "--tab", "a1f3"], ["tab", "select", "--id", "b2c4"], ["close", "--id", "c3d5"]]) {
    const r = await run(dir, [...args, "--json"]);
    assert.equal(r.code, 0, `${args.join(" ")}: ${r.text}`);
  }
  assert.deepEqual(requests.map(({ action, ref, selector, tabId }) => ({ action, ref, selector, tabId })), [
    { action: "click", ref: undefined, selector: "button.go", tabId: undefined },
    { action: "click", ref: "3", selector: undefined, tabId: undefined },
    { action: "tab_select", ref: undefined, selector: undefined, tabId: "a1f3" },
    { action: "tab_select", ref: undefined, selector: undefined, tabId: "b2c4" },
    { action: "close", ref: undefined, selector: undefined, tabId: "c3d5" },
  ]);
});

test("with MA_BROWSER_CONNECT_ONLY, or with the port taken by a daemon it cannot read, the CLI starts no daemon", async () => {
  for (const [extra, expected] of [
    [{ MA_BROWSER_CONNECT_ONLY: "1" }, /MA_BROWSER_CONNECT_ONLY is set, so none was started/],
    // Another daemon's port: something answers there, but this home has no daemon.json for it.
    [{ BB_DAEMON_PORT: String(port) }, new RegExp(`127\\.0\\.0\\.1:${port} is already taken`)],
  ] as const) {
    const dir = home(false);
    const r = await run(dir, ["tab", "list", "--json"], extra);
    assert.equal(r.code, 1, r.text);
    assert.equal(r.out?.code, "daemon_unreachable", r.text);
    assert.match(String(r.out?.error), expected);
    await new Promise((done) => setTimeout(done, 500));
    assert.ok(!existsSync(join(dir, "daemon.json")), "no daemon wrote its daemon.json");
    assert.deepEqual(readdirSync(dir).filter((f) => f === "logs"), [], "and no daemon.log was started");
  }
});
