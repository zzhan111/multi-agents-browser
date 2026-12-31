#!/usr/bin/env node
// ma-guard: test-only — test or measurement tooling: it ends only the throwaway browsers, daemons and helpers it started itself (restart-guard.mjs)
// Batch 3 items 9-10 (--remote): the CLI and MCP drive a daemon on "another
// machine" through an on-demand SSH channel, and move files both ways.
// A user-mode sshd on loopback stands in for the Windows box: the "remote"
// daemon and its isolated Chromium run under the harness's home; the client
// uses a separate BB_BROWSER_HOME that has no daemon of its own. sshd's debug
// log proves every request crossed SSH (a client that silently dialed the
// port directly would reach the same daemon and pass otherwise).
// Needs /usr/sbin/sshd (CI installs openssh-server); without it the suite is
// skipped locally and fails under CI=true.
// Usage: CHROMIUM=<chrome> node scripts/e2e-b3-09-remote.mjs [dist]
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { freePort, sleep, startHarness } from "./lib/e2e-sessions-harness.mjs";

const { errorInfoProblems } = await import(new URL("../packages/shared/dist/index.js", import.meta.url).href);

const SSHD = ["/usr/sbin/sshd", "/usr/bin/sshd"].find(existsSync);
if (!SSHD) {
  console.log("SKIP e2e-b3-09-remote: no sshd on this machine");
  process.exit(process.env.CI ? 1 : 0);
}

const h = await startHarness();
const { check } = h;
// The "remote" browser saves downloads under the test home, not in ~/Downloads.
mkdirSync(join(h.home, "browser", "profile", "Default"), { recursive: true });
writeFileSync(join(h.home, "browser", "profile", "Default", "Preferences"), JSON.stringify({ download: { default_directory: join(h.home, "browser-downloads"), prompt_for_download: false } }));
const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const timed = async (fn) => { const t = performance.now(); const r = await fn(); return [r, Math.round(performance.now() - t)]; };

// Files: the download is served with a fixed body; the upload is random bytes.
const downloadBody = Buffer.from(Array.from({ length: 70_000 }, (_, i) => (i * 31 + (i >> 8)) & 255));
const uploadBody = Buffer.from(Array.from({ length: 200_000 }, () => Math.floor(Math.random() * 256)));
const pages = createServer((req, res) => {
  if (req.url === "/file.bin") {
    res.setHeader("content-type", "application/octet-stream");
    res.setHeader("content-disposition", "attachment; filename=remote-file.bin");
    return void res.end(downloadBody);
  }
  res.setHeader("content-type", "text/html");
  res.end(`<title>remote-fixture</title>
<button id="go" onclick="window.clicks=(window.clicks||0)+1">Go</button>
<input id="f" type="file" onchange="this.files[0].arrayBuffer().then(b=>crypto.subtle.digest('SHA-256',b)).then(d=>{window.__upSha=Array.from(new Uint8Array(d),x=>x.toString(16).padStart(2,'0')).join('')})">
<a id="dl" href="/file.bin">Get file</a>`);
});
await new Promise((r) => pages.listen(0, "127.0.0.1", r));
const fixture = `http://127.0.0.1:${pages.address().port}/fixture`;

