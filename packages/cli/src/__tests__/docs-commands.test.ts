/**
 * Batch 6 item 14: every `ma-browser …` command in SKILL.md (and its references),
 * both READMEs and harness-scenarios.md is accepted by the real CLI parser. Each
 * runs against a fake daemon that answers every command with success, so a
 * failure here is the CLI refusing how the docs write it (code bad_request).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../../../..");
const CLI = resolve(import.meta.dirname, "../../dist/index.js");
const DOCS = [
  "skills/ma-browser/SKILL.md",
  ...readdirSync(join(ROOT, "skills/ma-browser/references")).filter((f) => f.endsWith(".md")).map((f) => `skills/ma-browser/references/${f}`),
  "README.md",
  "README.zh-CN.md",
  "packages/daemon/src/__tests__/harness-scenarios.md",
];
/** Commands that act outside this test: start a server or a daemon, star on GitHub, clone the adapter library. */
const SKIP = /^(--mcp\b|star\b|daemon start\b|site update\b)/;

/** Shell words of one command line, up to an unquoted pipe, `;`, `&&`, redirect or comment. */
function words(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let has = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'") {
      const end = line.indexOf("'", i + 1);
      cur += line.slice(i + 1, end < 0 ? undefined : end);
      i = end < 0 ? line.length : end;
      has = true;
    } else if (c === '"') {
      // Inside double quotes a backslash escapes the next character.
      for (i++; i < line.length && line[i] !== '"'; i++) cur += line[i] === "\\" && i + 1 < line.length ? line[++i] : line[i];
      has = true;
    } else if (/\s/.test(c)) {
      if (has) out.push(cur);
      cur = "";
      has = false;
    } else if ((c === "|" && /\s/.test(line[i + 1] ?? " ")) || c === ";" || c === ">" || (c === "&" && line[i + 1] === "&") || (c === "#" && !has)) {
      break;
    } else {
      cur += c;
      has = true;
    }
  }
  if (has) out.push(cur);
  return out;
}

/**
 * A synopsis written as a command: `[a]` is a, `a|b` is a, `<name>` is x (an adapter
 * name is x/y). PowerShell's stop-parsing `--%` never reaches the CLI.
 */
function concrete(line: string): string {
  return line.replace(/^--% /, "").replace(/\[([^\]]*)\]/g, "$1").replace(/<[^<>\s]+>/g, "x")
    .replace(/(^|\s)([\w-]+)(\|[\w-]+)+(?=\s|$)/g, "$1$2").replace(/^site x(?=\s|$)/, "site x/y");
}

function commands(file: string): string[] {
  const text = readFileSync(join(ROOT, file), "utf8").replace(/\r\n/g, "\n");
  const lines: string[] = [];
  for (const [, lang, body] of text.matchAll(/```(\w*)[^\n]*\n([\s\S]*?)```/g)) {
    if (!["", "bash", "sh", "shell", "console"].includes(lang)) continue;
    for (const l of body.split("\n")) lines.push(l.trim().replace(/^\$ /, ""));
  }
  for (const [, inline] of text.matchAll(/`(ma-browser [^`\n]+)`/g)) lines.push(inline);
  return lines.filter((l) => l.startsWith("ma-browser ")).map((l) => concrete(l.slice("ma-browser ".length)));
}

const server = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; }).on("end", () => {
    const answer = req.url === "/status" ? { running: true } : { id: body ? JSON.parse(body).id : "x", success: true, data: {} };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
  });
});
let port = 0;
const homes: string[] = [];
before(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as AddressInfo).port;
});
after(() => {
  server.close();
  for (const dir of homes) rmSync(dir, { recursive: true, force: true });
});

/** Run one doc command in its own home (so `remote add` in one never sends another `--remote` anywhere). */
function run(args: string[]): Promise<Record<string, unknown> | null> {
  const home = mkdtempSync(join(tmpdir(), "ma-docs-"));
  homes.push(home);
  writeFileSync(join(home, "daemon.json"), JSON.stringify({ pid: process.pid, host: "127.0.0.1", port, token: "t" }));
  // The files a doc example reads its body or headers from.
  args.forEach((a, i) => { if (/^--(body|headers)-file$/.test(a) && args[i + 1] && args[i + 1] !== "-") writeFileSync(join(home, args[i + 1]), "{}"); });
  const { MA_BROWSER_REMOTE: _remote, ...env } = process.env;
  return new Promise((done) => {
    execFile(process.execPath, [CLI, ...args, ...(args.includes("--json") ? [] : ["--json"])], {
      cwd: home, timeout: 20_000,
      env: { ...env, BB_BROWSER_HOME: home, BB_SESSION_ID: "docs", MA_BROWSER_CONNECT_ONLY: "1" },
    }, (_error, stdout) => {
      try { done(JSON.parse(stdout)); } catch { done(null); }
    });
  });
}

test("the word splitter reads quotes, escapes and the end of a command", () => {
  assert.deepEqual(words(`eval "document.querySelector('#a').value" --tab a1f3  # note`), ["eval", "document.querySelector('#a').value", "--tab", "a1f3"]);
  assert.deepEqual(words(`fill @3 "a \\"b\\" c" | jq .`), ["fill", "@3", 'a "b" c']);
  assert.deepEqual(words(concrete("network requests [filter] [--with-body] --tab <tabId>")), ["network", "requests", "filter", "--with-body", "--tab", "x"]);
  assert.deepEqual(words(concrete("get text|url|title @5")), ["get", "text", "@5"]);
});

test("every ma-browser command in the docs is accepted by the CLI parser", async () => {
  const all = DOCS.flatMap((file) => commands(file).map((line) => ({ file, line })));
  assert.ok(all.length > 200, `found ${all.length} commands`);
  const refused: string[] = [];
  let ran = 0;
  for (let i = 0; i < all.length; i += 8) {
    await Promise.all(all.slice(i, i + 8).map(async ({ file, line }) => {
      const args = words(line);
      if (SKIP.test(args.join(" "))) return;
      ran++;
      const out = await run(args);
      if (out?.code === "bad_request") refused.push(`${relative(ROOT, join(ROOT, file))}: ma-browser ${line}\n    -> ${out.error}`);
    }));
  }
  assert.deepEqual(refused, [], `${refused.length} of ${ran} doc commands are refused by the parser:\n${refused.join("\n")}`);
});
