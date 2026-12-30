import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { browserDownRecovery, errorResponse, explainError, withErrorInfo } from "../errors.js";
import { errorInfoProblems, hintProblem, shellArg } from "../errors.js";

test("a bare daemon error gets hint, action and code; given fields win", () => {
  const disconnected = withErrorInfo({ id: "1", success: false, error: "Chrome not connected (CDP at 127.0.0.1:9222): CDP WebSocket closed unexpectedly" });
  assert.equal(disconnected.code, "cdp_disconnected");
  assert.ok(disconnected.hint && disconnected.action !== undefined);
  assert.equal(withErrorInfo({ id: "2", success: false, error: "Unknown ref: 4. Run snapshot first." }).code, "unknown_ref");
  const kept = withErrorInfo({ id: "3", success: false, error: "Tab not found: x", hint: "mine", action: "", code: "custom" });
  assert.deepEqual([kept.hint, kept.action, kept.code], ["mine", "", "custom"]);
  const okResp = { id: "4", success: true };
  assert.equal(withErrorInfo(okResp), okResp, "successes pass through untouched");
});

test("errorResponse carries all four fields", () => {
  assert.deepEqual(errorResponse("i", "outcome_unknown", "e", "h", "a"), { id: "i", success: false, error: "e", hint: "h", action: "a", code: "outcome_unknown" });
  assert.equal(errorResponse("i", "x", "e", "h").action, "");
});

test("a disconnect is never explained as a wedged tab, and only Windows hears about the tray", () => {
  const info = explainError("Command \"eval\" could not finish: Chrome disconnected (CDP at 127.0.0.1:1: CDP WebSocket closed unexpectedly)");
  assert.equal(info.code, "cdp_disconnected");
  assert.doesNotMatch(info.hint, /卡住|wedged/);
  assert.doesNotMatch(JSON.stringify(browserDownRecovery("linux")), /Windows|托盘|tray/i);
  assert.match(browserDownRecovery("win32").hint, /托盘/);
});

test("the hint checker catches the batch 2 mixed-language timeout hint", () => {
  const batch2 = "The browser stopped answering CDP calls. Dismiss any open dialog (`ma-browser dialog accept`) or 标签 a1f3 不是当前会话打开的，可能是用户的页面在忙（例如导出报表），不要关闭它；稍后再试，或告诉用户; if it persists, restart the browser.";
  assert.match(hintProblem(batch2) ?? "", /English prose/);
  assert.match(hintProblem("先 snapshot。先 snapshot。") ?? "", /repeats/);
  // A sentence repeated after an opening colon is still a repeat (R21c).
  assert.match(hintProblem("键名写法不对：“Ctrl”应写成“Control”，“Ctrl”应写成“Control”。") ?? "", /repeats/);
  assert.equal(hintProblem("先用 ma-browser tab close --id a1f3 关掉它，或打开 https://x.test/a b 再试。"), null, "commands and URLs are not prose");
});

test("every shared error hint is plain Chinese, said once", () => {
  const samples = [
    "Chrome not connected (CDP at 127.0.0.1:1): closed", "Cannot reach the daemon at http://127.0.0.1:1", "Stale ref @3",
    "Unknown ref: 4. Run snapshot first.", "No element matches selector: #x", "Browser not attached: 9", "Tab not found: x",
    "Tab a1 is exclusively held", "Command timed out", "eval requires eval permission", "x is not supported", "Missing url", "something else",
  ];
  const hints = [
    ...samples.map((e) => explainError(e).hint),
    browserDownRecovery("linux").hint,
    browserDownRecovery("win32").hint,
  ];
  for (const hint of hints) assert.equal(hintProblem(hint), null, hint);
});