// ---------------------------------------------------------------------------
// The "remote machine": a user-mode sshd on loopback
// ---------------------------------------------------------------------------
const sshDir = join(h.home, "ssh");
mkdirSync(sshDir, { mode: 0o700 });
for (const key of ["host", "client"]) execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(sshDir, key)]);
writeFileSync(join(sshDir, "authorized_keys"), readFileSync(join(sshDir, "client.pub")));
const sshPort = await freePort();
writeFileSync(join(sshDir, "known_hosts"), `[127.0.0.1]:${sshPort} ${readFileSync(join(sshDir, "host.pub"), "utf8")}`);
writeFileSync(join(sshDir, "sshd_config"), [
  `Port ${sshPort}`, "ListenAddress 127.0.0.1", `HostKey ${join(sshDir, "host")}`,
  `AuthorizedKeysFile ${join(sshDir, "authorized_keys")}`, "PasswordAuthentication no", "KbdInteractiveAuthentication no",
  "UsePAM no", "StrictModes no", `PidFile ${join(sshDir, "sshd.pid")}`, "LogLevel DEBUG1",
].join("\n") + "\n");
const sshdLog = join(sshDir, "sshd.log");
const sshd = spawn(SSHD, ["-D", "-f", join(sshDir, "sshd_config"), "-E", sshdLog], { stdio: "ignore" });
const ssh = (args) => execFileSync("ssh", [
  "-F", "/dev/null", "-p", String(sshPort), "-i", join(sshDir, "client"), "-o", "IdentitiesOnly=yes",
  "-o", `UserKnownHostsFile=${join(sshDir, "known_hosts")}`, "-o", "StrictHostKeyChecking=yes", "-o", "BatchMode=yes", ...args,
], { encoding: "utf8" });
for (let i = 0; ; i++) {
  try { ssh(["127.0.0.1", "true"]); break; } catch (e) { if (i > 50) throw new Error(`sshd did not come up: ${e.message}`); await sleep(100); }
}
/** Channels sshd opened to a daemon port, i.e. requests that really went over SSH. */
const tunnelled = () => (readFileSync(sshdLog, "utf8").match(new RegExp(`server_request_direct_tcpip: .*target 127\\.0\\.0\\.1 port ${h.httpPort}\\b`, "g")) ?? []).length;

// ---------------------------------------------------------------------------
// The client machine: its own home, a remotes.json, no daemon
// ---------------------------------------------------------------------------
const client = join(h.home, "client");
mkdirSync(client);
const remoteEntry = (extra = {}) => ({
  ssh: "127.0.0.1", port: h.httpPort, remoteDaemonJson: join(h.home, "daemon.json"), controlPersist: 3,
  sshOptions: ["-F", "/dev/null", "-p", String(sshPort), "-i", join(sshDir, "client"), "-o", "IdentitiesOnly=yes",
    "-o", `UserKnownHostsFile=${join(sshDir, "known_hosts")}`, "-o", "StrictHostKeyChecking=yes"],
  ...extra,
});
writeFileSync(join(client, "remotes.json"), JSON.stringify({ remotes: { box: remoteEntry(), down: remoteEntry({ port: await freePort() }) } }));
const tokenFile = join(client, "remotes", "box.token");
const env = { BB_BROWSER_HOME: client, BB_SESSION_ID: "remote-e2e" };

/** CLI as the remote client: `ma-browser --remote <name> ...args --json`, with stdout and stderr. */
function cli(args, { remote = "box", allowFailure = false, extraEnv = {} } = {}) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [join(h.dist, "cli.js"), "--remote", remote, ...args, "--json"], {
      env: { ...process.env, ...env, ...extraEnv }, timeout: 60_000,
    }, (error, stdout, stderr) => {
      outputs.push(stdout, stderr);
      let json;
      try { json = JSON.parse(stdout); } catch { return reject(new Error(`${args.join(" ")}: ${stdout || stderr || error?.message}`)); }
      if (json.success === false && !allowFailure) return reject(new Error(`${args.join(" ")}: ${json.error}`));
      resolve(json);
    });
  });
}
const outputs = [];
/** Every token the remote daemon has used in this run. */
const tokens = new Set();
const token = () => { const t = JSON.parse(readFileSync(join(h.home, "daemon.json"), "utf8")).token; tokens.add(t); return t; };
const masters = () => { try { return execFileSync("pgrep", ["-f", `${join(client, "remotes")}/.*\\.ctl`], { encoding: "utf8" }).trim(); } catch { return ""; } };
/** pid and all its descendants. */
const tree = (pid) => {
  let kids = [];
  try { kids = execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).trim().split("\n").filter(Boolean).map(Number); } catch { /* none */ }
  return [pid, ...kids.flatMap(tree)];
};
/**
 * TCP ports that the given processes listen on (IPv4 and IPv6). Only this
 * test's own client processes count: other programs on the machine may open
 * ports meanwhile.
 */
