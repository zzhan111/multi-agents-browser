#!/usr/bin/env node
// ma-guard: test-only — this file is the guard; its patterns and self-test cases name every primitive it looks for.
//
// Batch 8 item 7: the user's browser is restarted only by BrowserPool.hotSwapMainBrowser
// (`ma-browser mode restart` and mode switches), which saves a tab snapshot first and
// refuses without one. Run by scripts/check-repo.sh in CI on Linux and Windows.
//
//   node scripts/restart-guard.mjs              scan the repository
//   node scripts/restart-guard.mjs --self-test  check that every case below is caught
//
// What it scans: every tracked file with a code extension (.ts .mts .cts .js .mjs .cjs
// .sh .bash .ps1 .psm1 .cmd .bat .py .lua) or a #! first line, wherever it lives, except
// __tests__/ directories and .d.ts/.d.mts declarations. No list of file names.
//
// The rules:
//  1. "Browser.close" as a string literal appears exactly once, in hotSwapMainBrowser
//     (packages/daemon/src/browser-pool.ts), after a live `await this.saveTabSnapshot(`
//     call: not commented out, not followed by .catch() that would swallow its failure.
//     No marker makes another Browser.close acceptable.
//  2. Every other way to end a process or close the browser, its windows or tabs (the
//     PRIMITIVES below) is refused on a code line unless that line, or the comment line
//     right above it, carries `ma-guard: allow — <reason>`. Comment lines are skipped.
//  3. A file whose first lines carry `ma-guard: test-only — <reason>` is test or
//     measurement tooling that only drives throwaway browsers (the unit-test home guard
//     and the e2e harness keep them off the real one); it is not scanned.
//  4. A marker needs a reason of at least 10 characters.
//
// What it does not cover (a static scan cannot see them): names built at run time
// ("Browser." + "close", a command name in a variable, eval), code under __tests__/,
// a marker added without good reason (code review sees every marker), and programs
// outside this repository.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const CODE = /\.(ts|mts|cts|js|mjs|cjs|sh|bash|ps1|psm1|cmd|bat|py|lua)$/i;
const POOL = "packages/daemon/src/browser-pool.ts";
const CLOSE = /['"`]Browser\.close['"`]/;
const PRIMITIVES = [
  [/['"`]Browser\.crash['"`]|Target\.closeTarget/, "closes the browser or a tab through CDP"],
  [/chrome\.(windows|tabs)\.remove\b/, "closes a window or tab from the extension"],
  [/\.kill\s*\(/i, "signals a process (process.kill, child.kill, .Kill())"],
  [/(^|[\s;|&(`$=])kill\s+[-$%"'0-9]/i, "kill command"],
  [/\b(pkill|killall|taskkill|tskill|fuser|pgrep|spps)\b/i, "finds or ends processes"],
  [/\bStop-Process\b/i, "ends processes (PowerShell)"],
  [/\bsystemctl\b.*\b(stop|restart|kill|try-restart|reload-or-restart)\b/i, "stops or restarts a service"],
  [/TerminateProcess|CloseMainWindow|WM_CLOSE|Win32_Process.*\bTerminate\b|\bwmic\b.*\b(delete|terminate)\b/i, "ends processes or closes windows (Win32)"],
];
const MARKER = /ma-guard:\s*(allow|test-only)\b\s*[-—:]?\s*(.*)$/;

const isComment = (line) => /^\s*(\/\/|#|\*|\/\*|<#|--|::|rem\s)/i.test(line);
const marker = (line) => MARKER.exec(line);
const allowed = (lines, i) => [lines[i], i > 0 && isComment(lines[i - 1]) ? lines[i - 1] : ""].some((l) => marker(l)?.[1] === "allow");

/** The files the guard reads: code by extension or #! line, minus tests and declarations. */
export function guardFiles(paths, read) {
  return paths.filter((p) => !/(^|\/)__tests__\//.test(p) && !/\.d\.m?ts$/.test(p) && (CODE.test(p) || read(p).startsWith("#!")));
}

/** Every rule a set of files breaks, as "path:line: what". */
export function scan(paths, read) {
  const problems = [];
  const closes = [];
  for (const path of guardFiles(paths, read)) {
    const lines = read(path).split(/\r?\n/);
    if (lines.slice(0, 10).map(marker).some((m) => m?.[1] === "test-only" && m[2].trim().length >= 10)) continue;
    lines.forEach((line, i) => {
      const m = marker(line);
      if (m && m[2].trim().length < 10) problems.push(`${path}:${i + 1}: ma-guard marker without a reason`);
    });
    lines.forEach((line, i) => {
      if (isComment(line)) return;
      if (CLOSE.test(line)) closes.push([path, i]);
      if (allowed(lines, i)) return;
      for (const [re, what] of PRIMITIVES) {
        if (re.test(line)) { problems.push(`${path}:${i + 1}: ${what}, with no ma-guard: allow marker: ${line.trim()}`); break; }
      }
    });
  }
  // Rule 1: one Browser.close, inside hotSwapMainBrowser, after a live snapshot.
  const lines = paths.includes(POOL) ? read(POOL).split(/\r?\n/) : [];
  const start = lines.findIndex((l) => !isComment(l) && /\basync\s+hotSwapMainBrowser\s*\(/.test(l));
  const end = start < 0 ? -1 : lines.findIndex((l, i) => i > start && l.trimEnd() === "  }");
  const snap = lines.findIndex((l, i) => i > start && i < end && !isComment(l) && /await\s+this\.saveTabSnapshot\(/.test(l) && !/\.catch\(/.test(l));
  for (const [path, i] of closes) {
    if (path !== POOL || i <= start || i >= end) problems.push(`${path}:${i + 1}: Browser.close outside hotSwapMainBrowser`);
    else if (snap < 0 || snap > i) problems.push(`${path}:${i + 1}: hotSwapMainBrowser sends Browser.close without a live saveTabSnapshot call before it`);
  }
  if (closes.length === 0) problems.push(`${POOL}: hotSwapMainBrowser has no Browser.close (the guard cannot find the restart path)`);
  return problems;
}

/**
 * Each way the guard must refuse: the review counterexamples of batch 8 (B8w, B8o) and
 * the earlier negative tests. `edit` gets a file's text (or "" for a new file) and
 * returns the broken text.
 */
export const CASES = [
  ["tray worker, not in the old list", "scripts/windows-tray-worker.ps1", (t) => `${t}\nStop-Process -Id $chromePid -Force\n`],
  ["Stop-Process on a PID with no 'chrom' in it", "scripts/deploy-windows.ps1", (t) => `${t}\nStop-Process -Id $browserPid -Force\n`],
  ["Edge ended by process name", "scripts/deploy-windows.ps1", (t) => `${t}\nGet-Process msedge | Stop-Process -Force\n`],
  ["taskkill", "scripts/deploy-windows.ps1", (t) => `${t}\ntaskkill /PID $browserPid /F\n`],
  ["PowerShell kill alias", "scripts/windows-mode.ps1", (t) => `${t}\nkill -Id $browserPid\n`],
  ["process.kill in daemon TypeScript", "packages/daemon/src/command-dispatch.ts", (t) => `${t}\nprocess.kill(browserPid, "SIGTERM");\n`],
  ["Target.closeTarget loop", "packages/daemon/src/command-dispatch.ts", (t) => `${t}\nfor (const id of ids) await conn.browserCommand("Target.closeTarget", { targetId: id });\n`],
  ["Browser.close outside hotSwapMainBrowser", "packages/daemon/src/command-dispatch.ts", (t) => `${t}\nawait conn.browserCommand("Browser.close");\n`],
  ["process.kill in a .mjs source", "packages/shared/src/chrome-local-state.mjs", (t) => `${t}\nprocess.kill(pid, "SIGKILL");\n`],
  ["chrome.windows.remove in the extension", "packages/daemon/extension/sw.js", (t) => `${t}\nchrome.windows.remove(w.id);\n`],
  ["fuser -k", "scripts/deploy-linux.sh", (t) => `${t}\nfuser -k 19901/tcp\n`],
  ["kill $(pgrep)", "scripts/deploy-linux.sh", (t) => `${t}\nkill -TERM $(pgrep -f user-data-dir)\n`],
  ["systemctl stop", "scripts/deploy-linux.sh", (t) => `${t}\nsystemctl --user stop ma-browser-daemon\n`],
  ["pkill", "scripts/install-linux.sh", (t) => `${t}\npkill -f chromium || true\n`],
  ["killall in bin", "bin/ma-browser", (t) => `${t}\nkillall chrome || true\n`],
  ["a new script nobody listed", "scripts/restart-orange.sh", () => `#!/bin/sh\nkill "$(cat ~/.bb-browser/browser/browser-pid)"\n`],
  ["saveTabSnapshot commented out", POOL, (t) => t.replace(/^(\s*)(.*await this\.saveTabSnapshot\("before-restart".*)$/m, "$1// $2")],
  ["saveTabSnapshot failure swallowed", POOL, (t) => t.replace(/await this\.saveTabSnapshot\("before-restart"\)/, 'await this.saveTabSnapshot("before-restart").catch(() => undefined)')],
  ["Browser.close moved before the snapshot", POOL, (t) => t.replace(/^(.*)await this\.main\.browserCommand\("Browser\.close"\)\.catch\(\(\) => \{\}\);\n/m, "").replace(/^(\s*)(.*await this\.saveTabSnapshot\("before-restart".*)$/m, '$1await this.main.browserCommand("Browser.close").catch(() => {});\n$1$2')],
  ["an allow marker with no reason", "scripts/deploy-linux.sh", (t) => `${t}\nkill "$pid" # ma-guard: allow\n`],
];

function repo() {
  const paths = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
  const cache = new Map();
  return { paths, read: (p) => cache.get(p) ?? cache.set(p, readFileSync(p, "utf8")).get(p) };
}

function selfTest() {
  const { paths, read } = repo();
  const base = scan(paths, read);
  if (base.length) return [`the repository itself breaks the rules:`, ...base];
  const misses = [];
  for (const [name, file, edit] of CASES) {
    const broken = edit(paths.includes(file) ? read(file) : "");
    if (paths.includes(file) && broken === read(file)) { misses.push(`case "${name}" no longer applies to ${file}`); continue; }
    const found = scan(paths.includes(file) ? paths : [...paths, file], (p) => (p === file ? broken : read(p)));
    if (!found.length) misses.push(`case "${name}" (${file}) was not caught`);
  }
  return misses;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "--self-test") {
    const misses = selfTest();
    if (misses.length) {
      console.log("restart-guard self-test failed:");
      for (const m of misses) console.log(`  ${m}`);
      process.exit(1);
    }
    console.log(`restart-guard: self-test caught all ${CASES.length} cases`);
  } else {
    const { paths, read } = repo();
    const problems = scan(paths, read);
    if (problems.length) {
      console.log("check-repo: the managed browser must be restarted only by hotSwapMainBrowser, after saveTabSnapshot (ma-browser mode restart):");
      for (const p of problems) console.log(`  ${p}`);
      process.exit(1);
    }
    console.log(`check-repo: the browser restarts only after a tab snapshot (${guardFiles(paths, read).length} files scanned)`);
  }
}
