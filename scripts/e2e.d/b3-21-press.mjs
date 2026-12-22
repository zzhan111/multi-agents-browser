// Batch 3 item 21: press works like a real keyboard, over the CLI and over MCP.
// Each case resets a loopback fixture page, sets focus and caret with eval,
// presses one key, then reads the page's state and the keydown it received.
// Every case is reported (so a run on old code lists what fails), then asserted.
import assert from "node:assert/strict";
import { cliText, mcpClient, servePages } from "./lib/helpers.mjs";
import { closeTabsOn } from "./lib/targeting.mjs";

// The wording rule from this checkout's build (also when testing another dist).
const { errorInfoProblems } = await import(new URL("../../packages/shared/dist/index.js", import.meta.url).href);

const page = `<!doctype html><title>keys21</title>
<form id="form"><input id="fi" name="q" value="hello"><button id="fb" type="submit">Go</button></form>
<input id="in" value="hello">
<textarea id="ta">hello</textarea>
<div id="ce" contenteditable="true">hello</div>
<input id="search" value="query">
<a id="link" href="#linked">link</a>
<dialog id="dlg"><button id="dlgbtn">ok</button></dialog>
<select id="sel"><option>one</option><option>two</option><option>three</option></select>
<button id="b1">1</button><button id="b2">2</button><button id="b3">3</button>
<script>
  window.keys = [];
  window.ups = [];
  const rec = (list) => (e) => list.push({ key: e.key, code: e.code, keyCode: e.keyCode, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, altKey: e.altKey, metaKey: e.metaKey });
  document.addEventListener("keydown", rec(keys), true);
  document.addEventListener("keyup", rec(ups), true);
  document.getElementById("form").addEventListener("submit", (e) => { e.preventDefault(); window.submitted = (window.submitted || 0) + 1; });
  document.getElementById("search").addEventListener("keydown", (e) => { if (e.key === "Enter") window.searched = e.target.value; });
</script>`;

const caret = (id, start, end = start) => `(() => { const el = document.getElementById(${JSON.stringify(id)}); el.focus(); el.setSelectionRange(${start}, ${end}); })()`;
const ceCaret = (where) => `(() => { const el = document.getElementById("ce"); el.focus(); const s = getSelection();
  ${where === "all" ? "s.selectAllChildren(el);" : `s.collapse(el.firstChild, ${where === "start" ? "0" : "el.firstChild.length"});`} })()`;
const focus = (id) => `document.getElementById(${JSON.stringify(id)}).focus()`;
const value = (id) => `document.getElementById(${JSON.stringify(id)}).value`;
const caretOf = (id) => `[document.getElementById(${JSON.stringify(id)}).selectionStart, document.getElementById(${JSON.stringify(id)}).selectionEnd]`;
const kd = (key, code, keyCode, mods = {}) => ({ key, code, keyCode, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, ...mods });

