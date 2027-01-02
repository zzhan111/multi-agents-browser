#!/usr/bin/env node
// Batch 3 item 16: every error hint is in one language (Chinese, like the rest)
// and says each sentence once, including the first full-budget timeout on a tab
// another session opened (batch 2 printed "...or 标签 <id> 不是当前会话打开的...; if it persists...").
// Usage: CHROMIUM=<chrome> node scripts/e2e-b3-hints.mjs [dist]
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { sleep, startHarness } from "./lib/e2e-sessions-harness.mjs";
import { useOwnNamespaces } from "./lib/own-namespaces.mjs";

await useOwnNamespaces();

// The wording rule itself, from this checkout's build (also when testing another dist).
const { errorInfoProblems } = await import(new URL("../packages/shared/dist/index.js", import.meta.url).href);

const h = await startHarness();
const { cli, check, origin } = h;
const owner = { BB_SESSION_ID: "hint-owner" };
const other = { BB_SESSION_ID: "hint-other" };
// A session's scope sticks to its ID, so the no-eval caller has its own.
const noEvalSession = { BB_SESSION_ID: "hint-noeval", BB_SESSION_SCOPE: "no-eval" };
const seen = [];
const expectHint = (name, r, code) => {
  assert.equal(r.success, false, `${name}: ${JSON.stringify(r)}`);
  if (code) assert.equal(r.code, code, `${name}: ${JSON.stringify(r)}`);
  assert.ok(typeof r.hint === "string" && r.hint, `${name}: has a hint`);
  // English error without advice, Chinese hint said once and not in the error, action a command.
  assert.deepEqual(errorInfoProblems(r), [], `${name}: ${JSON.stringify(r)}`);
  seen.push(`${name} [${r.code}]: ${r.hint}`);
};

/** The CLI in text mode (no --json), as a person sees it. */
const cliText = (env, args) => new Promise((resolve) => {
  execFile(process.execPath, [join(h.dist, "cli.js"), ...args], {
    env: { ...process.env, BB_BROWSER_HOME: h.home, BB_BROWSER_CDP_URL: `http://127.0.0.1:${h.cdpPort}`, ...env },
    timeout: 60000,
  }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, out: `${stdout}${stderr}` }));
});
/** Text output: one 提示 and one 下一步 at most, no English labels, and the hint said once. */
const expectText = (name, { code, out }, hint) => {
  assert.notEqual(code, 0, `${name}: fails`);
  assert.ok((out.match(/提示：/g) ?? []).length <= 1, `${name}: one 提示\n${out}`);
  assert.ok((out.match(/下一步：/g) ?? []).length <= 1, `${name}: one 下一步\n${out}`);
  assert.doesNotMatch(out, /\b(Usage|Example|Hint|Try|Did you mean|Run|Available):/, `${name}: no English labels\n${out}`);
  if (hint) assert.equal(out.split(hint).length - 1, 1, `${name}: the hint appears once\n${out}`);
  seen.push(`${name} (text): ${out.trim().split("\n").join(" | ").slice(0, 220)}`);
};
/** An MCP client for this harness; scope "" is the MCP default (no eval). */
async function mcp(session, scope = "") {
  const client = new Client({ name: "e2e", version: "0" });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [join(h.dist, "mcp.js")],
    env: { ...process.env, BB_BROWSER_HOME: h.home, BB_BROWSER_CDP_URL: `http://127.0.0.1:${h.cdpPort}`, BB_SESSION_ID: session, BB_SESSION_SCOPE: scope },
    stderr: "ignore",
  }));
  return {
    async fail(name, tool, args, code) {
      const r = await client.callTool({ name: tool, arguments: args });
      assert.equal(!!r.isError, true, `${name}: ${JSON.stringify(r.content)}`);
      const text = r.content.map((c) => c.text ?? "").join("\n");
      expectHint(name, { success: false, ...JSON.parse(text) }, code);
    },
    async ok(tool, args) {
      const r = await client.callTool({ name: tool, arguments: args });
      assert.equal(!!r.isError, false, JSON.stringify(r.content));
      return r.content.map((c) => c.text ?? "").join("\n");
    },
    close: () => client.close(),
  };
}