test("the error checker catches advice in any case and imperative clauses, not technical causes", () => {
  const advice = [
    "try: ma-browser tab list", "run: ma-browser status",
    "The daemon answered without install status — it predates this MCP server. Restart the daemon (ma-browser daemon stop, then retry)",
    "Nothing is listening on 127.0.0.1:9. Start Chrome with --remote-debugging-port=9",
    "Browser b1 can't be detached; stop the daemon instead",
    "File a.pdf does not match accept=\"image/*\" (use --force to upload anyway)",
    "Tab a1 has no persistent binding — claim it with an intent first",
    "Invalid name: use letters, numbers, _ or -",
  ];
  for (const error of advice) assert.notDeepEqual(errorInfoProblems({ error }), [], error);
  const causes = [
    "site run: missing argument: name", "Missing argument: target", "Upload failed: file not found /tmp/a", "Set-Cookie header missing",
    "Use of eval is not allowed in read-only scope", "Attach to b1 was cancelled", "Command timed out after 3000ms",
  ];
  for (const error of causes) assert.deepEqual(errorInfoProblems({ error }), [], error);
});

test("the hint checker sees prose inside backticks and after a command; action is one command line", () => {
  assert.match(hintProblem("用 `please restart the browser now` 试试。") ?? "", /English prose/);
  assert.equal(hintProblem("运行 `ma-browser tab list` 看看，或者看 `BB_SESSION_SCOPE`。"), null);
  assert.match(hintProblem("运行 ma-browser status and then restart the browser 再试。") ?? "", /English prose/);
  assert.match(hintProblem("先 snapshot 一下，先 snapshot 一下。") ?? "", /repeats/);
  assert.deepEqual(errorInfoProblems({ action: "systemctl --user restart ma-browser-daemon" }), []);
  assert.deepEqual(errorInfoProblems({ action: "browser_snapshot" }), []);
  assert.deepEqual(errorInfoProblems({ action: "chmod 600 /home/u/.bb-browser/remotes/win.token" }), []);
  assert.deepEqual(errorInfoProblems({ action: "ls -ld /tmp/ma-browser-ssh-1000" }), []);
  assert.notDeepEqual(errorInfoProblems({ action: "ma-browser status\nma-browser tab list" }), []);
  assert.notDeepEqual(errorInfoProblems({ action: "restart the daemon" }), []);
  // Non-ASCII text is allowed only inside quotes (R21c): a key such as 中 in press.
  assert.deepEqual(errorInfoProblems({ action: "ma-browser press 'Control+中'" }), []);
  assert.deepEqual(errorInfoProblems({ action: 'ma-browser press "Control+中"' }), []);
  assert.notDeepEqual(errorInfoProblems({ action: "ma-browser press Control+中" }), []);
  assert.notDeepEqual(errorInfoProblems({ action: "ma-browser press 'Control+\n'" }), []);
});