// [name, setup, keys pressed in order, state expression, expected state, expected keydown of the last key]
const cases = [
  ["input Backspace, caret at end", caret("in", 5), ["Backspace"], value("in"), "hell", kd("Backspace", "Backspace", 8)],
  ["input Backspace, all selected", caret("in", 0, 5), ["Backspace"], value("in"), "", kd("Backspace", "Backspace", 8)],
  ["input Delete, caret at end (nothing after it)", caret("in", 5), ["Delete"], value("in"), "hello", kd("Delete", "Delete", 46)],
  ["input Delete, caret at start", caret("in", 0), ["Delete"], value("in"), "ello", kd("Delete", "Delete", 46)],
  ["input Delete, all selected", caret("in", 0, 5), ["Delete"], value("in"), "", kd("Delete", "Delete", 46)],
  ["textarea Backspace, caret at end", caret("ta", 5), ["Backspace"], value("ta"), "hell", kd("Backspace", "Backspace", 8)],
  ["textarea Backspace, all selected", caret("ta", 0, 5), ["Backspace"], value("ta"), "", kd("Backspace", "Backspace", 8)],
  ["textarea Delete, caret at end (nothing after it)", caret("ta", 5), ["Delete"], value("ta"), "hello", kd("Delete", "Delete", 46)],
  ["textarea Delete, caret at start", caret("ta", 0), ["Delete"], value("ta"), "ello", kd("Delete", "Delete", 46)],
  ["textarea Delete, all selected", caret("ta", 0, 5), ["Delete"], value("ta"), "", kd("Delete", "Delete", 46)],
  ["contenteditable Backspace, caret at end", ceCaret("end"), ["Backspace"], `document.getElementById("ce").textContent`, "hell", kd("Backspace", "Backspace", 8)],
  ["contenteditable Backspace, all selected", ceCaret("all"), ["Backspace"], `document.getElementById("ce").textContent`, "", kd("Backspace", "Backspace", 8)],
  ["contenteditable Delete, caret at end (nothing after it)", ceCaret("end"), ["Delete"], `document.getElementById("ce").textContent`, "hello", kd("Delete", "Delete", 46)],
  ["contenteditable Delete, caret at start", ceCaret("start"), ["Delete"], `document.getElementById("ce").textContent`, "ello", kd("Delete", "Delete", 46)],
  ["contenteditable Delete, all selected", ceCaret("all"), ["Delete"], `document.getElementById("ce").textContent`, "", kd("Delete", "Delete", 46)],
  ["Enter in a native form field submits", caret("fi", 5), ["Enter"], "window.submitted ?? 0", 1, kd("Enter", "Enter", 13)],
  ["Enter on a submit button submits", focus("fb"), ["Enter"], "window.submitted ?? 0", 1, kd("Enter", "Enter", 13)],
  ["Enter in a textarea adds a newline", caret("ta", 5), ["Enter"], value("ta"), "hello\n", kd("Enter", "Enter", 13)],
  ["Enter in a script-listened search box", caret("search", 5), ["Enter"], "window.searched ?? null", "query", kd("Enter", "Enter", 13)],
  ["Enter on a link follows it", focus("link"), ["Enter"], "location.hash", "#linked", kd("Enter", "Enter", 13)],
  ["Escape closes a modal dialog", `(() => { document.getElementById("dlg").showModal(); document.getElementById("dlgbtn").focus(); })()`, ["Escape"], `document.getElementById("dlg").open`, false, kd("Escape", "Escape", 27)],
  ["textarea ArrowLeft moves the caret", `(() => { const t = document.getElementById("ta"); t.value = "ab\\ncd"; t.focus(); t.setSelectionRange(5, 5); })()`, ["ArrowLeft"], caretOf("ta"), [4, 4], kd("ArrowLeft", "ArrowLeft", 37)],
  ["textarea ArrowRight moves the caret", `(() => { const t = document.getElementById("ta"); t.value = "ab\\ncd"; t.focus(); t.setSelectionRange(0, 0); })()`, ["ArrowRight"], caretOf("ta"), [1, 1], kd("ArrowRight", "ArrowRight", 39)],
  ["textarea ArrowUp moves the caret up a line", `(() => { const t = document.getElementById("ta"); t.value = "ab\\ncd"; t.focus(); t.setSelectionRange(5, 5); })()`, ["ArrowUp"], caretOf("ta"), [2, 2], kd("ArrowUp", "ArrowUp", 38)],
  ["textarea ArrowDown moves the caret down a line", `(() => { const t = document.getElementById("ta"); t.value = "ab\\ncd"; t.focus(); t.setSelectionRange(0, 0); })()`, ["ArrowDown"], caretOf("ta"), [3, 3], kd("ArrowDown", "ArrowDown", 40)],
  ["textarea Home goes to the line start", `(() => { const t = document.getElementById("ta"); t.value = "ab\\ncd"; t.focus(); t.setSelectionRange(5, 5); })()`, ["Home"], caretOf("ta"), [3, 3], kd("Home", "Home", 36)],
  ["textarea End goes to the line end", `(() => { const t = document.getElementById("ta"); t.value = "ab\\ncd"; t.focus(); t.setSelectionRange(0, 0); })()`, ["End"], caretOf("ta"), [2, 2], kd("End", "End", 35)],
  ["select ArrowDown picks the next option", focus("sel"), ["ArrowDown"], value("sel"), "two", kd("ArrowDown", "ArrowDown", 40)],
  ["select ArrowUp picks the previous option", `(() => { const s = document.getElementById("sel"); s.value = "three"; s.focus(); })()`, ["ArrowUp"], value("sel"), "two", kd("ArrowUp", "ArrowUp", 38)],
  ["Tab moves focus forward", focus("b2"), ["Tab"], "document.activeElement.id", "b3", kd("Tab", "Tab", 9)],
  ["Shift+Tab moves focus back", focus("b2"), ["Shift+Tab"], "document.activeElement.id", "b1", kd("Tab", "Tab", 9, { shiftKey: true })],
  ["Control+a selects all text and types nothing", caret("in", 5), ["Control+a"], `[${value("in")}, ...${caretOf("in")}]`, ["hello", 0, 5], kd("a", "KeyA", 65, { ctrlKey: true })],
  ["Control+a then a character replaces the text", caret("in", 5), ["Control+a", "x"], value("in"), "x", kd("x", "KeyX", 88)],
  ["Control+a then Backspace clears the text", caret("in", 5), ["Control+a", "Backspace"], value("in"), "", kd("Backspace", "Backspace", 8)],
];

