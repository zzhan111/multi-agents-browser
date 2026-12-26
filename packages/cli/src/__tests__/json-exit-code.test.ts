/** A failed command exits non-zero with and without --json; a successful one exits 0 either way. */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI = resolve(import.meta.dirname, "../../dist/index.js");

/** Every command that sends one request to the daemon and prints its response. */
const COMMANDS = [
  "open https://app.example/", "snapshot -i", "click @1", "hover @1", "fill @1 text", "type @1 text", "press Enter",
  "check @1", "uncheck @1", "select @1 one", "scroll down", "wait 10", "eval 1", "get title", "screenshot out.png",
  "upload @1 file.txt", "download @1", "close", "back", "forward", "refresh", "frame #f", "frame main", "dialog accept",
  "tab list", "tab new", "tab select --id a1f3", "tab close --id a1f3", "tab claim --id a1f3", "tab release --id a1f3",
  "viewport status", "network requests", "console", "errors", "trace status", "cdp list", "isolated start",
];

const server = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; }).on("end", () => {
    const answer = req.url === "/status" ? { running: true }
      : success ? { id: JSON.parse(body).id, success, data: {} }
        : { id: JSON.parse(body).id, success, error: "refused by the test", hint: "测试里拒绝的。", action: "ma-browser status", code: "refused" };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
  });
});
let success = false;
let home: string;

function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  // Only the test's own daemon: no remote, and never the session of the agent that runs the tests.
  const { MA_BROWSER_REMOTE: _remote, ...env } = process.env;
  return new Promise((done) => {
    execFile(process.execPath, [CLI, ...args], { cwd: home, env: { ...env, BB_BROWSER_HOME: home, BB_SESSION_ID: "exit-code" } },
      (error, stdout, stderr) => done({ code: error ? Number(error.code) : 0, stdout, stderr }));
  });
}

/** In a few processes at a time. */
async function each(check: (command: string) => Promise<void>): Promise<void> {
  const left = [...COMMANDS];
  await Promise.all([1, 2, 3, 4].map(async () => { for (let c; (c = left.shift());) await check(c); }));
}

before(async () => {
  home = mkdtempSync(join(tmpdir(), "ma-cli-exit-"));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  writeFileSync(join(home, "daemon.json"), JSON.stringify({ pid: process.pid, host: "127.0.0.1", port: (server.address() as AddressInfo).port, token: "t" }));
  writeFileSync(join(home, "file.txt"), "x");
});
after(() => {
  server.close();
  rmSync(home, { recursive: true, force: true });
});

test("a command the daemon refuses exits 1, in text and with --json", async () => {
  success = false;
  await each(async (command) => {
    const text = await run(command.split(" "));
    assert.equal(text.code, 1, `${command}: ${text.stdout}${text.stderr}`);
    assert.match(text.stderr, /refused by the test/, command);
    const json = await run([...command.split(" "), "--json"]);
    assert.equal(json.code, 1, `${command} --json: ${json.stdout}${json.stderr}`);
    const printed = JSON.parse(json.stdout);
    assert.deepEqual([printed.success, printed.code, printed.error], [false, "refused", "refused by the test"], command);
  });
});

test("a command that worked exits 0 with --json", async () => {
  success = true;
  // These two save what the daemon sends, and here it sends nothing.
  const saves = ["screenshot out.png", "download @1"];
  await each(async (command) => {
    const { code, stdout, stderr } = await run([...command.split(" "), "--json"]);
    assert.equal(code, saves.includes(command) ? 1 : 0, `${command}: ${stdout}${stderr}`);
    assert.equal(JSON.parse(stdout).success, true, command);
  });
});
