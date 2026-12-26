import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultUserDataDirs, isDefaultUserDataDir, isIsolatedUserDataDir, sameUserDataDir } from "../process-hints.js";

test("a trailing separator, backslash or slash, does not make another profile directory", () => {
  const dir = String.raw`C:\Users\me\AppData\Local\ma\profile`;
  for (const end of ["\\", "\\\\", "/", "\\/"]) {
    assert.ok(sameUserDataDir(dir + end, dir), JSON.stringify(dir + end));
  }
  assert.ok(!sameUserDataDir(`${dir}|/`, dir), "a vertical bar is part of the name");
  assert.ok(!sameUserDataDir(String.raw`C:\Users\me\other\ `.trim(), dir));
});

test("the everyday profile stays the everyday profile with a backslash at its end", () => {
  const [everyday] = defaultUserDataDirs();
  for (const end of ["", "/", "\\"]) {
    assert.ok(isDefaultUserDataDir(everyday + end), JSON.stringify(everyday + end));
    assert.ok(!isIsolatedUserDataDir(everyday + end));
  }
});
