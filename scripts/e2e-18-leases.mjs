#!/usr/bin/env node
// Item 18: an exclusive lease cannot get stuck. A restarted MCP server (new
// session ID) can force-release the lease its old self left behind, a lease
// whose holder goes quiet lapses after the TTL, and an expired session closes
// only the tabs it opened itself. TTLs are shortened via env for the test;
// the defaults (30 min lease, 24 h session) are covered by the unit tests.
// Usage: CHROMIUM=<chrome> node scripts/e2e-18-leases.mjs [dist]
import assert from "node:assert/strict";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { sleep, startHarness } from "./lib/e2e-sessions-harness.mjs";
import { useOwnNamespaces } from "./lib/own-namespaces.mjs";

await useOwnNamespaces();

const LEASE_TTL_S = 6;
const h = await startHarness({ daemonEnv: { BB_LEASE_TTL_MINUTES: String(LEASE_TTL_S / 60) } });
const { cli, origin, check } = h;

/** A fresh MCP server process: no BB_SESSION_ID, so it picks a new random session ID each start. */
async function startMcp() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "BB_SESSION_ID"));
  const client = new Client({ name: "e2e-18", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [join(h.dist, "mcp.js")],
    env: { ...env, BB_BROWSER_HOME: h.home, MA_BROWSER_CONNECT_ONLY: "1" },
  }));
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { ok: r.isError !== true, text: r.content.map((c) => c.text ?? "").join("\n") };
  };
  return { client, call };
}

await h.run(async () => {
  let tab;
  await check("MCP restart: the new session is blocked, then force-releases the old session's lease", async () => {
    const first = await startMcp();
    const opened = await first.call("browser_tab_new", { url: `${origin}/leased` });
    assert.ok(opened.ok, opened.text);
    tab = JSON.parse(opened.text).tab;
    const claim = await first.call("browser_tab_claim", { tab });
    assert.ok(claim.ok, claim.text);
    const oldOwner = JSON.parse(claim.text).owner;
    await first.client.close();

    const second = await startMcp();
    try {
      const blocked = await second.call("browser_snapshot", { tab });
      assert.equal(blocked.ok, false);
      assert.match(blocked.text, /exclusively held/);
      const polite = await second.call("browser_tab_release", { tab });
      assert.equal(polite.ok, false, "a plain release does not take someone else's lease");
      assert.match(polite.text, /--force/);
      const forced = await second.call("browser_tab_release", { tab, force: true });
      assert.ok(forced.ok, forced.text);
      const status = await h.status();
      assert.equal(status.tabs.find((t) => t.shortId === tab).leaseOwner, undefined);
      assert.ok(status.sessions.some((s) => s.id === oldOwner), "the old MCP session is still known; only its lease went");
      assert.ok((await second.call("browser_snapshot", { tab })).ok);
    } finally {
      await second.client.close();
    }
  });

  await check("CLI: tab release --force frees another session's lease", async () => {
    await cli({ BB_SESSION_ID: "holder" }, ["tab", "claim", "--id", tab]);
    const refused = await cli({ BB_SESSION_ID: "other" }, ["tab", "release", "--id", tab], { allowFailure: true });
    assert.equal(refused.success, false);
    assert.equal(refused.action, `ma-browser tab release --id ${tab} --force`);
    assert.equal(refused.code, "lease_conflict");
    const forced = await cli({ BB_SESSION_ID: "other" }, ["tab", "release", "--id", tab, "--force"]);
    assert.equal(forced.data.released, true);
    assert.ok((await cli({ BB_SESSION_ID: "other" }, ["get", "url", "--tab", tab])).success);
    assert.match(h.daemonLog(), /Session other force-released tab/);
  });

  await check(`TTL: the lease of an MCP server that went away lapses after ${LEASE_TTL_S}s idle; an active holder keeps it`, async () => {
    const gone = await startMcp();
    const quietTab = JSON.parse((await gone.call("browser_tab_new", { url: `${origin}/quiet` })).text).tab;
    assert.ok((await gone.call("browser_tab_claim", { tab: quietTab })).ok);
    await gone.client.close();
    await cli({ BB_SESSION_ID: "busy" }, ["tab", "claim", "--id", tab]);
    const t0 = Date.now();
    assert.match((await cli({ BB_SESSION_ID: "other" }, ["get", "url", "--tab", quietTab], { allowFailure: true })).error, /exclusively held/, "held before the TTL");
    while (Date.now() - t0 < (LEASE_TTL_S + 4) * 1000) {
      await cli({ BB_SESSION_ID: "busy" }, ["get", "url", "--tab", tab]); // keeps "busy" active
      await sleep(1000);
    }
    assert.ok((await cli({ BB_SESSION_ID: "other" }, ["get", "url", "--tab", quietTab])).success, "idle holder's lease lapsed");
    assert.match((await cli({ BB_SESSION_ID: "other" }, ["get", "url", "--tab", tab], { allowFailure: true })).error, /exclusively held/, "active holder keeps its lease");
    assert.match(h.daemonLog(), new RegExp(`Lease on tab ${quietTab} lapsed`));
  });

  await check("session expiry closes only the tabs that session opened", async () => {
    await h.stopDaemon();
    await h.startDaemon({ BB_SESSION_IDLE_HOURS: String(8 / 3600) }); // 8 s
    const tabs = async () => (await cli({ BB_SESSION_ID: "observer" }, ["tab", "list"])).data.tabs.map((t) => t.tab);
    const kept = (await cli({ BB_SESSION_ID: "keeper" }, ["tab", "new", `${origin}/keeper`])).data.tab;
    const own1 = (await cli({ BB_SESSION_ID: "leaver" }, ["tab", "new", `${origin}/leaver-1`])).data.tab;
    const own2 = (await cli({ BB_SESSION_ID: "leaver" }, ["tab", "new", `${origin}/leaver-2`])).data.tab;
    // Handed back to the user: no longer the session's, so its expiry leaves it open.
    const released = (await cli({ BB_SESSION_ID: "leaver" }, ["tab", "new", `${origin}/leaver-released`])).data.tab;
    assert.equal((await cli({ BB_SESSION_ID: "leaver" }, ["tab", "release", "--id", released])).data.released, true);
    await cli({ BB_SESSION_ID: "leaver" }, ["get", "url", "--tab", kept]); // uses, but did not open, the keeper's tab
    const before = await tabs();
    assert.ok([kept, own1, own2, released].every((t) => before.includes(t)));
    const t0 = Date.now();
    while (Date.now() - t0 < 14_000) {
      await cli({ BB_SESSION_ID: "keeper" }, ["get", "url", "--tab", kept]); // keeper stays active
      await sleep(1000);
    }
    const after = await tabs();
    assert.ok(!after.includes(own1) && !after.includes(own2), `the expired session's own tabs are closed: ${after}`);
    assert.ok(after.includes(kept), "a tab it only used stays open");
    assert.ok(after.includes(released), "a tab it opened and released stays open");
    assert.ok(before.filter((t) => t !== own1 && t !== own2).every((t) => after.includes(t)), "every other tab stays open");
    assert.match(h.daemonLog(), new RegExp(`Closed tab ${own1}: opened by expired session leaver`));
  });
});
