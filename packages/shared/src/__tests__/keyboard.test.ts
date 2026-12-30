import { execFileSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { errorInfoProblems } from "../errors.js";
import { hasControlChar, keyComboProblem, keyPressPlan, parseKeyCombo, type KeyEvent } from "../keyboard.js";

const plan = (key: string, modifiers: string[] = []) => {
  const events = keyPressPlan(key, modifiers);
  assert.ok(Array.isArray(events), JSON.stringify(events));
  return events as KeyEvent[];
};

test("parseKeyCombo splits modifiers from the main key, and + itself can be the key", () => {
  assert.deepEqual(parseKeyCombo("Enter"), { key: "Enter", modifiers: [] });
  assert.deepEqual(parseKeyCombo("Control+Shift+Tab"), { key: "Tab", modifiers: ["Control", "Shift"] });
  assert.deepEqual(parseKeyCombo("Control++"), { key: "+", modifiers: ["Control"] });
  assert.deepEqual(parseKeyCombo("+"), { key: "+", modifiers: [] });
});

test("keys carry the real code and keyCode; Enter types \\r so it submits and adds newlines", () => {
  const [down, up] = plan("Enter");
  assert.deepEqual(down, { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers: 0, text: "\r", unmodifiedText: "\r" });
  assert.equal(up.type, "keyUp");
  const back = plan("Backspace");
  assert.deepEqual(back.map((e) => [e.type, e.code, e.windowsVirtualKeyCode, e.text]), [["rawKeyDown", "Backspace", 8, undefined], ["keyUp", "Backspace", 8, undefined]]);
  // A character is one keyDown with its text: no extra char event that would type it twice.
  assert.deepEqual(plan("x").map((e) => [e.type, e.code, e.windowsVirtualKeyCode, e.text]), [["keyDown", "KeyX", 88, "x"], ["keyUp", "KeyX", 88, undefined]]);
  assert.deepEqual(plan("Space")[0].text, " ");
  assert.deepEqual(plan("中")[0].text, "中");
});

test("modifiers go down first and up last, with their bits on the main key", () => {
  const shiftTab = plan("Tab", ["Shift"]);
  assert.deepEqual(shiftTab.map((e) => [e.type, e.key, e.modifiers]), [
    ["rawKeyDown", "Shift", 8], ["rawKeyDown", "Tab", 8], ["keyUp", "Tab", 8], ["keyUp", "Shift", 0],
  ]);
  // A modifier pressed alone, or as the last key, carries its own bit on keydown and not on keyup.
  assert.deepEqual(plan("Control").map((e) => [e.type, e.key, e.modifiers]), [["rawKeyDown", "Control", 2], ["keyUp", "Control", 0]]);
  assert.deepEqual(plan("Shift", ["Control"]).map((e) => [e.type, e.key, e.modifiers]), [
    ["rawKeyDown", "Control", 2], ["rawKeyDown", "Shift", 10], ["keyUp", "Shift", 2], ["keyUp", "Control", 0],
  ]);
  const selectAll = plan("a", ["Control"]);
  const main = selectAll[1];
  // Control+a types nothing and asks for select-all, where modifiers alone would not.
  assert.deepEqual([main.type, main.code, main.windowsVirtualKeyCode, main.modifiers, main.text, main.commands], ["rawKeyDown", "KeyA", 65, 2, undefined, ["selectAll"]]);
  assert.equal(plan("a", ["Shift"])[1].text, "A");
  assert.equal(plan("v", ["Control"])[1].commands, undefined, "no paste command, so no double paste");
});

test("a wrong key name is rejected with the correct spelling, worded like every other error", () => {
  const cases: [string, string][] = [["Esc", "ma-browser press Escape"], ["Ctrl+enter", "ma-browser press Control+Enter"], ["Control+Control+a", "ma-browser press Control+a"], ["Control+Control", "ma-browser press Control"], ["Ctrl+Ctrl+a", "ma-browser press Control+a"], ["Ctrl+Ctrl+Ctrl+a", "ma-browser press Control+a"], ["shift+Ctrl+Ctrl+a", "ma-browser press Shift+Control+a"], ["Ctrl+ ", "ma-browser press Control+Space"], ["Ctrl+;", "ma-browser press 'Control+;'"], ["Ctrl+'", "ma-browser press 'Control+'\\'''"], ["enter", "ma-browser press Enter"], ["Ctrl+a", "ma-browser press Control+a"], ["shift+Tab", "ma-browser press Shift+Tab"], ["Return", "ma-browser press Enter"]];
  for (const [written, action] of cases) {
    const problem = keyComboProblem(written);
    assert.ok(problem, written);
    assert.equal(problem.action, action, written);
    assert.deepEqual(errorInfoProblems(problem), [], written);
  }
  // A correction is said once, however often the misspelling repeats.
  assert.equal(keyComboProblem("shift+Ctrl+Ctrl+a")!.hint, "键名写法不对（区分大小写）：“shift”应写成“Shift”，“Ctrl”应写成“Control”，修饰键“Control”写了两次，每个只写一次。");
  assert.equal(keyComboProblem("Ctrl+Ctrl+Ctrl+a")!.hint, "键名写法不对：“Ctrl”应写成“Control”，修饰键“Control”写了两次，每个只写一次。");
  assert.match(keyComboProblem("enter")!.hint, /区分大小写/);
  assert.doesNotMatch(keyComboProblem("Esc")!.hint, /区分大小写/);
  assert.deepEqual(keyComboProblem(""), keyPressPlan(""), "a missing key is one error, whichever path checks it");
  for (const written of ["Foo", "Hyper+x", ""]) {
    const problem = keyComboProblem(written);
    assert.ok(problem, written);
    assert.deepEqual(errorInfoProblems(problem), [], written);
  }
  // Every action pastes into a shell as is: the argument the shell passes is a correct key.
  for (const ch of Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i))) {
    const action = keyComboProblem(`Ctrl+${ch}`)!.action;
    const arg = execFileSync("sh", ["-c", `printf %s ${action.replace(/^ma-browser press /, "")}`], { encoding: "utf8" });
    assert.equal(keyComboProblem(arg), null, `${JSON.stringify(ch)}: ${action} passes ${JSON.stringify(arg)}`);
  }
  for (const ok of ["Enter", "Shift+Tab", "Control+a", "F5", "ArrowDown", "Control++", "é"]) assert.equal(keyComboProblem(ok), null, ok);
});

