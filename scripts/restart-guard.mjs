#!/usr/bin/env node
// Batch 8 item 7: the user's browser is restarted only by BrowserPool.hotSwapMainBrowser
// (`ma-browser mode restart` and mode switches), which saves a tab snapshot first and
// refuses without one. Run by scripts/check-repo.sh in CI on Linux and Windows.
//
//   node scripts/restart-guard.mjs              scan the repository
//   node scripts/restart-guard.mjs --self-test  check that every case below is caught
//
// It guards against the usual ways an agent writes such code while editing, not
// against code written to hide from it.
//
// What it scans: every tracked file with a code extension (.ts .mts .cts .js .mjs .cjs
// .sh .bash .ps1 .psm1 .cmd .bat .py .lua) or a #! first line, wherever it lives, except
// __tests__/ directories, .d.ts/.d.mts declarations and this file, which names every
// primitive it looks for. No list of file names. Each file goes through a small lexer
// for its language, which splits every line into code (strings kept), code with the
// strings blanked out, and comment text; block comments (/* */, <# #>, --[[ ]]) are
// removed wherever they sit, and a line counts as a comment only when no code is left.
//
// The rules:
//  1. "Browser.close" as a string literal may appear only in hotSwapMainBrowser
//     (packages/daemon/src/browser-pool.ts), after an `await this.saveTabSnapshot(`
//     statement in the same block, so a failed snapshot skips the close. The statement
//     may not carry .catch (on any of its lines); a try, if or other block around the
//     snapshot alone moves it out of that block. No marker of any kind exempts this rule.
//  2. Every other way to end a process or close the browser, its windows or tabs (the
//     PRIMITIVES below) is refused on a code line unless a comment on that line, or a
//     comment-only line right above it, carries `ma-guard: allow — <reason>`. A marker
//     covers one call: a line with two is refused even when marked. Markers inside
//     strings are not markers.
//  3. `ma-guard: test-only — <reason>` in a comment in the first 10 lines exempts a file
//     from rule 2 only when the file sits on a TEST_PATHS path (e2e, bench and measure
//     scripts that drive throwaway browsers); anywhere else the marker is itself refused.
//  4. A marker needs a reason of at least 10 characters.
//
// What it does not cover: dead code that still holds the snapshot (`if (false)
// before = await this.saveTabSnapshot(...)` on one line, an early return before it);
// process.kill assigned to another name, or called through .call, .apply,
// Reflect.apply or process["kill"]; names built at run time ("Browser." + "close",
// a command in a variable, eval); code under __tests__/; what a test-path script does
// to the real browser (the e2e harness keeps it on throwaway homes); a marker whose
// reason is wrong (code review sees every marker); and programs outside this repository.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const SELF = "scripts/restart-guard.mjs";
const POOL = "packages/daemon/src/browser-pool.ts";
const TEST_PATHS = [
  /^scripts\/e2e[\w.-]*\.mjs$/,
  /^scripts\/e2e\.d\/[^/]+\.mjs$/,
  /^scripts\/lib\/e2e-[^/]+\.mjs$/,
  /^scripts\/lib\/with-xvfb\.sh$/,
  /^scripts\/(bench|driveby-check|mcp-latency|windows-ci-smoke)\.mjs$/,
  /^scripts\/windows-tray-e2e\.ps1$/,
  /^docs\/audits\/[^/]+\.mjs$/,
];
const CLOSE = /['"`]Browser\.close['"`]/g;
const SNAPSHOT = /await\s+this\.saveTabSnapshot\(/g;
const PRIMITIVES = [
  [/['"`]Browser\.crash['"`]|Target\.closeTarget|['"`]Page\.close['"`]/g, "closes the browser or a tab through CDP"],
  [/chrome\.(windows|tabs)\.remove\b/g, "closes a window or tab from the extension"],
  [/\.kill\s*(\?\.\s*)?\(/gi, "signals a process (process.kill, child.kill, .Kill())"],
  [/(?<=^|[\s;|&(`$=/"'])kill(?=\s*$|\s+[-$%"'0-9(]|["'`])/gi, "kill command"],
  [/\b(pkill|killall|taskkill|tskill|fuser|pgrep|pidof|spps)\b/gi, "finds or ends processes"],
  [/\bStop-Process\b/gi, "ends processes (PowerShell)"],
  [/\b(ForEach-Object|%)\s+(-MemberName\s+)?['"]?Kill\b/gi, "calls Kill on processes (PowerShell)"],
  [/\bsystemctl\b.*\b(stop|restart|kill|try-restart|reload-or-restart)\b/gi, "stops or restarts a service"],
  [/\.Terminate\s*\(/g, "ends a process through WMI or CIM (PowerShell)"],
  [/TerminateProcess|CloseMainWindow|WM_CLOSE|-(Method)?Name\s+['"]?Terminate\b|Win32_Process.*\bTerminate\b|\bwmic\b.*\b(delete|terminate)\b/gi, "ends processes or closes windows (Win32)"],
];
const MARKER = /ma-guard:\s*(allow|test-only)\b\s*[-—:]?\s*(.*)$/;

/** The language a file is lexed as, or null when it is not code. */
function language(path, text) {
  if (/\.(ts|mts|cts|js|mjs|cjs)$/i.test(path)) return "js";
  if (/\.(ps1|psm1)$/i.test(path)) return "ps";
  if (/\.(sh|bash|py)$/i.test(path)) return "sh";
  if (/\.(cmd|bat)$/i.test(path)) return "cmd";
  if (/\.lua$/i.test(path)) return "lua";
  if (!text.startsWith("#!")) return null;
  const first = text.slice(0, text.indexOf("\n") >>> 0);
  return /\bnode\b|\bdeno\b|\bbun\b/.test(first) ? "js" : /pwsh|powershell/i.test(first) ? "ps" : "sh";
}

/**
 * Splits a file into rows of { code, bare, comment }: code is the line without its
 * comments (strings kept), bare is code with string and regex contents blanked to
 * spaces (same length), comment is the comment text of the line.
 */
export function lex(text, lang) {
  const rows = [];
  let st = null; // inside: { block: end } | { str: quote, esc } | { regex, cls } | { here: end }
  let heredoc = null; // sh: terminator of a here-document
  const tmpl = []; // js: brace depth at which each open template literal resumes
  let depth = 0;
  let last = ""; // js: last code character, to tell a regex from a division
  for (const line of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    let code = "";
    let bare = "";
    let comment = "";
    const put = (s, blank) => { code += s; bare += blank ? " ".repeat(s.length) : s; };
    if (heredoc) {
      put(line, true);
      if (line.replace(/^\t+/, "") === heredoc) heredoc = null;
      rows.push({ code, bare, comment });
      continue;
    }
    if (lang === "cmd") {
      if (/^\s*(@?rem\b|::)/i.test(line)) comment = line; else put(line, false);
      rows.push({ code, bare, comment });
      continue;
    }
    let nextHeredoc = null;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      const two = line.slice(i, i + 2);
      if (st?.block) {
        if (line.startsWith(st.block, i)) { comment += st.block; i += st.block.length - 1; st = null; } else comment += c;
        continue;
      }
      if (st?.here) {
        if (i === 0 && line.startsWith(st.here)) { put(st.here, false); i += st.here.length - 1; st = null; } else put(c, true);
        continue;
      }
      if (st?.str) {
        if (st.esc && c === st.esc) { put(line.slice(i, i + 2), true); i++; continue; }
        if (lang === "ps" && c === st.str && line[i + 1] === st.str) { put(two, true); i++; continue; }
        if (st.str === "`" && two === "${") { put(two, false); i++; tmpl.push(depth); depth++; st = null; continue; }
        if (c === st.str) { put(c, false); st = null; last = "a"; continue; }
        put(c, true);
        continue;
      }
      if (st?.regex) {
        if (c === "\\") { put(line.slice(i, i + 2), true); i++; continue; }
        if (c === "[") st.cls = true;
        else if (c === "]") st.cls = false;
        else if (c === "/" && !st.cls) { put(c, false); st = null; last = "a"; continue; }
        put(c, true);
        continue;
      }
      if (lang === "js") {
        if (two === "//") { comment += line.slice(i); break; }
        if (two === "/*") { st = { block: "*/" }; comment += two; i++; continue; }
        if (c === "'" || c === '"' || c === "`") { st = { str: c, esc: "\\" }; put(c, false); continue; }
        if (c === "/" && (last === "" || /[(,=:[!&|?{};+\-*%<>~^]/.test(last) || /\b(return|typeof|case|in|of|delete|void|throw|new|else|do|yield|await)$/.test(code.trimEnd()))) {
          st = { regex: true, cls: false };
          put(c, false);
          continue;
        }
        if (c === "{") depth++;
        if (c === "}") {
          depth--;
          if (tmpl.length && depth === tmpl[tmpl.length - 1]) { tmpl.pop(); put(c, false); st = { str: "`", esc: "\\" }; continue; }
        }
      } else if (lang === "ps") {
        if (two === "<#") { st = { block: "#>" }; comment += two; i++; continue; }
        if (c === "#" && (i === 0 || /[\s;|(){}]/.test(line[i - 1]))) { comment += line.slice(i); break; }
        if (c === "`") { put(line.slice(i, i + 2), false); i++; continue; }
        if ((two === "@'" || two === '@"') && line.slice(i + 2).trim() === "") { put(two, false); st = { here: `${two[1]}@` }; break; }
        if (c === "'") { st = { str: c }; put(c, false); continue; }
        if (c === '"') { st = { str: c, esc: "`" }; put(c, false); continue; }
      } else if (lang === "lua") {
        if (line.startsWith("--[[", i)) { st = { block: "]]" }; comment += "--[["; i += 3; continue; }
        if (two === "--") { comment += line.slice(i); break; }
        if (c === "'" || c === '"') { st = { str: c, esc: "\\" }; put(c, false); continue; }
      } else {
        if (c === "#" && (i === 0 || /[\s;|&()]/.test(line[i - 1]))) { comment += line.slice(i); break; }
        if (c === "\\") { put(line.slice(i, i + 2), false); i++; continue; }
        if (c === "'") { st = { str: c }; put(c, false); continue; }
        if (c === '"') { st = { str: c, esc: "\\" }; put(c, false); continue; }
        if (two === "<<" && line[i + 2] !== "<") {
          const m = /^<<-?\s*(['"]?)([A-Za-z_]\w*)\1/.exec(line.slice(i));
          if (m) nextHeredoc = m[2];
        }
      }
      put(c, false);
      if (!/\s/.test(c)) last = c;
    }
    if (st?.regex || (st?.str && st.str !== "`")) st = null;
    if (nextHeredoc && !st) heredoc = nextHeredoc;
    rows.push({ code, bare, comment });
  }
  return rows;
}

const markerOf = (row) => MARKER.exec(row.comment);
const commentOnly = (row) => row && !row.code.trim() && row.comment !== "";

/** The calls a code line makes, as merged match spans across all PRIMITIVES. */
function calls(code) {
  const spans = [];
  for (const [re, what] of PRIMITIVES) for (const m of code.matchAll(re)) spans.push([m.index, m.index + m[0].length, what]);
  spans.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const s of spans) {
    const prev = merged[merged.length - 1];
    if (prev && s[0] < prev[1]) prev[1] = Math.max(prev[1], s[1]); else merged.push([...s]);
  }
  return merged;
}

/** The files the guard reads: code by extension or #! line, minus tests, declarations and itself. */
export function guardFiles(paths, read) {
  return paths.filter((p) => p !== SELF && !/(^|\/)__tests__\//.test(p) && !/\.d\.m?ts$/.test(p) && language(p, /\.\w+$/.test(p) ? "" : read(p)) !== null);
}

/** The block path ("0/3/7") at a position inside the body of the function starting at row s, or null outside it. */
function blockAt(rows, s, line, col) {
  let paren = 0;
  let open = false;
  let next = 0;
  const stack = [];
  for (let r = s; r < rows.length; r++) {
    const b = rows[r].bare;
    for (let k = 0; k <= b.length; k++) {
      if (r === line && k === col) return open && stack.length ? stack.join("/") : null;
      const c = b[k];
      if (c === "(") paren++;
      else if (c === ")") paren--;
      else if (c === "{" && (open || paren === 0)) { open = true; stack.push(next++); }
      else if (c === "}" && open) { stack.pop(); if (!stack.length) return null; }
    }
  }
  return null;
}

/** The code of the statement that starts at (line, col): up to its `;` outside brackets. */
function statement(rows, line, col) {
  let text = "";
  let paren = 0;
  for (let r = line; r < rows.length && r < line + 20; r++) {
    const { code, bare } = rows[r];
    for (let k = r === line ? col : 0; k < code.length; k++) {
      text += code[k];
      if ("([{".includes(bare[k])) paren++;
      else if (")]}".includes(bare[k])) paren--;
      else if (bare[k] === ";" && paren <= 0) return text;
    }
    text += "\n";
  }
  return text;
}

const lexed = new Map();

/** Every rule a set of files breaks, as "path:line: what". */
export function scan(paths, read) {
  const problems = [];
  const closes = [];
  let poolRows = null;
  for (const path of guardFiles(paths, read)) {
    const text = read(path);
    const key = `${path}\0${text}`;
    const rows = lexed.get(key) ?? lexed.set(key, lex(text, language(path, text))).get(key);
    if (path === POOL) poolRows = rows;
    rows.forEach((row, i) => {
      const m = markerOf(row);
      if (m && m[2].trim().length < 10) problems.push(`${path}:${i + 1}: ma-guard marker without a reason`);
      for (const c of row.code.matchAll(CLOSE)) closes.push([path, i, c.index]);
    });
    const testOnly = rows.slice(0, 10).findIndex((row) => markerOf(row)?.[1] === "test-only");
    if (testOnly >= 0) {
      if (TEST_PATHS.some((re) => re.test(path))) continue;
      problems.push(`${path}:${testOnly + 1}: ma-guard: test-only outside the test paths (only e2e, bench and measure scripts may use it)`);
    }
    rows.forEach((row, i) => {
      const found = calls(row.code);
      if (!found.length) return;
      const allowed = markerOf(row)?.[1] === "allow" || (commentOnly(rows[i - 1]) && markerOf(rows[i - 1])?.[1] === "allow");
      if (!allowed) problems.push(`${path}:${i + 1}: ${found[0][2]}, with no ma-guard: allow marker: ${row.code.trim()}`);
      else if (found.length > 1) problems.push(`${path}:${i + 1}: an allow marker covers one call, this line makes ${found.length}: ${row.code.trim()}`);
    });
  }
  // Rule 1: Browser.close only in hotSwapMainBrowser, after a snapshot statement in the same block.
  const rows = poolRows ?? [];
  const start = rows.findIndex((r) => /\basync\s+hotSwapMainBrowser\s*\(/.test(r.code));
  const snaps = [];
  if (start >= 0) {
    rows.forEach((r, i) => {
      for (const m of r.code.matchAll(SNAPSHOT)) {
        const block = blockAt(rows, start, i, m.index);
        if (block && !/\.\s*catch\b/.test(statement(rows, i, m.index))) snaps.push([i, m.index, block]);
      }
    });
  }
  for (const [path, i, col] of closes) {
    const block = path === POOL && start >= 0 ? blockAt(rows, start, i, col) : null;
    if (!block) problems.push(`${path}:${i + 1}: Browser.close outside hotSwapMainBrowser`);
    else if (!snaps.some(([r, c, b]) => b === block && (r < i || (r === i && c < col)))) {
      problems.push(`${path}:${i + 1}: hotSwapMainBrowser sends Browser.close without an await this.saveTabSnapshot(...) statement (no .catch) before it in the same block`);
    }
  }
  if (closes.length === 0) problems.push(`${POOL}: hotSwapMainBrowser has no Browser.close (the guard cannot find the restart path)`);
  return problems;
}

const SNAP = 'const before = await this.saveTabSnapshot("before-restart");';
const at = (anchor, add) => (t) => t.replace(anchor, (line) => add(line));
const prepend = (head) => (t) => (t.startsWith("\uFEFF") ? `\uFEFF${head}\n${t.slice(1)}` : t.startsWith("#!") ? t.replace("\n", `\n${head}\n`) : `${head}\n${t}`);

/**
 * Each way the guard must refuse: the review counterexamples of batch 8 (B8w, B8o,
 * B8r1-o, B8r1-w) and the earlier negative tests. `edit` gets a file's text (or ""
 * for a new file) and returns the broken text.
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
  ["saveTabSnapshot commented out", POOL, at(SNAP, (s) => `// ${s}`)],
  ["saveTabSnapshot failure swallowed", POOL, at(SNAP, (s) => s.replace(");", ").catch(() => undefined as never);"))],
  ["Browser.close moved before the snapshot", POOL, (t) => t.replace(/^.*await this\.main\.browserCommand\("Browser\.close"\)\.catch\(\(\) => \{\}\);\n/m, "").replace(SNAP, `await this.main.browserCommand("Browser.close").catch(() => {});\n      ${SNAP}`)],
  ["an allow marker with no reason", "scripts/deploy-linux.sh", (t) => `${t}\nkill "$pid" # ma-guard: allow\n`],
  // test-only: only on test paths, only in a comment, never for Browser.close (B8r1)
  ["test-only in a daemon source", "packages/daemon/src/http-server.ts", (t) => `// ma-guard: test-only — exempting a production file from the guard\n${t}\nprocess.kill(browserPid, "SIGTERM");\n`],
  ["test-only in a daemon source, with Browser.close", "packages/daemon/src/http-server.ts", (t) => `// ma-guard: test-only — exempting a production file from the guard\n${t}\nawait conn.browserCommand("Browser.close");\n`],
  ["test-only in the tray script", "scripts/windows-tray.ps1", (t) => `${prepend("# ma-guard: test-only — product script claiming the test exemption")(t)}\nGet-Process chrome | Stop-Process -Force\n`],
  ["test-only in an install script", "scripts/install/omega-tiers.sh", (t) => `${prepend("# ma-guard: test-only — install script claiming the test exemption")(t)}\npkill -f chromium\n`],
  ["test-only in a new deploy script", "scripts/deploy-extra.sh", () => `#!/bin/sh\n# ma-guard: test-only — deploy script claiming the test exemption\npkill -f chromium\n`],
  ["test-only written in a string, on a test path", "scripts/e2e-extra.mjs", () => `const note = "ma-guard: test-only — throwaway browsers only";\nprocess.kill(pid, "SIGTERM");\n`],
  ["Browser.close in a test-only e2e script", "scripts/e2e-b8-restore.mjs", (t) => `${t}\nws.send(JSON.stringify({ id: 9, method: "Browser.close" }));\n`],
  // block comments before code on the same line
  ["/* */ before process.kill", "packages/daemon/src/command-dispatch.ts", (t) => `${t}\n/* ok */ process.kill(browserPid, "SIGTERM");\n`],
  ["/* */ before Browser.close", "packages/daemon/src/command-dispatch.ts", (t) => `${t}\n/* ok */ await conn.browserCommand("Browser.close");\n`],
  ["<# #> before Stop-Process", "scripts/windows-tray-worker.ps1", (t) => `${t}\n<# note #> Stop-Process -Id $browserPid -Force\n`],
  ["template line starting with //, then process.kill", "packages/daemon/src/command-dispatch.ts", (t) => `${t}\nconst s = \`hello\n// not a comment\`; process.kill(browserPid, "SIGTERM");\n`],
  // shell pipes into kill
  ["xargs kill on the PID file", "scripts/deploy-linux.sh", (t) => `${t}\ncat ~/.bb-browser/browser/browser-pid | xargs kill\n`],
  ["pidof | xargs kill", "scripts/deploy-linux.sh", (t) => `${t}\npidof chromium | xargs kill\n`],
  ["/bin/kill", "scripts/deploy-linux.sh", (t) => `${t}\n/bin/kill -9 "$pid"\n`],
  // PowerShell
  ["Get-Process | kill", "scripts/windows-tray-worker.ps1", (t) => `${t}\nGet-Process msedge | kill\n`],
  ["kill (Get-Process).Id", "scripts/windows-tray-worker.ps1", (t) => `${t}\nkill (Get-Process -Name chrome).Id\n`],
  ["ForEach-Object Kill", "scripts/windows-tray-worker.ps1", (t) => `${t}\nGet-Process -Id $browserPid | ForEach-Object Kill\n`],
  ["CIM Terminate on its own line", "scripts/windows-tray-worker.ps1", (t) => `${t}\n$proc = Get-CimInstance Win32_Process -Filter "ProcessId=$p"\nInvoke-CimMethod -InputObject $proc -MethodName Terminate\n`],
  ["CIM Terminate with -MethodName first", "scripts/windows-autostart.ps1", (t) => `${t}\nInvoke-CimMethod -MethodName Terminate -InputObject $proc\n`],
  ["WMI $proc.Terminate()", "scripts/windows-tray-worker.ps1", (t) => `${t}\n$proc = Get-WmiObject Win32_Process -Filter "ProcessId=$p"\n$proc.Terminate()\n`],
  // Node
  ["process.kill?.()", "packages/daemon/src/command-dispatch.ts", (t) => `${t}\nprocess.kill?.(browserPid, "SIGTERM");\n`],
  ["exec of a kill command string", "packages/daemon/src/command-dispatch.ts", (t) => `${t}\nrequire("node:child_process").exec("kill -9 " + browserPid);\n`],
  ["spawn of kill", "packages/daemon/src/command-dispatch.ts", (t) => `${t}\nspawn("kill", ["-9", String(browserPid)]);\n`],
  ["CDP Page.close", "packages/daemon/src/command-dispatch.ts", (t) => `${t}\nawait conn.sessionCommand(id, "Page.close");\n`],
  // the snapshot before the close
  ["saveTabSnapshot in try {} catch {}", POOL, at(SNAP, (s) => s.replace("const before = ", "let before!: Awaited<ReturnType<BrowserPool[\"saveTabSnapshot\"]>>;\n      try { before = ").replace(");", "); } catch {}"))],
  ["saveTabSnapshot with .catch on the next line", POOL, at(SNAP, (s) => s.replace(");", ")\n        .catch(() => undefined as never);"))],
  ["saveTabSnapshot in a block comment with no leading *", POOL, at(SNAP, (s) => `/*\n      ${s}\n      */`)],
  // one call per allow marker; markers in strings are not markers
  ["second call on an allowed TypeScript line", "packages/shared/src/browser-launcher.ts", at(/spawnSync\("taskkill".*;/, (s) => `${s} process.kill(pid, "SIGKILL");`)],
  ["second call on an allowed shell line", "scripts/deploy-linux.sh", at(/"\$\{systemctl\[@\]\}" --user restart ma-browser-daemon/, (s) => `${s} && pkill -f chromium`)],
  ["allow marker inside a template string", "packages/daemon/src/command-dispatch.ts", (t) => `${t}\nconst s = \`ma-guard: allow — hidden in a template string\`; process.kill(browserPid, "SIGTERM");\n`],
  ["allow marker inside a plain string", "packages/daemon/src/command-dispatch.ts", (t) => `${t}\nconst s = "ma-guard: allow — hidden in a plain string"; process.kill(browserPid, "SIGTERM");\n`],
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

const same = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
if (process.argv[1] && same(pathToFileURL(resolve(process.argv[1])).href, import.meta.url)) {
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
