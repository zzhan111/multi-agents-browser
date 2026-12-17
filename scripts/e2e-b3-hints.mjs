#!/usr/bin/env node
// Batch 3 item 16: every error hint is in one language (Chinese, like the rest)
// and says each sentence once, including the first full-budget timeout on a tab
// another session opened (batch 2 printed "...or 标签 <id> 不是当前会话打开的...; if it persists...").
// Usage: CHROMIUM=<chrome> node scripts/e2e-b3-hints.mjs [dist]
import assert from "node:assert/strict";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { sleep, startHarness } from "./lib/e2e-sessions-harness.mjs";

/** Same rule as packages/shared/src/__tests__/hint-language.ts. */
function hintProblem(hint) {
  if (!/\p{Script=Han}/u.test(hint)) return "no Chinese";
  const prose = hint.replace(/(?:https?|chrome):\/\/\S+/g, " ").replace(/ma-browser(?: [-\w<>@:./=]+)*/g, " ");
  const english = prose.match(/[A-Za-z][\w.-]*(?:[ ,;:]+[A-Za-z][\w.-]*){2,}/);
  if (english) return `English prose "${english[0]}"`;
  const sentences = hint.split(/[。；！？\n]/).map((s) => s.trim()).filter(Boolean);
  const repeated = sentences.find((s, i) => sentences.indexOf(s) !== i);
  return repeated ? `repeated "${repeated}"` : null;
}

const h = await startHarness();
const { cli, check, origin } = h;
const owner = { BB_SESSION_ID: "hint-owner" };
const other = { BB_SESSION_ID: "hint-other" };
const seen = [];
const expectHint = (name, r, code) => {
  assert.equal(r.success, false, `${name}: ${JSON.stringify(r)}`);
  if (code) assert.equal(r.code, code, `${name}: ${JSON.stringify(r)}`);
  assert.ok(typeof r.hint === "string" && r.hint, `${name}: has a hint`);
  assert.equal(hintProblem(r.hint), null, `${name}: ${r.hint}`);
  assert.ok(!r.error.includes(r.hint), `${name}: the hint is not repeated in the error`);
  seen.push(`${name} [${r.code}]: ${r.hint}`);
};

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
    const client = new Client({ name: "e2e", version: "0" });
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [join(h.dist, "mcp.js")],
      env: { ...process.env, BB_BROWSER_HOME: h.home, BB_BROWSER_CDP_URL: `http://127.0.0.1:${h.cdpPort}`, BB_SESSION_ID: "hint-mcp", BB_SESSION_SCOPE: "" },
      stderr: "ignore",
    }));
    try {
      for (const [name, tool, args] of [["mcp bad tab", "browser_snapshot", { tab: "zzzz" }], ["mcp unknown ref", "browser_click", { ref: "999", tab: "zzzz" }]]) {
        const r = await client.callTool({ name: tool, arguments: args });
        assert.equal(!!r.isError, true, name);
        const text = r.content.map((c) => c.text ?? "").join("\n");
        expectHint(name, { success: false, ...JSON.parse(text) });
      }
    } finally {
      await client.close();
    }
    console.log(seen.map((s) => `  ${s}`).join("\n"));
  });
});
