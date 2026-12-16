import { test } from "node:test";
import assert from "node:assert/strict";
import { SessionManager, expireIdleSessions, expireStaleLeases } from "../session-state.js";
import { TabStateManager } from "../tab-state.js";

test("idle sessions expire and release the tab leases they hold", () => {
  const sessions = new SessionManager();
  const tabs = new TabStateManager();
  const stale = tabs.addTab("AAAA0000000000000000000000000001");
  const active = tabs.addTab("AAAA0000000000000000000000000002");
  sessions.getOrCreate("gone-agent").lastSeen = 1_000;
  sessions.getOrCreate("busy-agent").lastSeen = 9_000;
  Object.assign(stale, { leaseOwner: "gone-agent", leaseMode: "exclusive" });
  Object.assign(active, { leaseOwner: "busy-agent", leaseMode: "exclusive" });

  const removed = expireIdleSessions(sessions, tabs.allTabs(), 5_000, 10_000);

  assert.deepEqual(removed, ["gone-agent"]);
  assert.deepEqual(sessions.all().map((s) => s.id), ["busy-agent"]);
  assert.deepEqual([stale.leaseOwner, stale.leaseMode], [undefined, "shared"]);
  assert.deepEqual([active.leaseOwner, active.leaseMode], ["busy-agent", "exclusive"]);
});

test("exclusive leases lapse once the holder is idle past the TTL or unknown (restarted MCP)", () => {
  const sessions = new SessionManager();
  const tabs = new TabStateManager();
  const [quiet, busy, orphan, shared] = [1, 2, 3, 4].map((n) => tabs.addTab(`BBBB000000000000000000000000000${n}`));
  sessions.getOrCreate("quiet").lastSeen = 0;
  sessions.getOrCreate("busy").lastSeen = 29 * 60_000;
  Object.assign(quiet, { leaseOwner: "quiet", leaseMode: "exclusive" });
  Object.assign(busy, { leaseOwner: "busy", leaseMode: "exclusive" });
  Object.assign(orphan, { leaseOwner: "mcp-before-restart", leaseMode: "exclusive" });
  Object.assign(shared, { leaseOwner: "quiet", leaseMode: "shared" });

  const released = expireStaleLeases(sessions, tabs.allTabs(), 30 * 60_000, 30 * 60_000 + 1);

  assert.deepEqual(released, [quiet, orphan]);
  assert.deepEqual([quiet.leaseOwner, orphan.leaseOwner, busy.leaseOwner], [undefined, undefined, "busy"]);
  assert.equal(shared.leaseOwner, "quiet", "shared claims block nobody and are left alone");
  assert.equal(sessions.all().length, 2, "lapsing a lease does not end the session");
});
