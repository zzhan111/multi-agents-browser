#!/usr/bin/env node
// Batch 4 item 14: SKILL.md, `ma-browser --help` and the MCP tool descriptions
// say how to use phone viewports, tab groups, --front and background
// screenshots; none sends an agent to `tab select` first; and every example in
// SKILL.md's two batch 4 sections and its phone-layout task runs as written.
// Usage: CHROMIUM=<chrome> [E2E_HEADED=1] node scripts/e2e-b4-14-docs.mjs [dist]
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assert, readPng, runBatch4 } from "./lib/e2e-batch4.mjs";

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

await runBatch4(async (h) => {
  const run = (args) => new Promise((resolve) => {
    execFile(process.execPath, [join(h.dist, "cli.js"), ...args], {
      env: { ...h.baseEnv, BB_BROWSER_HOME: h.home, BB_BROWSER_CDP_URL: `http://127.0.0.1:${h.cdpPort}`, BB_SESSION_ID: "docs" }, cwd: h.home, timeout: 60_000,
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
    assert.equal(ran.length, 17, "every example, no more");
    console.log(`  ${ran.length} examples ran:\n    ${ran.join("\n    ")}`);

    // "地址用 get url @N 读": the address of a link, without clicking it.
    await cli(["open", `${h.origin}/links`]);
    const refs = JSON.parse(await cli(["snapshot", "-i", "--json"])).data.snapshotData.refs;
    const link = Object.entries(refs).find(([, r]) => r.name === "Blank link")[0];
    assert.match(await cli(["get", "url", `@${link}`]), /\/opened\?by=blank/);
  });
});
