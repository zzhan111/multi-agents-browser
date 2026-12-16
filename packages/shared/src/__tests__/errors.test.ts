import { test } from "node:test";
import assert from "node:assert/strict";

import { browserDownRecovery, errorResponse, explainError, withErrorInfo } from "../errors.js";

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