test("an action is one command that pastes into a shell as is (R21d, 54 constructed actions)", () => {
  // Table A: violations before e9b91c0; only the three quoted keys pass.
  const a: [string, boolean][] = [
    ["ma-browser press 'Control+中'", true],
    ['ma-browser press "Control+中"', true],
    ["ma-browser press '中'", true],
    ["ma-browser press 'x' Control+中 'y'", false],
    ['ma-browser press "x" Control+中 "y"', false],
    ["ma-browser press 'x' Control+中 '", false],
    ["ma-browser press '' Control+中 '", false],
    ["ma-browser press 'x' 然后重试 'y'", false],
    ['ma-browser press "" 然后重试 "', false],
    ["ma-browser press 'Control+中'; ls", false],
    ["ma-browser press 'Control+中' && rm x", false],
    ["ma-browser press 'Control+中' | cat", false],
    ["ma-browser press 'Control+中' `echo b`", false],
    ["ma-browser press 'x' '然后重试'", false],
    ["ma-browser status '请先登录再重试'", false],
    ['ma-browser press "请先重启浏览器"', false],
  ];
  // Table B: passed before and after e9b91c0; only the && recovery command is fine.
  const b: [string, boolean][] = [
    ["ma-browser press é", false],
    ["ma-browser press Control+é", false],
    ["ma-browser press あ", false],
    ["ma-browser press 한", false],
    ["ma-browser press 🔥", false],
    ["ma-browser press a; ls", false],
    ["ma-browser press a && rm x", false],
    ["ma-browser press a | cat", false],
    ["ma-browser press a `echo b`", false],
    ["ma-browser press a $(id)", false],
    ["ma-browser press a || true", false],
    ["ma-browser daemon shutdown && ma-browser tab list", true],
    ["ma-browser press 'a\rb'", false],
    ["ma-browser press 'a\tb'", false],
    ["ma-browser press 'a\u0000b'", false],
    ["ma-browser press 'a\u007fb'", false],
    ["ma-browser press 'a", false],
    ['ma-browser press "a', false],
  ];
  // Table C: unchanged.
  const c: [string, boolean][] = [
    ["ma-browser press 'Control+é'", true],
    ["ma-browser press 'Control+;'", true],
    ["ma-browser press Control+中", false],
    ["ma-browser press 中", false],
    ["ma-browser press 'a\nb'", false],
    ['ma-browser press "a\nb"', false],
    ["ma-browser press 'Control+\n'", false],
    ["restart the daemon", false],
    ["rm -rf /tmp/x", false],
    ["curl http://127.0.0.1:19824/status", false],
    ["请先登录", false],
    ["foo_bar", false],
    ["ma-browser status\nma-browser tab list", false],
    ["ma-browser press a\necho hi", false],
    ["ma-browser press 'Control+中'\nma-browser tab list", false],
    ["ma-browser press 'x' 然后重试", false],
    ["ma-browser open https://a.test 然后登录", false],
    ['ma-browser open "https://a.test" 然后点击 "登录"', false],
    ["ma-browser press 'Control+中", false],
    ['ma-browser press "Control+中', false],
  ];
  assert.equal(a.length + b.length + c.length, 54);
  for (const [action, ok] of [...a, ...b, ...c]) {
    assert.equal(errorInfoProblems({ action }).length === 0, ok, JSON.stringify(action));
  }
});