/** Sentences of a hint, split as a reader sees them (also after the opening colon). */
const sentencesOf = (hint: string) => hint.split(/[。；！？，：\n]/).map((x) => x.trim()).filter(Boolean);

test("each correction and each repeated modifier is said once in the hint (R21c)", () => {
  const cases: [string, string, string][] = [
    ["Ctrl+Ctrl", "ma-browser press Control", "键名写法不对：“Ctrl”应写成“Control”，修饰键“Control”写了两次，每个只写一次。"],
    ["Ctrl+Ctrl+Ctrl", "ma-browser press Control", "键名写法不对：“Ctrl”应写成“Control”，修饰键“Control”写了两次，每个只写一次。"],
    ["ctrl+ctrl", "ma-browser press Control", "键名写法不对：“ctrl”应写成“Control”，修饰键“Control”写了两次，每个只写一次。"],
    ["shift+shift", "ma-browser press Shift", "键名写法不对（区分大小写）：“shift”应写成“Shift”，修饰键“Shift”写了两次，每个只写一次。"],
    ["alt+alt", "ma-browser press Alt", "键名写法不对（区分大小写）：“alt”应写成“Alt”，修饰键“Alt”写了两次，每个只写一次。"],
    ["meta+meta", "ma-browser press Meta", "键名写法不对（区分大小写）：“meta”应写成“Meta”，修饰键“Meta”写了两次，每个只写一次。"],
    ["cmd+cmd", "ma-browser press Meta", "键名写法不对：“cmd”应写成“Meta”，修饰键“Meta”写了两次，每个只写一次。"],
    ["shift+Ctrl+Ctrl", "ma-browser press Shift+Control", "键名写法不对（区分大小写）：“shift”应写成“Shift”，“Ctrl”应写成“Control”，修饰键“Control”写了两次，每个只写一次。"],
    ["alt+shift+shift", "ma-browser press Alt+Shift", "键名写法不对（区分大小写）：“alt”应写成“Alt”，“shift”应写成“Shift”，修饰键“Shift”写了两次，每个只写一次。"],
    ["Control+Control+Shift+Shift+a", "ma-browser press Control+Shift+a", "键名写法不对：修饰键“Control”“Shift”各写了两次，每个只写一次。"],
    ["Alt+Alt+Meta+Meta+Control+Control+x", "ma-browser press Alt+Meta+Control+x", "键名写法不对：修饰键“Alt”“Meta”“Control”各写了两次，每个只写一次。"],
    ["Alt+alt+alt+Shift+shift+del", "ma-browser press Alt+Shift+Delete", "键名写法不对（区分大小写）：“alt”应写成“Alt”，“shift”应写成“Shift”，“del”应写成“Delete”，修饰键“Alt”“Shift”各写了两次，每个只写一次。"],
  ];
  for (const [written, action, hint] of cases) {
    const problem = keyComboProblem(written)!;
    assert.equal(problem.hint, hint, written);
    assert.equal(problem.action, action, written);
    const sentences = sentencesOf(problem.hint);
    assert.equal(new Set(sentences).size, sentences.length, `${written}: ${problem.hint}`);
    assert.deepEqual(errorInfoProblems(problem), [], written);
  }
});

test("a control character is no key name: one-line error, the common names, and --help (R21c)", () => {
  for (const written of ["Ctrl+\n", "Ctrl+\t", "\t", "Ctrl+\r", "Ctrl+\0", "Ctrl+\x7f", "\n+a", "Control+\x1b"]) {
    const problem = keyComboProblem(written)!;
    assert.ok(problem, JSON.stringify(written));
    assert.match(problem.error, /^Unknown key name: "\\(?:[ntr]|u00[0-7][0-9a-f])"$/, JSON.stringify(written));
    assert.equal(hasControlChar(`${problem.error}${problem.hint}${problem.action}`), false, JSON.stringify(written));
    assert.equal(problem.action, "ma-browser --help");
    assert.deepEqual(errorInfoProblems(problem), [], JSON.stringify(written));
  }
  // Never pressed either.
  assert.ok(!Array.isArray(keyPressPlan("\t")));
});

test("a quoted non-ASCII key in the action passes the checker (R21c)", () => {
  const problem = keyComboProblem("Ctrl+中")!;
  assert.equal(problem.action, "ma-browser press 'Control+中'");
  assert.deepEqual(errorInfoProblems(problem), []);
});