const listeningPortsOf = (pids) => {
  const inodes = new Set(pids.flatMap((pid) => {
    try { return readdirSync(`/proc/${pid}/fd`).map((fd) => { try { return execFileSync("readlink", [`/proc/${pid}/fd/${fd}`], { encoding: "utf8" }).trim(); } catch { return ""; } }); } catch { return []; }
  }).map((l) => /^socket:\[(\d+)\]$/.exec(l)?.[1]).filter(Boolean));
  return ["/proc/net/tcp", "/proc/net/tcp6"].flatMap((f) => {
    try { return readFileSync(f, "utf8").split("\n").slice(1).map((l) => l.trim().split(/\s+/)).filter((c) => c[3] === "0A" && inodes.has(c[9])).map((c) => parseInt(c[1].split(":")[1], 16)); } catch { return []; }
  });
};
const masterPids = () => masters().split("\n").filter(Boolean).map(Number);
const commandLines = [];
const sampleCommandLines = () => { try { commandLines.push(execFileSync("ps", ["-eo", "args"], { encoding: "utf8" })); } catch { /* no ps */ } };

/** MCP client against the remote: mcp.js directly, or through the documented `cli.js --mcp --remote` entry. */
async function mcp({ viaCli = false } = {}) {
  const c = new Client({ name: "e2e-remote", version: "0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: viaCli ? [join(h.dist, "cli.js"), "--mcp", "--remote", "box"] : [join(h.dist, "mcp.js"), "--remote", "box"],
    env: { ...process.env, ...env, BB_SESSION_ID: "remote-e2e-mcp", BB_SESSION_SCOPE: "" }, stderr: "ignore",
  });
  await c.connect(transport);
  const call = async (name, args = {}) => {
    const r = await c.callTool({ name, arguments: args });
    const text = r.content.map((x) => x.text ?? "").join("\n");
    outputs.push(text);
    return { isError: !!r.isError, text };
  };
  return { call, pid: transport.pid, close: () => c.close() };
}

/** The five item-9 steps through an MCP client; the click must land exactly once. */
async function mcpFiveSteps(m) {
  assert.equal((await m.call("browser_tab_list")).isError, false);
  const tab = JSON.parse((await m.call("browser_open", { url: fixture })).text).tab;
  const snap = await m.call("browser_snapshot", { tab });
  const ref = snap.text.match(/(@\d+) button "Go"/)?.[1];
  assert.ok(ref, snap.text);
  assert.equal((await m.call("browser_click", { ref, tab })).isError, false);
  assert.equal((await h.cli({ BB_SESSION_ID: "remote-e2e" }, ["eval", "window.clicks", "--tab", tab])).data.result, 1);
  assert.equal((await m.call("browser_tab_close", { tab })).isError, false);
}

