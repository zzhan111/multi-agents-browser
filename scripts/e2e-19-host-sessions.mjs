#!/usr/bin/env node
// Item 19: without BB_SESSION_ID, the CLI takes its session from the agent
// host (Claude Code, Codex, pi, Amp), so two host sessions keep separate tab
// cursors instead of sharing "default".
// Usage: CHROMIUM=<chrome> node scripts/e2e-19-host-sessions.mjs [dist]
import assert from "node:assert/strict";
import { startHarness } from "./lib/e2e-sessions-harness.mjs";
import { useOwnNamespaces } from "./lib/own-namespaces.mjs";

await useOwnNamespaces();

const h = await startHarness();
const { cli, origin, check } = h;

await h.run(async () => {
  const hosts = [
    ["claude-code", "CLAUDE_CODE_SESSION_ID"],
    ["codex", "CODEX_THREAD_ID"],
    ["pi", "PI_SESSION_ID"],
    ["amp", "AMP_CURRENT_THREAD_ID"],
    ["amp", "AMP_THREAD_ID"],
  ];
  for (const [host, name] of hosts) {
    await check(`${name}: two ${host} sessions keep their own current tab`, async () => {
      const a = { [name]: `${host}-one` };
      const b = { [name]: `${host}-two` };
      await cli(a, ["open", `${origin}/a-${name}`]);
      await cli(b, ["open", `${origin}/b-${name}`]);
      const [pa, pb] = [(await cli(a, ["get", "url"])).data.value, (await cli(b, ["get", "url"])).data.value];
      assert.deepEqual([pa, pb], [`${origin}/a-${name}`, `${origin}/b-${name}`], "each session sees the tab it opened last");
      const ids = (await h.status()).sessions.map((s) => s.id);
      assert.ok(ids.includes(`${host}:${host}-one`) && ids.includes(`${host}:${host}-two`), `sessions named after the host: ${ids}`);
    });
  }

  await check("BB_SESSION_ID still wins over the host's session ID", async () => {
    await cli({ BB_SESSION_ID: "explicit", CLAUDE_CODE_SESSION_ID: "ignored" }, ["open", `${origin}/explicit`]);
    const ids = (await h.status()).sessions.map((s) => s.id);
    assert.ok(ids.includes("explicit") && !ids.includes("claude-code:ignored"), String(ids));
  });

  await check("control: with no host session ID both callers share the default session (old behaviour)", async () => {
    await cli({}, ["open", `${origin}/first`]);
    await cli({}, ["open", `${origin}/second`]);
    assert.equal((await cli({}, ["get", "url"])).data.value, `${origin}/second`);
    assert.ok((await h.status()).sessions.some((s) => s.id === "default"));
  });
});