// An adapter that answers like a site that wants a login.
mkdirSync(join(h.home, "sites", "e2e"), { recursive: true });
writeFileSync(join(h.home, "sites", "e2e", "needs-login.js"), `/* @meta
{"name":"e2e/needs-login","description":"always 401 (test)","domain":"127.0.0.1","args":{}}
*/
async function() { return { error: "HTTP 401" }; }`);
writeFileSync(join(h.home, "sites", "e2e", "gone.js"), `/* @meta
{"name":"e2e/gone","description":"always 404 with its own hint (test)","domain":"127.0.0.1","args":{}}
*/
async function() { return { error: "HTTP 404", hint: "这条记录已经删除了，换一个 ID 再查。" }; }`);

await h.run(async () => {
  await check("item 16: CLI error hints are one language and say each thing once", async () => {
    const tab = (await cli(owner, ["open", `${origin}/page`])).data.tab;
    await sleep(300);
    const cases = [
      ["bad tab", ["eval", "1", "--tab", "zzzz"], "tab_not_found"],
      ["unknown ref", ["click", "999", "--tab", tab], "unknown_ref"],
      ["unsupported route", ["network", "route", "*x*", "--tab", tab], "unsupported"],
      ["eval throws", ["eval", "throw new Error('boom')", "--tab", tab], "eval_error"],
      ["wait timeout", ["wait", "#never", "--timeout", "500", "--tab", tab]],
      ["unknown browser", ["--browser", "99999", "tab", "list"]],
      ["site not found", ["site", "run", "nope/nothing"]],
      ["usage", ["click"], "bad_request"],
    ];
    for (const [name, args, code] of cases) expectHint(name, await cli(owner, args, { allowFailure: true }), code);

    // Paths that used to fold the hint into the error (batch 3 review).
    expectHint("no-eval eval", await cli(noEvalSession, ["eval", "1+1", "--tab", tab], { allowFailure: true }), "permission");
    expectHint("navigation failed", await cli(owner, ["open", "http://127.0.0.1:1/", "--tab", tab], { allowFailure: true }), "navigation_failed");
    expectHint("fetch usage", await cli(owner, ["fetch"], { allowFailure: true }), "bad_request");
    const login = await cli(owner, ["site", "run", "e2e/needs-login", "--tab", tab], { allowFailure: true });
    expectHint("site run 401", login, "login_required");
    assert.match(login.hint, /确认已经登录/, JSON.stringify(login));
    assert.equal(login.error, "HTTP 401", "the adapter's error, nothing appended");
    const gone = await cli(owner, ["site", "run", "e2e/gone", "--tab", tab], { allowFailure: true });
    expectHint("site run 404", gone, "adapter_error");
    assert.equal(gone.hint, "这条记录已经删除了，换一个 ID 再查。", "the adapter's own hint, and no login advice");
    assert.equal(gone.error, "HTTP 404");
    // Review round 2: the remaining paths.
    expectHint("fetch in a no-eval session", await cli(noEvalSession, ["fetch", `${origin}/page`, "--tab", tab], { allowFailure: true }), "permission");
    expectHint("mode in a read-only session", await cli({ BB_SESSION_ID: "hint-ro", BB_SESSION_SCOPE: "read-only" }, ["mode", "headless"], { allowFailure: true }), "permission");
    expectHint("get unknown attribute", await cli(owner, ["get", "foo"], { allowFailure: true }), "bad_request");
    expectHint("click without ref", await cli(owner, ["click"], { allowFailure: true }), "bad_request");
    expectHint("site info missing adapter", await cli(owner, ["site", "info", "nope/missing"], { allowFailure: true }), "adapter_not_found");
    expectHint("site run missing adapter", await cli(owner, ["site", "run", "nope/missing"], { allowFailure: true }), "adapter_not_found");
    for (const args of [["site", "search"], ["site", "info"], ["site", "run"], ["site", "generate"], ["site", "frobnicate"]]) {
      expectHint(`${args.join(" ")} --json without arguments`, await cli(owner, args, { allowFailure: true }), "bad_request");
    }
    expectHint("site generate that fails its checks", await cli(owner, ["site", "generate", "e2e-nofeed", `${origin}/page`], { allowFailure: true }));
    expectHint("site near miss", await cli(owner, ["site", "run", "e2e/needs"], { allowFailure: true }));

    // Text mode, as a person reads it.
    const noEval = await cli(noEvalSession, ["eval", "1+1", "--tab", tab], { allowFailure: true });
    expectText("no-eval eval", await cliText(noEvalSession, ["eval", "1+1", "--tab", tab]), noEval.hint);
    expectText("site run 401", await cliText(owner, ["site", "run", "e2e/needs-login", "--tab", tab]), login.hint);
    expectText("site near miss", await cliText(owner, ["site", "run", "e2e/needs"]));
    expectText("site run 404", await cliText(owner, ["site", "run", "e2e/gone", "--tab", tab]), gone.hint);
    const noMatch = await cliText(owner, ["site", "search", "zzzznomatch"]);
    assert.equal(noMatch.out.trim().split("\n").length, 2, `site search with no match: one line and a next step\n${noMatch.out}`);
    expectText("site info missing", await cliText(owner, ["site", "info", "nope/missing"]));
    expectText("site run no name", await cliText(owner, ["site", "run"]));
    expectText("site unknown subcommand", await cliText(owner, ["site", "frobnicate"]));
    expectText("fetch usage", await cliText(owner, ["fetch"]));
    expectText("click usage", await cliText(owner, ["click"]));
    expectText("bad tab", await cliText(owner, ["eval", "1", "--tab", "zzzz"]));

    // Review round 3: errors whose advice used to sit in the error text.
    const closed = await (await import("./lib/e2e-sessions-harness.mjs")).freePort();
    expectHint("cdp attach closed port", await cli(owner, ["cdp", "attach", String(closed)], { allowFailure: true }), "cdp_unreachable");
    const browsers = (await cli(owner, ["cdp", "list"])).data.browsers;
    const main = browsers.find((b) => b.default) ?? browsers[0];
    expectHint("cdp detach default browser", await cli(owner, ["cdp", "detach", String(main.id)], { allowFailure: true }), "default_browser");
    const up = (await cli(owner, ["open", `${origin}/upload`])).data.tab;
    const files = mkdtempSync(join(tmpdir(), "ma-e2e-up-"));
    const [png, pdf] = [join(files, "a.png"), join(files, "b.pdf")];
    writeFileSync(png, "png");
    writeFileSync(pdf, "pdf");
    expectHint("upload not a file input", await cli(owner, ["upload", "#notfile", png, "--tab", up], { allowFailure: true }), "not_file_input");
    expectHint("upload two files to a single input", await cli(owner, ["upload", "#one", png, png, "--tab", up], { allowFailure: true }), "upload_rejected");
    expectHint("upload outside accept", await cli(owner, ["upload", "#one", pdf, "--tab", up], { allowFailure: true }), "upload_rejected");
    rmSync(files, { recursive: true, force: true });
    await cli(owner, ["tab", "close", "--id", up]);
    // A package that exists, a bad package name, a broken generated package, a failing community update.
    expectHint("site generate existing package", await cli(owner, ["site", "generate", "e2e", `${origin}/page`], { allowFailure: true }), "package_exists");
    expectHint("site generate bad name", await cli(owner, ["site", "generate", "bad name!", `${origin}/page`], { allowFailure: true }), "bad_request");
    const badName = await cliText(owner, ["site", "generate", "bad name!", `${origin}/page`]);
    expectText("site generate bad name", badName);
    assert.match(badName.out, /提示：包名只能用/, badName.out);
    mkdirSync(join(h.home, "sites", "e2e-broken"), { recursive: true });
    writeFileSync(join(h.home, "sites", "e2e-broken", "_package.json"), "{}");
    const heal = await cli(owner, ["site", "heal", "e2e-broken"], { allowFailure: true });
    expectHint("site heal broken package", heal, "heal_failed");
    assert.equal(heal.results[0].status, "broken", JSON.stringify(heal));
    mkdirSync(join(h.home, "bb-sites", ".git"), { recursive: true });
    expectHint("site update that fails", await cli(owner, ["site", "update"], { allowFailure: true }), "site_update_failed");
    expectText("site update that fails", await cliText(owner, ["site", "update"]));
    // --jq without --json: a bad expression is reported as text, with a matching hint.
    const jq = await cliText(owner, ["site", "recommend", "--jq", "..["]);
    expectText("site recommend --jq invalid", jq);
    assert.doesNotMatch(jq.out, /^\{/m, jq.out);
    assert.match(jq.out, /提示：jq 表达式/, jq.out);

    // Remote and download (batch 3 items 9 and 10): usage errors, bad values and an unknown remote.
    // Every bad `remote add` input fails with bad_request and writes nothing (review R3d 09-5(a)).
    // The harness appends --json, so a trailing option here is followed by --json.
    const badAdds = [
      ["win"], ["../evil", "--ssh", "h"], ["a/b", "--ssh", "h"], ["a b", "--ssh", "h"], ["__proto__", "--ssh", "h"], ["中文", "--ssh", "h"],
      ["x".repeat(33), "--ssh", "h"], ["win", "--ssh"], ["win", "--ssh", ""], ["win", "--ssh", "a b"], ["win", "--ssh", "h\tx"],
      ["win", "--ssh", "-oProxyCommand=x"], ["win", "--ssh", "主机"], ["win", "--ssh", "--port", "1"],
      ["win", "--ssh", "h", "--port", "0"], ["win", "--ssh", "h", "--port", "65536"], ["win", "--ssh", "h", "--port", "70000"],
      ["win", "--ssh", "h", "--port", "abc"], ["win", "--ssh", "h", "--port"], ["win", "--ssh", "h", "--port=abc"], ["win", "--ssh=h"],
      ["win", "--ssh", "h", "--daemon-json", ""], ["win", "--ssh", "h", "--daemon-json", "-x"], ["win", "--ssh", "h", "--daemon-json"], ["win", "--ssh", "h", "--daemon-json=x"],
      // Review R3e: repeated, unknown and extra arguments; reserved names; a blank daemon.json path.
      ["win", "--ssh", "h", "--port", "19824", "--port", "99999"], ["win", "--ssh", "a", "--ssh", "b"], ["win", "--ssh", "h", "--daemon-json", "a", "--daemon-json", "b"],
      ["win", "--ssh", "h", "--unknown", "foo"], ["win", "--ssh", "h", "-x"], ["win", "extra", "--ssh", "h"], ["win", "--ssh", "h", "extra"],
      ["constructor", "--ssh", "h"], ["toString", "--ssh", "h"], ["CON", "--ssh", "h"], ["com9", "--ssh", "h"], ["win", "--ssh", "h", "--daemon-json", "   "],
    ];
    for (const args of badAdds) expectHint(`remote add ${JSON.stringify(args)}`, await cli(owner, ["remote", "add", ...args], { allowFailure: true }), "bad_request");
    // `--ssh --json` is a missing value, not an --ssh value of "--json" (review R3f).
    assert.match((await cli(owner, ["remote", "add", "win", "--ssh"], { allowFailure: true })).error, /^remote add: --ssh has no value/);
    assert.deepEqual((await cli(owner, ["remote", "list"])).remotes, [], "no bad remote was written");
    assert.equal((await cli(owner, ["remote", "add", "w-2_b", "--ssh", "user@host", "--port", "65535"])).success, true, "a good remote is still added");
    assert.deepEqual((await cli(owner, ["remote", "list"])).remotes.map((r) => [r.name, r.ssh, r.port]), [["w-2_b", "user@host", 65535]]);
    rmSync(join(h.home, "remotes.json"));
    // A name that breaks the naming rule is refused while parsing, so it reaches no error text or command (review R3f).
    for (const [name, args, env] of [["中文", ["--remote", "中文", "tab", "list"], {}], ["a b c", ["--remote", "a b c", "tab", "list"], {}],
      ["中文 daemon stop", ["--remote", "中文", "daemon", "stop"], {}], ["a\\nb", ["--remote", "a\nb", "tab", "list"], {}], ["env 中文", ["tab", "list"], { MA_BROWSER_REMOTE: "中文" }]]) {
      const r = await cli({ ...owner, ...env }, args, { allowFailure: true });
      expectHint(`--remote ${name}`, r, "bad_request");
      assert.match(r.error, /^invalid remote name /, JSON.stringify(r));
      assert.equal(r.action, "ma-browser remote list");
    }
    // A host the hint must not repeat: the error quotes it, the hint stays Chinese (review R3f).
    assert.equal((await cli(owner, ["remote", "add", "commas", "--ssh", "a,b,c"])).success, true);
    const unreachable = await cli(owner, ["--remote", "commas", "tab", "list"], { allowFailure: true });
    expectHint("unreachable host a,b,c", unreachable, "remote_unreachable");
    assert.ok(!unreachable.hint.includes("a,b,c"), unreachable.hint);
    assert.match(unreachable.error, /"a,b,c"/, unreachable.error);
    rmSync(join(h.home, "remotes.json"));
    // A remotes.json in the wrong shape is never rewritten (review R3f).
    for (const content of ['{"remotes":"abc"}', "[]", "not json"]) {
      writeFileSync(join(h.home, "remotes.json"), content);
      expectHint(`remote add over ${content}`, await cli(owner, ["remote", "add", "win", "--ssh", "h"], { allowFailure: true }), "remote_config_invalid");
      assert.equal(readFileSync(join(h.home, "remotes.json"), "utf8"), content, "the file is left as it was");
    }
    rmSync(join(h.home, "remotes.json"));
    // `--remote ""` never falls back to this machine's daemon: CLI and MCP refuse it.
    for (const blank of ["", "   "]) {
      const r = await cli(owner, ["--remote", blank, "tab", "list"], { allowFailure: true });
      expectHint(`--remote ${JSON.stringify(blank)}`, r, "bad_request");
      assert.equal(r.data, undefined, "no tab list came back from the local daemon");
      const m = await new Promise((resolve) => execFile(process.execPath, [join(h.dist, "mcp.js"), "--remote", blank], {
        env: { ...process.env, BB_BROWSER_HOME: h.home, BB_BROWSER_CDP_URL: `http://127.0.0.1:${h.cdpPort}` }, timeout: 10000,
      }, (e, _o, err) => resolve({ code: e?.code ?? 0, err })));
      assert.equal(m.code, 1, `MCP --remote ${JSON.stringify(blank)} exits 1: ${m.err}`);
    }
    // MCP refuses a bad --remote while parsing its arguments: it exits at once with stdin still open,
    // instead of serving and failing at the first tool call (review R3f).
    /** Start the MCP with stdin left open: a server that got past its argument checks would keep waiting on it. */
    const mcpStart = (args, env = {}) => new Promise((resolve) => {
      const child = execFile(process.execPath, [join(h.dist, "mcp.js"), ...args], {
        env: { ...process.env, BB_BROWSER_HOME: h.home, BB_BROWSER_CDP_URL: `http://127.0.0.1:${h.cdpPort}`, ...env }, timeout: 8000,
      }, (e, _o, err) => resolve({ code: e?.code ?? 0, killed: e?.killed, err }));
      child.stdin.on("error", () => {});
    });
    // Review R3f/R3g: a bad --remote, --remote-<x> or MA_BROWSER_REMOTE stops the MCP while parsing, with the value escaped.
    const badMcp = [
      ...["-x", "中文", "a\nb", "CON", " win ", "win\n"].map((bad) => [`--remote ${JSON.stringify(bad)}`, ["--remote", bad], {}]),
      ["--remote-中文", ["--remote-中文"], {}],
      ...["中文", "   ", "\n", "win\n", " win "].map((bad) => [`MA_BROWSER_REMOTE=${JSON.stringify(bad)}`, [], { MA_BROWSER_REMOTE: bad }]),
    ];
    for (const [label, args, env] of badMcp) {
      const m = await mcpStart(args, env);
      assert.equal(m.killed, false, `MCP ${label} must exit while parsing, not keep running`);
      assert.equal(m.code, 1, `MCP ${label}: ${m.err}`);
      assert.match(m.err, /invalid remote option/, m.err);
      assert.doesNotMatch(m.err, /[\u4e00-\u9fff]/, `${label}: the value is escaped`);
      seen.push(`MCP ${label}: exit ${m.code} | ${m.err.trim()}`);
    }
    // Review R3g: names are checked exactly as given. A blank or padded MA_BROWSER_REMOTE / --remote is refused, never
    // trimmed into "win" (registered here with an unreachable host) and never sent to this machine's daemon (the honeypot).
    assert.equal((await cli(owner, ["remote", "add", "win", "--ssh", "unreachable.invalid"])).success, true);
    const logBefore = h.daemonLog().length;
    for (const [label, args, env] of [
      ...["   ", "\n", "win\n", " win "].flatMap((v) => [["tab", "list"], ["daemon", "stop"]].map((cmd) => [`MA_BROWSER_REMOTE=${JSON.stringify(v)} ${cmd.join(" ")}`, cmd, { MA_BROWSER_REMOTE: v }])),
      ["--remote \" win \" tab list", ["--remote", " win ", "tab", "list"], {}], ["--remote \"win\\n\" daemon stop", ["--remote", "win\n", "daemon", "stop"], {}],
    ]) {
      const r = await cli({ ...owner, ...env }, args, { allowFailure: true });
      expectHint(label, r, "bad_request");
      assert.match(r.error, /^invalid remote (name|option)/, `${label}: ${JSON.stringify(r)}`);
      assert.equal((await h.status()).running, true, `${label}: the local daemon was not stopped`);
      seen.push(`CLI ${label}: ${r.code} | ${r.error} | action ${r.action}`);
    }
    assert.doesNotMatch(h.daemonLog().slice(logBefore), /shutdown|shutting down/i, "the local daemon never received a shutdown");
    // An empty variable is "no remote": the local daemon answers.
    assert.equal((await cli({ ...owner, MA_BROWSER_REMOTE: "" }, ["tab", "list"])).success, true);
    rmSync(join(h.home, "remotes.json"));
    // A bad entry next to a good one: the good one is listed, the bad one skipped with a reason, and using it says the config is wrong.
    writeFileSync(join(h.home, "remotes.json"), JSON.stringify({ remotes: { good: { ssh: "h" }, num: { ssh: 123 } } }));
    const listed = await cli(owner, ["remote", "list"]);
    assert.deepEqual(listed.remotes.map((r) => r.name), ["good"], JSON.stringify(listed));
    assert.deepEqual(listed.skipped.map((x) => x.name), ["num"], JSON.stringify(listed));
    expectHint("--remote with a bad config entry", await cli(owner, ["--remote", "num", "tab", "list"], { allowFailure: true }), "remote_config_invalid");
    rmSync(join(h.home, "remotes.json"));
    const endOfLine = await cliText(owner, ["remote", "add", "win", "--ssh", "h", "--port"]);
    expectText("remote add --port at the end of the line", endOfLine);
    assert.match(endOfLine.out, /--port has no value/, endOfLine.out);
    expectHint("remote unknown subcommand", await cli(owner, ["remote", "frobnicate"], { allowFailure: true }), "bad_request");
    expectHint("--remote not configured", await cli(owner, ["--remote", "nope", "tab", "list"], { allowFailure: true }), "remote_not_configured");
    expectHint("--remote without a command", await cli(owner, ["--remote", "nope"], { allowFailure: true }), "bad_request");
    expectHint("download without a target", await cli(owner, ["download"], { allowFailure: true }), "bad_request");
    expectText("remote add --ssh followed by an option", await cliText(owner, ["remote", "add", "win", "--ssh", "--port", "1"]));
    expectText("download without a target", await cliText(owner, ["download"]));
    expectText("--remote not configured", await cliText(owner, ["--remote", "nope", "tab", "list"]));

    // Another session's exclusive claim.
    await cli(other, ["tab", "claim", "--id", tab]);
    expectHint("lease conflict", await cli(owner, ["tab", "release", "--id", tab], { allowFailure: true }), "lease_conflict");
    await cli(other, ["tab", "release", "--id", tab]);
    await cli(owner, ["tab", "close", "--id", tab]);
  });

  await check("item 16: first full-budget timeout on another session's hung tab, and on the caller's own", async () => {
    const otherTab = (await cli(other, ["tab", "new", `${origin}/hang`])).data.tab;
    const ownTab = (await cli(owner, ["tab", "new", `${origin.replace("127.0.0.1", "localhost")}/hang`])).data.tab;
    await sleep(1500);
    const first = await cli({ ...owner, BB_COMMAND_TIMEOUT_GET_MS: "3000" }, ["get", "title", "--tab", otherTab], { allowFailure: true });
    expectHint("first timeout, other's tab", first, "timeout");
    assert.match(first.hint, new RegExp(`标签 ${otherTab} 不是当前会话打开的`));
    assert.doesNotMatch(first.hint, /if it persists|tab close/);
    expectHint("then tab_unresponsive, other's tab", await cli(owner, ["get", "title", "--tab", otherTab], { allowFailure: true }), "tab_unresponsive");
    const own = await cli({ ...owner, BB_COMMAND_TIMEOUT_GET_MS: "3000" }, ["get", "title", "--tab", ownTab], { allowFailure: true });
    expectHint("first timeout, own tab", own, "timeout");
    assert.match(own.hint, new RegExp(`tab close --id ${ownTab}`));
    for (const t of [otherTab, ownTab]) await cli(t === otherTab ? other : owner, ["tab", "close", "--id", t], { allowFailure: true });
  });

  await check("item 16: MCP error hints are one language", async () => {
    const tab = (await cli(owner, ["open", `${origin}/page`])).data.tab;
    await cli({ BB_SESSION_ID: "hint-mcp" }, ["snapshot", "-i", "--tab", tab]);
    const def = await mcp("hint-mcp");
    const full = await mcp("hint-mcp-full", "full");
    const withBody = await mcp("hint-mcp-intruder", "full");
    try {
      await def.fail("mcp bad tab", "browser_snapshot", { tab: "zzzz" }, "tab_not_found");
      await def.fail("mcp unknown ref", "browser_click", { ref: "999", tab }, "unknown_ref");
      await def.fail("mcp no-eval", "browser_eval", { script: "1+1", tab }, "permission");
      await def.fail("mcp site_info missing", "site_info", { name: "nope/missing" }, "adapter_not_found");
      await full.fail("mcp site_run missing", "site_run", { name: "nope/missing" }, "adapter_not_found");
      await withBody.fail("mcp --with-body on another session's tab", "browser_network", { networkCommand: "requests", withBody: true, tab }, "permission");
      await full.ok("browser_tab_claim", { tab });
      await full.fail("mcp task_update on a tab claimed without intent", "browser_task_update", { tab, progress: "x" }, "not_bound");
      await full.ok("browser_tab_release", { tab });
    } finally {
      await Promise.all([def.close(), full.close(), withBody.close()]);
    }
    await cli(owner, ["tab", "close", "--id", tab]);

    // Connect-only MCP with no daemon: the errors follow the rule and, off Windows, never mention the tray.
    const empty = mkdtempSync(join(tmpdir(), "ma-e2e-nodaemon-"));
    const lonely = new Client({ name: "e2e", version: "0" });
    await lonely.connect(new StdioClientTransport({
      command: process.execPath,
      args: [join(h.dist, "mcp.js")],
      env: { ...process.env, BB_BROWSER_HOME: empty, MA_BROWSER_CONNECT_ONLY: "1", BB_SESSION_ID: "hint-lonely" },
      stderr: "ignore",
    }));
    try {
      for (const [tool, args] of [["site_list", {}], ["browser_mode", { mode: "headless" }], ["browser_tab_list", {}]]) {
        const r = await lonely.callTool({ name: tool, arguments: args });
        const text = r.content.map((c) => c.text ?? "").join("\n");
        assert.equal(!!r.isError, true, `${tool}: ${text}`);
        const info = JSON.parse(text);
        expectHint(`connect-only ${tool}`, { success: false, ...info });
        if (process.platform !== "win32") assert.doesNotMatch(text, /托盘|tray/i, `${tool} on Linux`);
        // The hint says to start the service; the action is the command that starts it, not one that only looks.
        if (process.platform !== "win32") assert.equal(info.action, "systemctl --user start ma-browser-daemon", `${tool}: ${text}`);
      }
    } finally {
      await lonely.close();
      rmSync(empty, { recursive: true, force: true });
    }
    // A site CLI that fails without JSON (Chinese text on stderr): the MCP error stays English, the raw text stays out.
    const brokenDist = mkdtempSync(join(tmpdir(), "ma-e2e-brokencli-"));
    cpSync(h.dist, brokenDist, { recursive: true });
    writeFileSync(join(brokenDist, "cli.js"), `process.stderr.write("历史记录读不了：数据库被锁住了\\n"); process.exit(1);\n`);
    const broken = new Client({ name: "e2e", version: "0" });
    await broken.connect(new StdioClientTransport({
      command: process.execPath,
      args: [join(brokenDist, "mcp.js")],
      env: { ...process.env, BB_BROWSER_HOME: h.home, BB_BROWSER_CDP_URL: `http://127.0.0.1:${h.cdpPort}`, BB_SESSION_ID: "hint-broken" },
      stderr: "ignore",
    }));
    try {
      const r = await broken.callTool({ name: "site_recommend", arguments: {} });
      const text = r.content.map((c) => c.text ?? "").join("\n");
      assert.equal(!!r.isError, true, text);
      const info = JSON.parse(text);
      expectHint("mcp site_recommend with a non-JSON CLI failure", { success: false, ...info }, "site_cli_failed");
      assert.doesNotMatch(text, /数据库被锁住/, "the raw stderr is not passed on as the error");
      assert.equal(info.action, "ma-browser site recommend");
    } finally {
      await broken.close();
      rmSync(brokenDist, { recursive: true, force: true });
    }
    console.log(seen.map((s) => `  ${s}`).join("\n"));
  });
});