// Modifier keys pressed alone or together: every keydown and keyup with its modifier state, as a real keyboard sends them.
const ctrl = ["Control", "ControlLeft", 17];
const modCases = [
  ["Control", [kd(...ctrl, { ctrlKey: true })], [kd(...ctrl)]],
  ["Shift", [kd("Shift", "ShiftLeft", 16, { shiftKey: true })], [kd("Shift", "ShiftLeft", 16)]],
  ["Alt", [kd("Alt", "AltLeft", 18, { altKey: true })], [kd("Alt", "AltLeft", 18)]],
  ["Meta", [kd("Meta", "MetaLeft", 91, { metaKey: true })], [kd("Meta", "MetaLeft", 91)]],
  ["Control+Shift",
    [kd(...ctrl, { ctrlKey: true }), kd("Shift", "ShiftLeft", 16, { ctrlKey: true, shiftKey: true })],
    [kd("Shift", "ShiftLeft", 16, { ctrlKey: true }), kd(...ctrl)]],
];

// [written, corrected key in the action, or null when there is no single correction]
const badKeys = [["Esc", "Escape"], ["enter", "Enter"], ["Ctrl+a", "Control+a"], ["Return", "Enter"], ["Foo", null], ["Hyper+x", null]];
// Wrong names with the exact error, hint and action, the same on the CLI and MCP.
const COMMON = "常用键名：Enter、Tab、Backspace、Delete、Escape、ArrowUp、ArrowDown、ArrowLeft、ArrowRight、Home、End、PageUp、PageDown、Space、F1 到 F12，或单个字符；组合键写成 Control+a、Shift+Tab。";
const exactBad = [
  ["Ctrl+enter", { error: "Unknown key name: Ctrl", hint: "键名写法不对（区分大小写）：“Ctrl”应写成“Control”，“enter”应写成“Enter”。", action: "ma-browser press Control+Enter" }],
  ["", { error: "Missing argument: key", hint: `缺少键名。${COMMON}`, action: "ma-browser --help" }],
  ["Control+Control+a", { error: "Duplicate modifier: Control", hint: "键名写法不对：修饰键“Control”写了两次，每个只写一次。", action: "ma-browser press Control+a" }],
  // A misspelled modifier written twice: its correction said once, one fully correct action.
  ["Ctrl+Ctrl+a", { error: "Unknown key name: Ctrl", hint: "键名写法不对：“Ctrl”应写成“Control”，修饰键“Control”写了两次，每个只写一次。", action: "ma-browser press Control+a" }],
  ["shift+Ctrl+Ctrl+a", { error: "Unknown key name: shift", hint: "键名写法不对（区分大小写）：“shift”应写成“Shift”，“Ctrl”应写成“Control”，修饰键“Control”写了两次，每个只写一次。", action: "ma-browser press Shift+Control+a" }],
  // Actions paste into a shell as is: the space key is named, shell characters are quoted.
  ["Ctrl+ ", { error: "Unknown key name: Ctrl", hint: "键名写法不对：“Ctrl”应写成“Control”。", action: "ma-browser press Control+Space" }],
  ["Ctrl+;", { error: "Unknown key name: Ctrl", hint: "键名写法不对：“Ctrl”应写成“Control”。", action: "ma-browser press 'Control+;'" }],
];

