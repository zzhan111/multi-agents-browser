// ma-guard: test-only — test or measurement tooling: it ends only the throwaway browsers, daemons and helpers it started itself (restart-guard.mjs)
// Batch 3 item 17: time MCP calls through the entry agents use on WIN
// (`node dist/mcp.js` over stdio, MA_BROWSER_CONNECT_ONLY=1, as magpie's library.json sets it).
// Read-only: it only calls browser_tab_list, so no tab is opened, closed or changed.
//
//   node scripts/mcp-latency.mjs [dist] [calls=50] [limitMs=1000]
// Prints one line per call and a JSON summary; exits 1 if any call fails or exceeds the limit.
import { spawn } from "node:child_process";
import { resolve } from "node:path";

const dist = resolve(process.argv[2] ?? "dist");
const calls = Number(process.argv[3] ?? 50);
const limitMs = Number(process.argv[4] ?? 1000);

const child = spawn(process.execPath, [resolve(dist, "mcp.js")], {
  env: { ...process.env, MA_BROWSER_CONNECT_ONLY: "1" },
  stdio: ["pipe", "pipe", "inherit"],
  windowsHide: true,
});
const waiting = new Map();
let buf = "";
child.stdout.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); }
  }
});
let nextId = 1;
const rpc = (method, params) => new Promise((res) => {
  const id = nextId++;
  waiting.set(id, res);
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
});

const t0 = performance.now();
await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mcp-latency", version: "1" } });
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
const initMs = Math.round(performance.now() - t0);

const times = [];
let failures = 0;
for (let i = 1; i <= calls; i++) {
  const start = performance.now();
  const resp = await rpc("tools/call", { name: "browser_tab_list", arguments: {} });
  const ms = Math.round(performance.now() - start);
  const failed = Boolean(resp.error || resp.result?.isError);
  if (failed) failures++;
  times.push(ms);
  console.log(`${String(i).padStart(2)} browser_tab_list ${String(ms).padStart(5)} ms${failed ? `  ERROR ${JSON.stringify(resp.error ?? resp.result?.content).slice(0, 200)}` : ""}`);
}
child.stdin.end();
child.kill();

const sorted = [...times].sort((a, b) => a - b);
const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
const summary = { calls, initMs, failures, minMs: sorted[0], p50Ms: pct(50), p95Ms: pct(95), maxMs: sorted.at(-1), overLimit: times.filter((t) => t > limitMs).length, limitMs };
console.log(JSON.stringify(summary));
process.exit(failures || summary.overLimit ? 1 : 0);