test("an action follows the final quoting rules (R21e: its 91 constructed actions, 27 of them findings)", () => {
  // From the R21e evidence (16-checker-audit.json); the expected result is the final rule's.
  const cases: [string, string, boolean][] = [
    ["E01", "ma-browser press 'a'\\''b'", true], // R21e finding
    ["E02", "ma-browser press 'Control+'\\'''", true], // R21e finding
    ["E03", "ma-browser press \\' ; echo PWNED # '", false], // R21e finding
    ["E04", "ma-browser press \\' ; echo PWNED \\'", false], // R21e finding
    ["E05", "ma-browser press \\\" ; echo PWNED # \"", false], // R21e finding
    ["E06", "ma-browser press \\\" ; echo PWNED \\\"", false], // R21e finding
    ["E07", "ma-browser press \\' $(echo PWNED) \\'", false], // R21e finding
    ["E08", "ma-browser press \\' `echo PWNED` \\'", false], // R21e finding
    ["E09", "ma-browser press \\' | cat \\'", false], // R21e finding
    ["E10", "ma-browser press \\' && pwned \\'", false], // R21e finding
    ["E11", "ma-browser press \\' || pwned \\'", false], // R21e finding
    ["E12", "ma-browser press \\' & pwned \\'", false], // R21e finding
    ["E13", "ma-browser press \\' \u4e2d \\'", false], // R21e finding
    ["E14", "ma-browser press \"a\\\"", false], // R21e finding
    ["E15", "ma-browser press \"a\\\"b\"", true], // R21e finding
    ["E16", "ma-browser press \"a\\\" && ma-browser status \\\"\\\"", false], // R21e finding
    ["E17", "ma-browser press a\\ b", true],
    ["E18", "ma-browser press a\\;pwned", false],
    ["E19", "ma-browser press a\\", false], // R21e finding
    ["E20", "ma-browser press $'\\n'", false], // R21e finding
    ["E21", "ma-browser press $'\\'' ; echo PWNED # '", false], // R21e finding
    ["E22", "ma-browser press <(echo PWNED)", false], // R21e finding
    ["E23", "ma-browser press >(cat)", false], // R21e finding
    ["E24", "ma-browser press a&&ma-browser press b", true], // R21e finding
    ["E25", "ma-browser status  && ma-browser tab list", true],
    ["E26", "ma-browser status &&  ma-browser tab list", true], // R21e finding
    ["E27", "ma-browser status\t&&\tma-browser tab list", false],
    ["E28", "&& ma-browser status", false],
    ["E29", " && ma-browser status", false],
    ["E30", "ma-browser status &&", false],
    ["E31", "ma-browser status && ", false],
    ["E32", "ma-browser status &", false],
    ["E33", "ma-browser status & ma-browser tab list", false],
    ["E34", "ma-browser status &&& ma-browser tab list", false],
    ["E35", "ma-browser status && curl http://127.0.0.1", false],
    ["E36", "ma-browser daemon shutdown && ma-browser tab list && ma-browser status", true],
    ["E37", "ma-browser press 'a && b'", true],
    ["E38", "ma-browser press \"a && b\"", true],
    ["E39", "ma-browser press 'a && ma-browser status", false],
    ["E40", "ma-browser press 'a && 'b'", false],
    ["E41", "ma-browser press 'a' && ma-browser press 'b'", true],
    ["E42", "ma-browser press \"$(echo PWNED)\"", false],
    ["E43", "ma-browser press \"`echo PWNED`\"", false],
    ["E44", "ma-browser press \"${VAR}\"", false], // batch 6 item 10: $ expands in double quotes
    ["E45", "ma-browser press \"$VAR\"", false], // batch 6 item 10
    ["E46", "ma-browser press ${VAR}", false], // batch 6 item 10
    ["E47", "ma-browser press $VAR", false], // batch 6 item 10
    ["E48", "ma-browser press '$(echo PWNED)'", true],
    ["E49", "ma-browser press '`echo PWNED`'", true],
    ["E50", "ma-browser open ~/test.html", false], // batch 6 item 10
    ["E51", "ma-browser upload #f *.txt", false], // batch 6 item 10
    ["E52", "ma-browser press !a", false], // batch 6 item 10
    ["E53", "ma-browser status # comment", false], // batch 6 item 10
    ["E54", "ma-browser status # && ma-browser tab list", false], // batch 6 item 10
    ["E55", "ma-browser status > out.txt", false], // batch 6 item 10: no redirection
    ["E56", "ma-browser status < in.txt", false], // batch 6 item 10
    ["E57", "ma-browser status >> out.txt", false], // batch 6 item 10
    ["E58", "ma-browser status 2>&1", false],
    ["E59", "ma-browser status || ma-browser tab list", false],
    ["E60", "ma-browser status ;; ma-browser tab list", false],
    ["E61", "ma-browser status\rma-browser tab list", false],
    ["E62", "ma-browser press \"a\rb\"", false],
    ["E63", "ma-browser press a\u0000b", false],
    ["E64", "ma-browser press a\u007fb", false],
    ["E65", "ma-browser press \u3000", false],
    ["E66", "ma-browser press '\u3000'", true],
    ["E67", "ma-browser press \u200b", false],
    ["E68", "ma-browser press '\u200b'", true],
    ["E69", "ma-browser press \ufeff", false],
    ["E70", "ma-browser press '\ufeff'", true],
    ["E71", "ma-browser press e\u0301", false],
    ["E72", "ma-browser press 'e\u0301'", true],
    ["E73", "ma-browser press '\u00e9'", true],
    ["E74", "ma-browser press '\ud83d\udd25'", true],
    ["E75", "ma-browser press '\ud83d\udc68\u200d\ud83d\udc69\u200d\ud83d\udc67\u200d\ud83d\udc66'", false],
    ["E76", "ma-browser press '\u3042'", true],
    ["E77", "ma-browser press '\ud55c'", true],
    ["E78", "ma-browser press '\u4e2d''\u6587'", false], // R21e finding
    ["E79", "ma-browser status '\u8bf7' '\u5148' '\u767b' '\u5f55'", false], // R21e finding
    ["E80", "ma-browser press abc'", false],
    ["E81", "ma-browser press abc\"", false],
    ["E82", "ma-browser press ''", true],
    ["E83", "ma-browser press \"\"", true],
    ["E84", "ma-browser press 'a''b'", true],
    ["E85", "./ma-browser status", false],
    ["E86", "/bin/ma-browser status", false],
    ["E87", "ma-browser status ", true],
    ["E88", " ma-browser status", true], // rules: allowed (R21e expected otherwise)
    ["E89", "VAR=1 ma-browser status", true],
    ["E90", "VAR='a b' ma-browser status", true], // R21e finding
    ["E91", "bash -c 'echo PWNED; pwned'", true], // R21e finding; bash is a known program, so the rules allow it (batch 4)
  ];
  assert.equal(cases.length, 91);
  for (const [id, action, ok] of cases) assert.equal(errorInfoProblems({ action }).length === 0, ok, `${id} ${JSON.stringify(action)}`);
});