// R21c: misspelled and repeated modifiers, with the action each must give; every sentence once.
const repeatCases = [
  ["Ctrl+Ctrl", "Control"], ["Ctrl+Ctrl+Ctrl", "Control"], ["ctrl+ctrl", "Control"], ["shift+shift", "Shift"], ["alt+alt", "Alt"],
  ["meta+meta", "Meta"], ["cmd+cmd", "Meta"], ["shift+Ctrl+Ctrl", "Shift+Control"], ["alt+shift+shift", "Alt+Shift"],
  ["Control+Control+Shift+Shift+a", "Control+Shift+a"], ["Alt+Alt+Meta+Meta+Control+Control+x", "Alt+Meta+Control+x"],
  ["Alt+alt+alt+Shift+shift+del", "Alt+Shift+Delete"],
];
// R21c: control characters are no key names. NUL cannot be a process argument, so only MCP sends it.
const controlCases = ["Ctrl+\n", "Ctrl+\t", "\t", "Ctrl+\r", "Ctrl+\x7f", "Ctrl+\0"];
const sentencesOf = (hint) => hint.split(/[。；！？，：\n]/).map((x) => x.trim()).filter(Boolean);

export default async function (ctx) {
  const { check, cli, sleep } = ctx;
  const pages = await servePages({ "/keys": page });
  const url = `${pages.origin}/keys`;
  try {
    await check("b3 item 21: press acts like a real keyboard (CLI and MCP)", async () => {
      const mcp = await mcpClient(ctx, "b3-21-mcp");
      const report = [];
      const failures = [];
      try {
        const cliTab = (await cli("b3-21-cli", ["open", url])).data.tab;
        const mcpTab = JSON.parse((await mcp.call("browser_open", { url })).text).tab;
        await sleep(500);
        // Setup and reads go through the CLI's eval on either tab; only the press differs.
        const ev = async (tab, js) => (await cli("b3-21-cli", ["eval", js, "--tab", tab])).data.result;
        const paths = {
          cli: { tab: cliTab, press: async (key) => { const r = await cli("b3-21-cli", ["press", key, "--tab", cliTab], { allowFailure: true }); return r.success ? null : r.error; } },
          mcp: { tab: mcpTab, press: async (key) => { const r = await mcp.call("browser_press", { key, tab: mcpTab }); return r.isError ? r.text : null; } },
        };
        for (const [path, { tab, press }] of Object.entries(paths)) {
          for (const [name, setup, keys, stateJs, expected, expectedKeydown] of cases) {
            await cli("b3-21-cli", ["open", url, "--tab", tab]);
            await ev(tab, `${setup}; window.keys.length = 0; 0`);
            let error = null;
            for (const key of keys) error ??= await press(key);
            await sleep(80);
            const state = await ev(tab, stateJs);
            const keydown = JSON.parse(await ev(tab, "JSON.stringify(window.keys)")).at(-1);
            const stateOk = !error && JSON.stringify(state) === JSON.stringify(expected);
            const keydownOk = !error && JSON.stringify(keydown) === JSON.stringify(expectedKeydown);
            const line = `${stateOk && keydownOk ? "ok  " : "FAIL"} [${path}] ${name}: ${error ? `error ${error.slice(0, 80)}` : `state ${JSON.stringify(state)}${stateOk ? "" : ` (want ${JSON.stringify(expected)})`}${keydownOk ? "" : `; keydown ${JSON.stringify(keydown)} (want ${JSON.stringify(expectedKeydown)})`}`}`;
            report.push(line);
            if (!(stateOk && keydownOk)) failures.push(line);
          }
          for (const [key, downs, ups] of modCases) {
            await cli("b3-21-cli", ["open", url, "--tab", tab]);
            await ev(tab, `${focus("in")}; window.keys.length = 0; window.ups.length = 0; 0`);
            const error = await press(key);
            await sleep(80);
            const got = JSON.parse(await ev(tab, "JSON.stringify([window.keys, window.ups])"));
            const ok = !error && JSON.stringify(got) === JSON.stringify([downs, ups]);
            const line = `${ok ? "ok  " : "FAIL"} [${path}] modifier ${key}: ${error ? `error ${error.slice(0, 80)}` : `keydown ${JSON.stringify(got[0])} keyup ${JSON.stringify(got[1])}${ok ? "" : ` (want keydown ${JSON.stringify(downs)} keyup ${JSON.stringify(ups)})`}`}`;
            report.push(line);
            if (!ok) failures.push(line);
          }
          const badInfo = async (written) => {
            if (path === "cli") return cli("b3-21-cli", ["press", written, "--tab", tab], { allowFailure: true });
            const r = await mcp.call("browser_press", { key: written, tab });
            return r.isError ? { success: false, ...JSON.parse(r.text) } : { success: true };
          };
          for (const [written, want] of exactBad) {
            const info = await badInfo(written);
            const got = { error: info.error, hint: info.hint, action: info.action };
            const ok = info.success === false && info.code === "bad_request" && JSON.stringify(got) === JSON.stringify(want);
            const line = `${ok ? "ok  " : "FAIL"} [${path}] wrong key ${JSON.stringify(written)}: ${info.success ? "accepted" : `${info.error} | ${info.hint} | ${info.action}`}${ok ? "" : ` (want ${want.error} | ${want.hint} | ${want.action})`}`;
            report.push(line);
            if (!ok) failures.push(line);
          }
          for (const [written, fixed] of badKeys) {
            const info = await badInfo(written);
            const ok = info.success === false && info.code === "bad_request" && /^Unknown (key name|modifier)/.test(info.error ?? "")
              && /\p{Script=Han}/u.test(info.hint ?? "") && (fixed ? info.action === `ma-browser press ${fixed}` : /Control|Escape/.test(info.hint));
            const line = `${ok ? "ok  " : "FAIL"} [${path}] wrong key "${written}": ${info.success ? "accepted" : `${info.error} | ${info.hint} | ${info.action}`}`;
            report.push(line);
            if (!ok) failures.push(line);
          }
          for (const [written, fixed] of repeatCases) {
            const info = await badInfo(written);
            const sentences = sentencesOf(info.hint ?? "");
            const ok = info.success === false && info.code === "bad_request" && info.action === `ma-browser press ${fixed}`
              && new Set(sentences).size === sentences.length && errorInfoProblems(info).length === 0;
            const line = `${ok ? "ok  " : "FAIL"} [${path}] repeated ${written}: ${info.success ? "accepted" : `${info.error} | ${info.hint} | ${info.action}`}${ok ? "" : ` (want action ma-browser press ${fixed}, each sentence once; problems ${JSON.stringify(errorInfoProblems(info))})`}`;
            report.push(line);
            if (!ok) failures.push(line);
          }
          for (const written of controlCases) {
            if (path === "cli" && written.includes("\0")) continue;
            const info = await badInfo(written);
            const fields = `${info.error}${info.hint}${info.action}`;
            let ok = info.success === false && info.code === "bad_request" && info.action === "ma-browser --help"
              && /^Unknown key name: "\\/.test(info.error ?? "") && !/[\u0000-\u001f\u007f]/.test(fields) && errorInfoProblems(info).length === 0;
            let text = "";
            if (path === "cli") {
              // As a person sees it: the next step is one line, and no line is split by the key.
              const r = await cliText(ctx, "b3-21-cli", ["press", written, "--tab", tab]);
              text = `${r.stdout}${r.stderr}`;
              ok &&= r.code !== 0 && /^下一步：ma-browser --help$/m.test(text) && !/[\u0000-\u0009\u000b-\u001f\u007f]/.test(text);
            }
            const line = `${ok ? "ok  " : "FAIL"} [${path}] control ${JSON.stringify(written)}: ${info.success ? "accepted" : JSON.stringify([info.error, info.action])}${path === "cli" ? ` text ${JSON.stringify(text.trim().split("\n").at(-1))}` : ""}`;
            report.push(line);
            if (!ok) failures.push(line);
          }
          // R21c: a non-ASCII key in a quoted action passes the checker.
          const han = await badInfo("Ctrl+中");
          const hanOk = han.action === "ma-browser press 'Control+中'" && errorInfoProblems(han).length === 0;
          const hanLine = `${hanOk ? "ok  " : "FAIL"} [${path}] Ctrl+中: ${han.action} problems ${JSON.stringify(errorInfoProblems(han))}`;
          report.push(hanLine);
          if (!hanOk) failures.push(hanLine);
        }
      } finally {
        await mcp.close();
        console.log(report.join("\n"));
      }
      assert.deepEqual(failures, [], `${failures.length} press cases failed`);
    });
  } finally {
    // Close this check's tabs, like the other checks, so later checks see the browser as they expect.
    await closeTabsOn(cli, [pages.origin]);
    pages.close();
  }
}
