#!/usr/bin/env node
// Batch 4 item 14: SKILL.md, `ma-browser --help` and the MCP tool descriptions
// say how to use phone viewports, tab groups, --front and background
// screenshots; none sends an agent to `tab select` first; and every example in
// SKILL.md's two batch 4 sections and its phone-layout task runs as written.
// Usage: CHROMIUM=<chrome> [E2E_HEADED=1] node scripts/e2e-b4-14-docs.mjs [dist]
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ACTIVE_TAB_CLICK_NOTE } from "../packages/shared/dist/index.js";
import { assert, readPng, runBatch4 } from "./lib/e2e-batch4.mjs";
import { useOwnNamespaces } from "./lib/own-namespaces.mjs";

await useOwnNamespaces();

const skill = readFileSync(new URL("../skills/ma-browser/SKILL.md", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const section = (heading) => {
  const level = /^#+/.exec(heading)[0].length;
  const start = skill.indexOf(`\n${heading}\n`);
  assert.ok(start >= 0, `SKILL.md has "${heading}"`);
  const rest = skill.slice(start + heading.length + 2);
  const end = rest.search(new RegExp(`^#{1,${level}} `, "m"));
  return end < 0 ? rest : rest.slice(0, end);
};
const examples = (text) => [...text.matchAll(/```bash\n([\s\S]*?)```/g)].flatMap((m) => m[1].split("\n"))
  .map((line) => line.replace(/\s+#.*$/, "").trim()).filter((line) => line.startsWith("ma-browser "));

const SECTIONS = ["## 在后台干活，不打扰用户", "## 手机视口：测试手机版布局", "### 检查手机版布局"];
/** Advice to bring a tab forward before using or capturing it. */
const SELECT_FIRST = /先(用|执行)?\s*`?(ma-browser )?tab select|截图前.{0,20}(tab select|切到前)|(?<!never )select (the|your) tab (first|before)/i;
/** Measured on a real Hyprland desktop, which the private X server cannot stand in for; so the words are fixed here. */
const COVERED_WINDOW = {
  zh: "Hyprland 等平铺桌面没有最小化，CDP 的 minimized 会被忽略。窗口被同一工作区的全屏窗口完全盖住时，合成器不给它出帧，截图约 8 秒后报 screenshot_timeout。这时改用 snapshot，或者把窗口移到别的工作区；在另一个工作区的窗口可以正常截图。",
  en: "Hyprland and other tiling desktops have no minimised windows, and CDP's minimized is ignored there. While a fullscreen window on the same workspace covers the browser window completely, the compositor gives it no frames, and a screenshot fails with screenshot_timeout after about 8 seconds. Use snapshot then, or move the window to another workspace: a window on another workspace screenshots normally.",
};

await runBatch4(async (h) => {
  const run = (args) => new Promise((resolve) => {
    execFile(process.execPath, [join(h.dist, "cli.js"), ...args], {
      env: { ...h.baseEnv, ...h.clientEnv(), BB_SESSION_ID: "docs" }, cwd: h.home, timeout: 60_000,
    }, (error, stdout, stderr) => resolve({ ok: !error, out: stdout, err: stderr }));
  });
  const mcp = await h.surface("MCP", "docs-mcp");
  const { tools } = await mcp.client.listTools();
  const help = (await run(["--help"])).out;

  await h.check("item 14: SKILL.md, --help and the MCP tools describe the new options, and none says to select a tab first", async () => {
    const sources = {
      "SKILL.md": skill, "--help": help,
      MCP: [mcp.client.getInstructions(), ...tools.map((t) => `${t.description} ${JSON.stringify(t.inputSchema)}`)].join("\n"),
    };
    for (const [name, text] of Object.entries(sources)) {
      const wrong = SELECT_FIRST.exec(text);
      assert.ok(!wrong, `${name} says "${wrong?.[0]}"`);
    }
    for (const option of ["--viewport", "--device", "--dpr", "--mobile", "--touch", "--group", "--front", "viewport devices", "reset", "git 仓库"]) {
      assert.ok(help.includes(option), `--help mentions ${option}`);
      assert.ok(skill.includes(option), `SKILL.md mentions ${option}`);
    }
    const tool = (name) => tools.find((t) => t.name === name) ?? assert.fail(`no ${name}`);
    const described = (name, args) => {
      const props = tool(name).inputSchema.properties;
      for (const arg of args) assert.ok(props[arg]?.description, `${name} describes ${arg}`);
      return props;
    };
    for (const name of ["browser_open", "browser_tab_new"]) {
      assert.match(described(name, ["group", "front", "viewport", "device", "dpr", "mobile", "touch"]).group.description, /git/);
    }
    described("browser_viewport", ["size", "device", "dpr", "mobile", "touch", "command"]);
    assert.match(tool("browser_screenshot").description, /background/i);
    const instructions = mcp.client.getInstructions();
    const readme = (name) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
    // No frame while the screen is locked or off: all three say what happens and what to do instead.
    for (const [name, text] of Object.entries({ "SKILL.md": section("### 截图"), instructions, browser_screenshot: tool("browser_screenshot").description })) {
      assert.match(text, /screenshot_timeout/, name);
      assert.match(text, /8 (秒|seconds)/, name);
      assert.match(text, /切标签没有用|[Ss]electing the tab does not help/, name);
      assert.match(text, /snapshot/, name);
    }
    // A desktop without minimised windows, and a window under a fullscreen one: word for word everywhere.
    const unquoted = (text) => text.replaceAll("`", "");
    for (const [name, text] of Object.entries({ "SKILL.md": section("### 截图"), "README.zh-CN.md": readme("README.zh-CN.md") })) assert.ok(unquoted(text).includes(COVERED_WINDOW.zh), `${name} says when the desktop gives a window no frames`);
    for (const [name, text] of Object.entries({ "README.md": readme("README.md"), instructions, browser_screenshot: tool("browser_screenshot").description })) assert.ok(unquoted(text).includes(COVERED_WINDOW.en), `${name} says when the desktop gives a window no frames`);
    // What takes the foreground, and the one case on Linux where a click does: the same words everywhere.
    for (const word of ["browser_open and browser_tab_new with front: true", "browser_tab_select", "browser_mode with mode headed and focus: true"]) assert.ok(instructions.includes(word), `the MCP instructions name ${word}`);
    for (const word of ["`open --front`", "`tab new --front`", "`tab select`", "`mode headed --focus`", "`browser_open` 和 `browser_tab_new` 的 `front: true`", "`browser_tab_select`", "`browser_mode` 的 `focus: true`"]) assert.ok(section("## 在后台干活，不打扰用户").includes(word), `SKILL.md names ${word}`);
    for (const [name, text] of Object.entries({ instructions, browser_click: tool("browser_click").description, browser_download: tool("browser_download").description, "README.md": readme("README.md") })) {
      assert.ok(text.includes(ACTIVE_TAB_CLICK_NOTE), `${name} has the note on clicks on the active tab`);
    }
    const plain = (text) => text.replace(/[\s`]/g, "");
    const note = plain(/\*\*Linux 上的例外\*\*：(.*)/.exec(skill)[1]);
    for (const word of ["X11和Wayland", "活动标签", "click、download", "切到别的标签", "只在后台标签上操作", "Windows不受影响", "Chromium150起", "没有开关"]) assert.ok(note.includes(word), `the note in SKILL.md says ${word}`);
    for (const [name, text] of Object.entries({ "--help": help, "README.zh-CN.md": readme("README.zh-CN.md") })) assert.ok(plain(text).includes(note), `${name} has the same note as SKILL.md`);
    // Which new tabs still come to the front: the same cases everywhere.
    const background = section("## 在后台干活，不打扰用户");
    for (const [name, text] of Object.entries({ "SKILL.md": background, instructions, browser_click: tool("browser_click").description })) {
      for (const word of [/window\.open/, /`?"?popup"?`?/, /rel=opener/, /空白窗口|blank window/, /blob:/, /data:/, /表单|forms/, /跨站 iframe|cross-site iframe/, /openedTabs/, /tab list|tab_list/, /window\.opener/, /postMessage/, /allowOpener|--allow-opener/]) {
        assert.match(text, word, `${name} on tabs that open by themselves`);
      }
      assert.doesNotMatch(text, /given size|带宽高的弹窗/, name);
    }
    for (const [name, text] of Object.entries({ "README.md": readme("README.md"), "README.zh-CN.md": readme("README.zh-CN.md") })) {
      assert.match(text, /window\.opener/, name);
      assert.match(text, /--allow-opener/, name);
      assert.match(text, /allowOpener/, name);
    }
    assert.match(tool("browser_press").description, /Enter or Space.*background.*openedTabs/);
    assert.ok(described("browser_click", ["allowOpener"]).allowOpener.description);
    assert.ok(described("browser_press", ["allowOpener"]).allowOpener.description);
    assert.match(section("## 手机视口：测试手机版布局"), /ontouchstart/);
    const windows = section("## Windows 终端里的写法");
    for (const text of ["&&", "$env:", "set BB_SESSION_ID=", "'@5'", String.raw`'{\"k\":\"v\"}'`, String.raw`ma-browser --% fetch <url> --body "{\"k\":\"v\"}"`, String.raw`--headers "{\"X-Test\":\"Bearer xxx\"}"`, "MSYS_NO_PATHCONV=1 ma-browser fetch /", '--jq ".uploadedFiles"', "`call`", "--body-file", "--headers-file", "bin/ma-browser.ps1", "%VAR%"]) assert.ok(windows.includes(text), `the Windows section has ${text}`);
    assert.match(windows, /`>` 也仍然有效/, "cmd.exe carries out a redirection after --%");
    assert.match(windows, /JSON 的值里有 `&`、`\|`、`>`、`<` 或 `%VAR%` 时[\s\S]*静默重定向[\s\S]*--body-file[\s\S]*bin\/ma-browser\.ps1[\s\S]*Git Bash[\s\S]*`bin\/ma-browser`/, "JSON that ma-browser.cmd breaks, and the ways around it");
    for (const [, block] of windows.matchAll(/```bat\n([\s\S]*?)```/g)) {
      for (const line of block.split("\n").filter((l) => /\bma-browser\b/.test(l))) assert.match(line, /^call /, `a batch file ends after: ${line}`);
    }
    // Switching the mode: whose browser, what restarts, and where focus works.
    const mode = tool("browser_mode");
    const modeTexts = {
      "SKILL.md": section("## 浏览器模式（有头 / 无头切换）"),
      "README.md": readme("README.md").split("\n").find((l) => l.includes("`ma-browser mode status|headed|headless")),
      "README.zh-CN.md": readme("README.zh-CN.md").split("\n").find((l) => l.includes("`ma-browser mode status|headed|headless")),
      browser_mode: `${mode.description} ${mode.inputSchema.properties.focus.description}`,
    };
    for (const [name, text] of Object.entries(modeTexts)) {
      for (const word of [/unsupported/, /不能切换|cannot be switched|Only a default browser that ma-browser started itself/, /Linux 上(切换)?会重启浏览器|On Linux (it does restart|a switch restarts) the browser/, /PID (会变|changes)/, /已经是有头时|already headed/, /只在 Windows 上生效|on Windows only/]) assert.match(text, word, `${name} on switching the mode`);
      if (name !== "browser_mode") assert.match(text, /cdp attach/, name);
    }
    // What SKILL.md says about the MCP names them too.
    const line = skill.split("\n").find((l) => l.startsWith("MCP 里对应的参数"));
    for (const [, name] of line.matchAll(/`(browser_\w+)`/g)) tool(name);
  });

  await h.check("item 14: every example of the new sections runs as written", async () => {
    let tab = "";
    const ran = [];
    const cli = async (args) => {
      const r = await run(args);
      assert.ok(r.ok, `ma-browser ${args.join(" ")}: ${r.err || r.out}`);
      return r.out;
    };
    for (const heading of SECTIONS) {
      const lines = examples(section(heading));
      assert.ok(lines.length >= 4, `${heading} has examples`);
      for (const line of lines) {
        const args = line.split(/\s+/).slice(1).map((a) => (a === "<id>" ? tab : a === "<url>" ? `${h.origin}/page` : a === "http://localhost:3000" ? `${h.otherOrigin}/page` : a));
        assert.ok(!args.some((a) => a === "" || /[<>]/.test(a)), `a tab is open for: ${line}`);
        const ref = args.findIndex((a) => /^@\d+$/.test(a));
        if (ref >= 0) {
          // The number depends on the page; take the first button it has.
          const refs = JSON.parse(await cli(["snapshot", "-i", "--tab", tab, "--json"])).data.snapshotData.refs;
          args[ref] = `@${Object.entries(refs).find(([, r]) => r.role === "button" && r.name === "Corner")[0]}`;
        }
        const out = await cli(args);
        ran.push(line);
        if (args[0] === "open") {
          // Later lines work on this tab.
          tab = args.includes("--json") ? JSON.parse(out).data.tab : /Tab ID: (\w+)/.exec(out)?.[1];
          assert.ok(tab, `the tab is named in: ${out}`);
          // The same short ID with and without --json, as `tab list` shows it.
          assert.ok((await h.status()).tabs.some((t) => t.shortId === tab), `${tab} is a short ID`);
        }
        const view = args[0] === "tab" ? null : await h.spy.view(await h.targetOf(tab));
        if (line.includes("--viewport 390x844")) assert.equal(view.innerWidth, 390, line);
        if (line.includes("iphone-15")) assert.deepEqual([view.innerWidth, /iPhone/.test(view.ua)], [393, true], line);
        if (line.includes("viewport 390x844 --dpr 3")) assert.deepEqual([view.innerWidth, view.dpr, view.touch], [390, 3, 5], line);
        if (line.includes("pixel-8")) assert.deepEqual([view.innerWidth, /Pixel 8/.test(view.ua)], [412, true], line);
        if (line.includes("viewport reset")) assert.ok(view.innerWidth > 700 && !/Mobile/.test(view.ua), line);
        if (line.includes("viewport devices")) assert.ok(["iphone-se", "galaxy-s24", "ipad-pro-11"].every((n) => out.includes(n)), out);
        if (args[0] === "screenshot") assert.ok(existsSync(join(h.home, args[1])) && readPng(join(h.home, args[1])).width > 0, line);
      }
    }
    assert.equal(ran.length, 18, "every example, no more");
    console.log(`  ${ran.length} examples ran:\n    ${ran.join("\n    ")}`);

    // Other output that names a tab uses the short ID as well.
    const idLine = (out) => /^Tab ID: (\w+)$/m.exec(out)?.[1];
    const created = idLine(await cli(["tab", "new", `${h.origin}/next`]));
    assert.ok((await h.status()).tabs.some((t) => t.shortId === created), `tab new says ${created}`);
    assert.equal(await h.spy.evalIn(await h.targetOf(created), "location.pathname"), "/next");
    assert.equal(idLine(await cli(["trace", "start", "--tab", created])), created);
    assert.ok((await cli(["trace", "status", "--tab", created])).includes(`标签页 ${created}`));
    await cli(["trace", "stop", "--tab", created]);

    // "地址用 get url @N 读": the address of a link, without clicking it.
    await cli(["open", `${h.origin}/links`]);
    const refs = JSON.parse(await cli(["snapshot", "-i", "--json"])).data.snapshotData.refs;
    const link = Object.entries(refs).find(([, r]) => r.name === "Blank link")[0];
    assert.match(await cli(["get", "url", `@${link}`]), /\/opened\?by=blank/);
  });
});
