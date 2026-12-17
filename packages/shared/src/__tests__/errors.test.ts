import { test } from "node:test";
import assert from "node:assert/strict";

import { browserDownRecovery, errorResponse, explainError, withErrorInfo } from "../errors.js";
import { hintProblem } from "./hint-language.js";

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
  assert.match(hintProblem("先 snapshot。先 snapshot。") ?? "", /repeated/);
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
