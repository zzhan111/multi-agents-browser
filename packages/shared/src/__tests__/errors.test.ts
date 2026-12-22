import { test } from "node:test";
import assert from "node:assert/strict";

import { browserDownRecovery, errorResponse, explainError, withErrorInfo } from "../errors.js";
import { errorInfoProblems, hintProblem } from "../errors.js";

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