try {
  await h.run(async () => {
    token();

    await check("item 9: CLI --remote runs tab list, open, snapshot, click, tab close over SSH; first call < 5 s, then < 1 s each", async () => {
      const t0 = tunnelled();
      const [list, first] = await timed(() => cli(["tab", "list"]));
      assert.ok(Array.isArray(list.data.tabs));
      const steps = [];
      const [opened, ms1] = await timed(() => cli(["open", fixture]));
      const tab = opened.data.tab;
      steps.push(ms1);
      sampleCommandLines();
      const [snap, ms2] = await timed(() => cli(["snapshot", "-i", "--tab", tab]));
      steps.push(ms2);
      const ref = Object.entries(snap.data.snapshotData.refs).find(([, r]) => r.name === "Go")[0];
      const [, ms3] = await timed(() => cli(["click", ref, "--tab", tab]));
      steps.push(ms3);
      assert.equal((await h.cli({ BB_SESSION_ID: "remote-e2e" }, ["eval", "window.clicks", "--tab", tab])).data.result, 1, "the click landed once on the remote daemon's tab");
      const [, ms4] = await timed(() => cli(["tab", "close", "--id", tab]));
      steps.push(ms4);
      console.log(`  first call ${first}ms; then ${steps.join("/")}ms`);
      assert.ok(first < 5000, `first call took ${first}ms`);
      for (const ms of steps) assert.ok(ms < 1000, `a later call took ${ms}ms`);
      assert.equal(tunnelled() - t0, 5, "each of the 5 commands crossed sshd, on one channel each");
      assert.ok(!existsSync(join(client, "daemon.json")), "no local daemon was started");
      assert.equal(statSync(tokenFile).mode & 0o777, 0o600, "token file is mode 600");
    });

    await check("item 9: MCP --remote runs the same steps over SSH", async () => {
      const t0 = tunnelled();
      const m = await mcp();
      try {
        await mcpFiveSteps(m);
        sampleCommandLines();
        const ports = listeningPortsOf([...tree(m.pid), ...masterPids()]);
        assert.deepEqual(ports, [], `the MCP server and SSH master listen on no port (${ports.join(",")})`);
      } finally {
        await m.close();
      }
      assert.ok(tunnelled() - t0 >= 5, `MCP requests crossed sshd (${tunnelled() - t0})`);
    });

    await check("item 9: the documented entry `ma-browser --mcp --remote` completes the MCP handshake and the same steps", async () => {
      const t0 = tunnelled();
      const m = await mcp({ viaCli: true });
      try {
        await mcpFiveSteps(m);
      } finally {
        await m.close();
      }
      assert.ok(tunnelled() - t0 >= 5, `requests crossed sshd (${tunnelled() - t0})`);
    });

    await check("item 9: each command costs one SSH channel once the token is known", async () => {
      await cli(["tab", "list"]);
      const t0 = tunnelled();
      await cli(["tab", "list"]);
      assert.equal(tunnelled() - t0, 1, "one channel for one CLI command (no /status pre-check)");
      const m = await mcp();
      try {
        const t1 = tunnelled();
        await m.call("browser_tab_list");
        await m.call("browser_tab_list");
        assert.equal(tunnelled() - t1, 2, "one channel per MCP tool call");
      } finally {
        await m.close();
      }
    });

    await check("item 10: upload sends the client's file to the remote page; download saves the remote file here; hashes match", async () => {
      const tab = (await cli(["open", fixture])).data.tab;
      const up = join(client, "to-upload.bin");
      writeFileSync(up, uploadBody);
      const uploaded = await cli(["upload", "#f", up, "--tab", tab]);
      assert.equal(uploaded.data.uploadedFiles[0].size, uploadBody.length);
      await sleep(300);
      const seen = await h.cli({ BB_SESSION_ID: "remote-e2e" }, ["eval", "window.__upSha", "--tab", tab]);
      assert.equal(seen.data.result, sha(uploadBody), "the page hashed exactly the uploaded bytes");
      assert.ok(!uploaded.data.files[0].startsWith(client), "the remote side used its own copy, not the client's path");

      const out = join(client, "downloads");
      const got = await cli(["download", "#dl", "--out", out, "--tab", tab]);
      assert.equal(got.data.download.sha256, sha(downloadBody));
      assert.equal(got.data.download.path, join(out, "remote-file.bin"));
      assert.equal(sha(readFileSync(got.data.download.path)), sha(downloadBody), "the saved file matches what the site served");
      assert.equal(got.data.download.data, undefined, "the bytes are not echoed to stdout");

      // MCP: the same download, on its own tab, into another directory.
      const m = await mcp();
      try {
        const own = JSON.parse((await m.call("browser_open", { url: fixture })).text).tab;
        const r = await m.call("browser_download", { selector: "#dl", tab: own, dir: join(client, "mcp-downloads") });
        assert.equal(r.isError, false, r.text);
        const meta = JSON.parse(r.text).download;
        assert.equal(sha(readFileSync(meta.path)), sha(downloadBody));
        assert.ok(meta.path.startsWith(join(client, "mcp-downloads")));
        await m.call("browser_tab_close", { tab: own });
      } finally {
        await m.close();
      }
      await cli(["tab", "close", "--id", tab]);
    });

    await check("item 9: a restarted remote daemon's new token is fetched again; nothing listens on this machine; the channel closes after use", async () => {
      const old = token();
      await h.stopDaemon();
      await h.startDaemon();
      assert.notEqual(token(), old, "the daemon rotated its token");
      assert.equal((await cli(["tab", "list"])).success, true, "the client refetched the token after a 401");
      assert.equal(readFileSync(tokenFile, "utf8"), token());

      assert.ok(masters(), "the shared SSH connection is up while in use");
      const ports = listeningPortsOf(masterPids());
      assert.deepEqual(ports, [], `the SSH master listens on no port (${ports.join(",")})`);
      await sleep(5000); // controlPersist is 3 s in this config
      assert.equal(masters(), "", "the SSH connection closed itself after use");
      assert.deepEqual(readdirSync(join(client, "remotes")).filter((f) => f.endsWith(".ctl")), [], "no control socket left");
    });

    await check("item 9: a hung or dead SSH connection is replaced on the next call; 100 calls stay under 1 s at p95", async () => {
      // On a real link ssh exits well after the reply, and the CLI exits 25 ms after it:
      // an ssh that holds its output open for 1 s after a forward reproduces that here.
      const shim = join(client, "slow-ssh");
      mkdirSync(shim, { recursive: true });
      const realSsh = execFileSync("sh", ["-c", "command -v ssh"], { encoding: "utf8" }).trim();
      writeFileSync(join(shim, "ssh"), `#!/bin/sh\ncase " $* " in *" -W "*) "${realSsh}" "$@"; rc=$?; sleep 1; exit $rc;; esac\nexec "${realSsh}" "$@"\n`);
      chmodSync(join(shim, "ssh"), 0o755);
      const slow = { extraEnv: { PATH: `${shim}:${process.env.PATH}` } };
      await cli(["tab", "list"], slow);
      // The master renames itself "ssh: <ControlPath> [mux]"; the shim's sh also carries the path in its argv.
      const mux = () => { try { return execFileSync("pgrep", ["-f", `${join(client, "remotes")}/.*\\.ctl \\[mux\\]`], { encoding: "utf8" }).trim().split("\n").filter(Boolean).map(Number); } catch { return []; } };
      const [frozen] = mux();
      assert.ok(frozen, "the shared SSH connection is up");
      process.kill(frozen, "SIGSTOP");
      const runs = [];
      try {
        for (let i = 0; i < 6; i++) {
          const [r, ms] = await timed(() => cli(["tab", "list"], { ...slow, allowFailure: true }));
          runs.push(`${ms}ms ${r.success ? "ok" : r.code}`);
          if (i === 0) {
            assert.ok(r.success || ["remote_timeout", "remote_connection_lost"].includes(r.code), JSON.stringify(r));
            assert.ok(ms < 30_000, `the call on a frozen connection returned (${ms}ms)`);
          } else {
            assert.equal(r.success, true, JSON.stringify(r));
            assert.ok(ms < (i === 1 ? 5000 : 1000), `call ${i + 1} after freezing took ${ms}ms: ${runs.join(", ")}`);
          }
        }
      } finally {
        try { process.kill(frozen, "SIGCONT"); } catch { /* already gone */ }
      }
      console.log(`  frozen connection, 6 calls in a row: ${runs.join(", ")}`);
      assert.ok(!mux().includes(frozen), "the frozen connection was removed");
      await sleep(1200); // the shim's last sleep

      const [dead] = masterPids();
      process.kill(dead, "SIGKILL");
      await sleep(200);
      const [rebuilt, msRebuilt] = await timed(() => cli(["tab", "list"]));
      assert.equal(rebuilt.success, true, "a killed connection is rebuilt on the next call");
      assert.ok(msRebuilt < 5000, `rebuilt in ${msRebuilt}ms`);
      assert.ok(masterPids().length === 1 && !masterPids().includes(dead), "one new connection");

      const stats = (xs) => { const s = [...xs].sort((a, b) => a - b); const q = (p) => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]; return { min: s[0], p50: q(0.5), p95: q(0.95), max: s.at(-1) }; };
      const cliMs = [];
      for (let i = 0; i < 100; i++) cliMs.push((await timed(() => cli(["tab", "list"])))[1]);
      const m = await mcp();
      const mcpMs = [];
      try {
        for (let i = 0; i < 100; i++) {
          const [r, ms] = await timed(() => m.call("browser_tab_list"));
          assert.equal(r.isError, false, r.text);
          mcpMs.push(ms);
        }
      } finally {
        await m.close();
      }
      const c = stats(cliMs), p = stats(mcpMs);
      console.log(`  100 CLI calls ms min/p50/p95/max ${c.min}/${c.p50}/${c.p95}/${c.max}; 100 MCP calls ${p.min}/${p.p50}/${p.p95}/${p.max}`);
      assert.ok(c.p95 < 1000 && p.p95 < 1000, "p95 under 1 s");
      assert.ok(c.max < 5000 && p.max < 5000, "no call hung");
    });

    await check("item 9: MCP reports a channel that broke after POST /command as outcome_unknown, with the host quoted (review R3h)", async () => {
      // A fake ssh: every call goes to the real one, except a forward that carries POST /command,
      // which it answers with a line that is not HTTP and then hangs up.
      const dir = join(client, "cut-ssh");
      mkdirSync(dir, { recursive: true });
      const realSsh = execFileSync("sh", ["-c", "command -v ssh"], { encoding: "utf8" }).trim();
      writeFileSync(join(dir, "cut.mjs"), `
import { spawn } from "node:child_process";
const args = process.argv.slice(2);
const run = () => { const c = spawn(${JSON.stringify(realSsh)}, args, { stdio: ["pipe", "inherit", "inherit"] }); c.on("exit", (code) => process.exit(code ?? 1)); return c; };
if (!args.includes("-W")) { const c = run(); process.stdin.pipe(c.stdin); }
else {
  let head = Buffer.alloc(0), child;
  process.stdin.on("data", (chunk) => {
    if (child) return child.stdin.write(chunk);
    head = Buffer.concat([head, chunk]);
    if (!head.includes("\\r\\n")) return;
    if (head.toString().startsWith("POST /command")) { process.stdout.write("garbage\\r\\n\\r\\n", () => process.exit(0)); return; }
    child = run();
    child.stdin.write(head);
  });
  process.stdin.on("end", () => child?.stdin.end());
}
`);
      writeFileSync(join(dir, "ssh"), `#!/bin/sh\nexec "${process.execPath}" "${join(dir, "cut.mjs")}" "$@"\n`);
      chmodSync(join(dir, "ssh"), 0o755);
      const c = new Client({ name: "e2e-remote-cut", version: "0" });
      await c.connect(new StdioClientTransport({
        command: process.execPath, args: [join(h.dist, "mcp.js"), "--remote", "box"],
        env: { ...process.env, ...env, PATH: `${dir}:${process.env.PATH}`, BB_SESSION_ID: "remote-e2e-cut", BB_SESSION_SCOPE: "" }, stderr: "ignore",
      }));
      try {
        const r = await c.callTool({ name: "browser_tab_list", arguments: {} });
        const text = r.content.map((x) => x.text ?? "").join("\n");
        outputs.push(text);
        assert.equal(!!r.isError, true, text);
        const info = JSON.parse(text);
        console.log(`  channel cut after POST /command: ${info.error}`);
        assert.equal(info.code, "outcome_unknown", text);
        assert.match(info.error, /the SSH channel to "127\.0\.0\.1" dropped/, `the host is quoted: ${info.error}`);
        assert.deepEqual(errorInfoProblems(info), [], text);
      } finally {
        await c.close();
      }
    });

    await check("item 9: a closed port on a live connection is reported as no daemon running", async () => {
      await cli(["tab", "list"]);
      assert.ok(masters(), "the shared connection is up");
      const down = await cli(["tab", "list"], { remote: "down", allowFailure: true });
      // OpenSSH on Linux reports "open failed"; Windows sshd accepts the channel and closes it (exit 0, no data).
      // Both map to the same code; the Windows path is covered against the real WIN host, not here.
      assert.equal(down.code, "remote_daemon_not_running", JSON.stringify(down));
      assert.doesNotMatch(down.error, /[一-鿿]/);
      assert.match(down.hint, /[一-鿿]/);
      assert.equal((await cli(["tab", "list"])).success, true, "the good remote still works afterwards");
    });

    await check("item 9: errors say what is wrong and never fall back to a local daemon", async () => {
      const missing = await cli(["tab", "list"], { remote: "nope", allowFailure: true });
      assert.equal(missing.code, "remote_not_configured", JSON.stringify(missing));
      assert.equal(missing.action, "ma-browser remote list", "the action is a command that runs as is");
      assert.match(missing.hint, /remote add/, "the hint says how to add one");
      assert.ok(!missing.hint.includes("nope"), `the hint does not repeat the name: ${missing.hint}`);
      assert.doesNotMatch(missing.error, /[\u4e00-\u9fff]/, "error is English only");
      const down = await cli(["tab", "list"], { remote: "down", allowFailure: true });
      assert.equal(down.success, false, `a remote with no daemon fails: ${JSON.stringify(down)}`);
      assert.match(down.error, /remote_daemon_not_running/, JSON.stringify(down));
      assert.doesNotMatch(down.error, /ECONNREFUSED/);
      assert.ok(!down.hint.includes("127.0.0.1"), `the hint does not repeat the host: ${down.hint}`);
      assert.match(down.error, /"127\.0\.0\.1"/, `the error quotes the host: ${down.error}`);
      // Every unusable --remote spelling fails; none reaches a local daemon.
      for (const argv of [["--remote=nope-not-set", "tab", "list"], ["--remote"], ["--remote-box", "tab", "list"], ["--remote", "--json"]]) {
        const r = await new Promise((resolve) => execFile(process.execPath, [join(h.dist, "cli.js"), ...argv, "--json"], { env: { ...process.env, ...env } }, (e, so) => resolve({ code: e?.code ?? 0, so })));
        assert.notEqual(r.code, 0, `${argv.join(" ")} exits non-zero`);
        assert.equal(JSON.parse(r.so).success, false, argv.join(" "));
      }
      assert.equal((await new Promise((resolve) => execFile(process.execPath, [join(h.dist, "cli.js"), "--remote=box", "tab", "list", "--json"], { env: { ...process.env, ...env } }, (_e, so) => resolve(JSON.parse(so))))).success, true, "--remote=box works");
      const stop = await cli(["daemon", "stop"], { allowFailure: true });
      assert.equal(stop.success, false, "the remote daemon cannot be stopped from here");
      const st = await h.status();
      assert.equal(st.running, true, `the remote daemon still runs: ${JSON.stringify(st).slice(0, 300)}`);
      chmodSync(tokenFile, 0o644);
      const loose = await cli(["tab", "list"], { allowFailure: true });
      assert.equal(loose.code, "remote_token_insecure", JSON.stringify(loose));
      chmodSync(tokenFile, 0o600);
      // No daemon.json on the remote: the daemon is not running, not "unreachable".
      writeFileSync(join(client, "remotes.json"), JSON.stringify({ remotes: { box: remoteEntry(), down: remoteEntry({ port: await freePort() }), nojson: remoteEntry({ remoteDaemonJson: join(h.home, "missing.json") }) } }));
      const nojson = await cli(["tab", "list"], { remote: "nojson", allowFailure: true });
      assert.equal(nojson.code, "remote_daemon_not_running", JSON.stringify(nojson));
      assert.match(nojson.error, /no daemon\.json at "127\.0\.0\.1:/, `the error quotes host and path: ${nojson.error}`);
      // Over the size limit: refused before the file is read.
      const big = join(client, "big.bin");
      writeFileSync(big, Buffer.alloc(6 * 1024 * 1024));
      const tooBig = await cli(["upload", "#f", big, "--tab", "0000"], { allowFailure: true });
      assert.equal(tooBig.code, "upload_too_large", JSON.stringify(tooBig));
      assert.ok(!existsSync(join(client, "daemon.json")), "no local daemon was started");
    });

    await check("item 9: the token never appears on a command line, in output or in logs", async () => {
      token();
      assert.ok(tokens.size >= 2, "covers the token from before and after the restart");
      const haystacks = {
        "command lines": commandLines.join("\n"),
        "CLI and MCP output": outputs.join("\n"),
        "sshd log": readFileSync(sshdLog, "utf8"),
        "daemon log": h.daemonLog(),
        "remotes.json": readFileSync(join(client, "remotes.json"), "utf8"),
      };
      assert.ok(commandLines.length >= 2, "command lines were sampled mid-run");
      for (const [name, text] of Object.entries(haystacks)) {
        for (const t of tokens) assert.ok(!text.includes(t), `token found in ${name}`);
      }
    });
  });
} finally {
  sshd.kill();
  pages.close();
}
