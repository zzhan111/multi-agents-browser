import { test } from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";

import { wrapEvalScript } from "../command-dispatch.js";
import { recoveryHint } from "../command-health.js";

const run = (script: string) => runInNewContext(wrapEvalScript(script), {});

test("eval: expressions stay as is; statements run in an async IIFE", async () => {
  assert.equal(wrapEvalScript("document.title"), "document.title");
  assert.equal(wrapEvalScript("({ a: 1 })"), "({ a: 1 })", "object literal stays an expression");
  assert.equal(await run("const a = 1;\nconst b = 2;\nreturn a + b"), 3);
  assert.equal(await run("let x = 2"), undefined, "a declaration yields no value");
  assert.equal(await run("await Promise.resolve(7)"), 7);
  assert.equal(await run("if (true) { return 'y' }"), "y");
  assert.equal(wrapEvalScript("const = ;"), "const = ;", "unparseable code is sent as is so the page reports it");
});

test("recovery hints name the Windows tray only on Windows", () => {
  for (const kind of ["cdp_connect", "cdp", undefined] as const) {
    assert.doesNotMatch(recoveryHint("degraded", kind, 0, "linux"), /Windows|tray|托盘/i);
  }
  assert.doesNotMatch(recoveryHint("disconnected", undefined, 0, "linux"), /Windows|tray|托盘/i);
  assert.doesNotMatch(recoveryHint("stalled", undefined, 60_000, "linux"), /Windows|tray|托盘/i, "event-loop hint too");
  assert.match(recoveryHint("disconnected", undefined, 0, "win32"), /托盘/);
});