test("an action joined from shellArg() passes the checker, and bash gets back exactly the words (batch 6 item 10)", () => {
  // The values a user can put into an action: --browser, a URL, an adapter domain, --remote, remote.ssh, paths.
  const values = ["; echo PWNED", "a b", "/tmp/dir with space/x", "it's 'quoted'", "Control+'", "$(echo PWNED)", "`echo PWNED`", "x && echo PWNED", "~/x", "*", "!a", "#c", "a>b", "<x", "-", "", "https://a.example/?q=1&r=2"];
  const dir = mkdtempSync(join(tmpdir(), "ma-shellarg-"));
  try {
    for (const value of values) {
      // As mcp/src/index.ts builds its site action: every word through shellArg.
      const action = ["ma-browser", "site", "run", value].map(shellArg).join(" ");
      assert.deepEqual(errorInfoProblems({ action }), [], action);
      // Pasted into bash in a scratch directory, with ma-browser standing in as a printer of its arguments.
      const out = execFileSync("bash", ["-c", `ma-browser() { printf '%s\\n' "$@"; }; ${action}`], { cwd: dir, encoding: "utf8" });
      assert.equal(out, ["site", "run", value].map((w) => `${w}\n`).join(""), action);
      assert.deepEqual(readdirSync(dir), [], `${action} wrote no file`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("assignments follow POSIX names; a quoted value in the error is not advice (batch 6 item 10)", () => {
  for (const action of ["VAR= ma-browser status", "VAR=1  ma-browser status", "VAR1=a ma-browser status", "_v=1 ma-browser status", "lower=1 ma-browser status"]) {
    assert.deepEqual(errorInfoProblems({ action }), [], action);
  }
  for (const action of ["1VAR=a ma-browser status", "V-AR=a ma-browser status"]) assert.notDeepEqual(errorInfoProblems({ action }), [], action);
  assert.deepEqual(errorInfoProblems({ error: 'Unknown remote "please"' }), []);
  assert.deepEqual(errorInfoProblems({ error: 'Unknown remote "make sure; then retry"' }), []);
  assert.notDeepEqual(errorInfoProblems({ error: "Unknown remote; please check it" }), []);
});

test("a quote or escape in a variable name or program name is no assignment or known program (R21f)", () => {
  const refused = [
    // R21f N77-N84: bash runs ./pwned=1 or a=1, not ma-browser.
    "'./pwned'=1 ma-browser status",
    "''=1 ma-browser status",
    "\\a=1 ma-browser status",
    "FOO'bar'=1 ma-browser status",
    "A\\B=1 ma-browser status",
    "ma-browser status && './pwned'=1 ma-browser tab list",
    '"./pwned"=1 ma-browser status',
    "\\.\\/\\p\\w\\n\\e\\d=1 ma-browser status",
    // A quoted or escaped piece next to a program name does not spell a known program.
    "'m'a-browser status",
    "s'h' -c x",
    "ma-browser'x' status",
    "ma-browser\\x status",
    '"ma-browser" status',
    "\\ma-browser status",
  ];
  for (const action of refused) assert.notDeepEqual(errorInfoProblems({ action }), [], action);
  for (const action of ["VAR='a b' ma-browser status", 'VAR="a b" ma-browser status', "VAR=a\\ b ma-browser status", "ma-browser press 'x'"]) {
    assert.deepEqual(errorInfoProblems({ action }), [], action);
  }
});
