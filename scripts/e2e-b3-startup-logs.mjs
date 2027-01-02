#!/usr/bin/env node
// Batch 3 items 1, 2, 3 and 8 (startup and logs):
//   1  scripts/install-linux.sh gives ma-browser its own node and wrappers that work
//      without mise or any node on PATH; old mise npm links go, the MCP path stays
//   2  it writes and enables the systemd user unit (contents checked; systemctl faked)
//   3  `status` reports the running commit and how far it is behind origin/main
//   8  daemon.log gets crash stacks (error), raw stderr, and classified timeouts (warn),
//      and never the token
// Usage: CHROMIUM=<chrome> node scripts/e2e-b3-startup-logs.mjs [dist]
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { freePort, sleep, startHarness } from "./lib/e2e-sessions-harness.mjs";
import { useOwnNamespaces } from "./lib/own-namespaces.mjs";

await useOwnNamespaces();

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const h = await startHarness();
const { check } = h;
const scratch = mkdtempSync(join(tmpdir(), "ma-e2e-b3-"));
const run = (cmd, args, opts = {}) => new Promise((res) => {
  execFile(cmd, args, { timeout: 60000, ...opts }, (error, stdout, stderr) => res({ code: error ? (error.code ?? 1) : 0, stdout, stderr }));
});
const commitOf = (dist) => /\(commit ([0-9a-f]{40}|unknown)\)/.exec(execFileSync(process.execPath, [join(dist, "cli.js"), "--version"], { encoding: "utf8" }))?.[1];

/** Spawn an isolated daemon (strict CDP, so it never scans for real browsers). */
async function spawnDaemon(dist, home, { nodeArgs = [], cdpPort = h.cdpPort } = {}) {
  const port = await freePort();
  const proc = spawn(process.execPath, [...nodeArgs, join(dist, "daemon.js"), "--port", String(port), "--cdp-port", String(cdpPort), "--strict-cdp"], {
    env: { ...process.env, BB_BROWSER_HOME: home },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  proc.stderr.on("data", (d) => { stderr += d; });
  const exited = new Promise((r) => proc.once("exit", (code) => r(code)));
  for (let i = 0; i < 100 && !existsSync(join(home, "daemon.json")); i++) await sleep(100);
  return { proc, port, exited, stderr: () => stderr };
}

await h.run(async () => {
  try {
    await check("item 1+2: install-linux.sh pins node, writes wrappers and the systemd unit, retires mise npm links", async () => {
      const home = join(scratch, "home");
      const ver = join(home, ".local/share/mise/installs/node/26.7.0");
      mkdirSync(join(ver, "bin"), { recursive: true });
      mkdirSync(join(ver, "lib/node_modules"), { recursive: true });
      // What `npm link` left on omega under node 26.7.0.
      symlinkSync(repo, join(ver, "lib/node_modules/ma-browser"));
      symlinkSync("../lib/node_modules/ma-browser/dist/cli.js", join(ver, "bin/ma-browser"));
      symlinkSync("../lib/node_modules/ma-browser/dist/mcp.js", join(ver, "bin/ma-browser-mcp"));
      // Fake mise and systemctl that record their calls.
      const fakebin = join(scratch, "fakebin");
      const calls = join(scratch, "calls.txt");
      mkdirSync(fakebin);
      writeFileSync(join(fakebin, "mise"), `#!/bin/sh\necho "mise $*" >> ${calls}\n`);
      writeFileSync(join(fakebin, "systemctl"), `#!/bin/sh\necho "systemctl $*" >> ${calls}\ncase "$*" in *"-p Transient"*) echo yes;; *is-active*) exit 0;; esac\n`);
      for (const f of ["mise", "systemctl"]) chmodSync(join(fakebin, f), 0o755);

      const install = (extra = []) => run("bash", [join(repo, "scripts/install-linux.sh"), "--node", process.execPath,
        "--env", "WAYLAND_DISPLAY=wayland-1", "--env", "DISPLAY=:0", ...extra], {
        env: { HOME: home, PATH: `${fakebin}:/usr/bin:/bin`, MA_BROWSER_SYSTEMCTL: join(fakebin, "systemctl") },
        timeout: 120000,
      });
      // The fake systemctl starts no daemon, so the install waits 30 s for one, says so and exits 1
      // (B8r6 item 5) after doing everything else; what it did is checked below.
      const first = await install();
      assert.equal(first.code, 1, first.stdout + first.stderr);
      assert.match(first.stderr, /ma-browser-daemon was restarted but its own daemon \(MainPID none\) did not answer within 30 s\. Already done: /, first.stderr);
      assert.doesNotMatch(first.stdout, /^restarted: /m);

      // The commands run with no node on PATH at all, and report the build's commit.
      const bin = join(home, ".local/bin");
      for (const path of [`/nonexistent:${bin}`, `${join(ver, "bin")}:${bin}`]) {
        const v = await run("/bin/sh", ["-c", "command -v ma-browser; ma-browser --version"], { env: { HOME: home, PATH: path } });
        assert.equal(v.code, 0, v.stderr);
        assert.equal(v.stdout.split("\n")[0], join(bin, "ma-browser"), "resolves to the wrapper, not a node-version shim");
        assert.ok(v.stdout.includes(`(commit ${commitOf(join(repo, "dist"))})`), v.stdout);
      }
      const wrapper = readFileSync(join(bin, "ma-browser"), "utf8");
      assert.ok(wrapper.includes(`'${join(home, ".local/lib/ma-browser/node")}' '${join(repo, "dist/cli.js")}'`), wrapper);
      assert.ok(!/mise/.test(wrapper), "the wrapper does not go through mise");

      // The npm link is gone; the absolute MCP path stays valid; mise drops the shim.
      assert.equal(existsSync(join(ver, "lib/node_modules/ma-browser")), false);
      assert.equal(existsSync(join(ver, "bin/ma-browser")), false);
      assert.equal(readlinkSync(join(ver, "bin/ma-browser-mcp")), join(bin, "ma-browser-mcp"));
      const log = readFileSync(calls, "utf8");
      assert.match(log, /^mise reshim$/m);

      // The unit: generated here, no hard-coded MA_BROWSER_NO_LAUNCH, enabled for the session.
      const unit = readFileSync(join(home, ".config/systemd/user/ma-browser-daemon.service"), "utf8");
      console.log(unit.split("\n").map((l) => `  | ${l}`).join("\n"));
      assert.match(unit, /^# Generated by .*scripts\/install-linux\.sh/m);
      assert.ok(unit.includes(`ExecStart="${join(home, ".local/lib/ma-browser/node")}" "${join(repo, "dist/daemon.js")}"`), "absolute node, no PATH lookup");
      for (const line of ['Environment="WAYLAND_DISPLAY=wayland-1"', 'Environment="DISPLAY=:0"', "Restart=on-failure", "KillMode=process", "After=graphical-session.target", "PartOf=graphical-session.target", "WantedBy=graphical-session.target", "StartLimitBurst=6"]) {
        assert.ok(unit.split("\n").includes(line), line);
      }
      assert.doesNotMatch(unit, /MA_BROWSER_NO_LAUNCH/, "launch policy comes from --env only");
      // After the restart it asks for the unit's MainPID until that daemon answers (here: never).
      assert.ok(log.includes("systemctl --user show -p MainPID --value ma-browser-daemon\n"), "it waits for the unit's own daemon");
      assert.deepEqual(log.split("\n").filter((l) => l.startsWith("systemctl") && !l.includes("show-environment") && !l.includes("-p MainPID")), [
        "systemctl --user show -p Transient --value ma-browser-daemon",
        "systemctl --user stop ma-browser-daemon",
        "systemctl --user daemon-reload",
        "systemctl --user reenable ma-browser-daemon",
        "systemctl --user is-active --quiet graphical-session.target",
        "systemctl --user is-active --quiet ma-browser-daemon",
        "systemctl --user restart ma-browser-daemon",
      ]);
      const verify = await run("systemd-analyze", ["verify", join(home, ".config/systemd/user/ma-browser-daemon.service")]);
      if (verify.code === "ENOENT") console.log("  (systemd-analyze not installed; unit syntax not verified)");
      else {
        // The host's own units may draw warnings (GitHub runners do); only ours must be clean.
        const ours = `${verify.stdout}${verify.stderr}`.split("\n").filter((l) => l.includes("ma-browser-daemon"));
        assert.deepEqual(ours, [], "systemd-analyze verify reports nothing about our unit");
      }

      // Under umask 0000, in a fresh home: the unit is 644 and every directory the script makes is 755
      // (systemd rejects a world-writable unit, and units in a world-writable directory).
      const looseHome = join(scratch, "loose-home");
      mkdirSync(looseHome);
      const loose = await run("bash", ["-c", 'umask 0000; exec bash "$@"', "install", join(repo, "scripts/install-linux.sh"), "--node", process.execPath, "--no-start"], {
        env: { HOME: looseHome, PATH: `${fakebin}:/usr/bin:/bin`, MA_BROWSER_SYSTEMCTL: join(fakebin, "systemctl") },
      });
      assert.equal(loose.code, 0, loose.stdout + loose.stderr);
      const unitPath = join(looseHome, ".config/systemd/user/ma-browser-daemon.service");
      assert.equal(statSync(unitPath).mode & 0o777, 0o644, "unit mode under umask 0000");
      for (const d of [".config", ".config/systemd", ".config/systemd/user", ".local", ".local/bin", ".local/lib", ".local/lib/ma-browser"]) {
        assert.equal(statSync(join(looseHome, d)).mode & 0o777, 0o755, `${d} under umask 0000`);
      }
      for (const f of ["ma-browser", "ma-browser-mcp"]) assert.equal(statSync(join(looseHome, ".local/bin", f)).mode & 0o777, 0o755, f);
      const looseVerify = await run("systemd-analyze", ["verify", unitPath]);
      if (looseVerify.code !== "ENOENT") {
        assert.deepEqual(`${looseVerify.stdout}${looseVerify.stderr}`.split("\n").filter((l) => l.includes("ma-browser-daemon")), [], "verify is clean under umask 0000");
      }

      // mise's shims before ~/.local/bin: the kept MCP link gives mise a ma-browser-mcp shim that only
      // works under node 26.7.0, so the script names the problem and the fix. In the right order it is quiet.
      const shims = join(home, ".local/share/mise/shims");
      mkdirSync(shims, { recursive: true });
      writeFileSync(join(shims, "ma-browser-mcp"), "#!/bin/sh\necho 'mise ERROR ma-browser-mcp is not provided by the active node@26.13.0' >&2; exit 1\n");
      chmodSync(join(shims, "ma-browser-mcp"), 0o755);
      const order = (path) => run("bash", [join(repo, "scripts/install-linux.sh"), "--node", process.execPath, "--no-systemd"], { env: { HOME: home, PATH: path } });
      const wrong = await order(`${shims}:${bin}:${fakebin}:/usr/bin:/bin`);
      assert.equal(wrong.code, 0, wrong.stderr);
      assert.match(wrong.stderr, new RegExp(`ma-browser-mcp resolves to ${shims}/ma-browser-mcp, which comes before ${bin}`), wrong.stderr);
      assert.ok(wrong.stderr.includes(`export PATH="${bin}:$PATH"`), wrong.stderr);
      const right = await order(`${bin}:${shims}:${fakebin}:/usr/bin:/bin`);
      assert.equal(right.code, 0, right.stderr);
      assert.doesNotMatch(right.stderr, /warning/, right.stderr);
      // The absolute path magpie names works with mise's shims first and with no node on PATH.
      const magpie = new Client({ name: "e2e", version: "0" });
      await magpie.connect(new StdioClientTransport({
        command: join(ver, "bin/ma-browser-mcp"),
        env: { HOME: home, PATH: `${shims}:/nonexistent`, BB_BROWSER_HOME: join(scratch, "magpie-home"), MA_BROWSER_CONNECT_ONLY: "1" },
        stderr: "ignore",
      }));
      try {
        assert.ok((await magpie.listTools()).tools.some((t) => t.name === "browser_tab_list"), "the MCP answers through the absolute path");
      } finally {
        await magpie.close();
      }

      // Rerunning with another option set rewrites the unit; NO_LAUNCH appears only when asked for.
      const second = await install(["--env", "MA_BROWSER_NO_LAUNCH=1", "--no-start"]);
      assert.equal(second.code, 0, second.stderr);
      assert.ok(readFileSync(join(home, ".config/systemd/user/ma-browser-daemon.service"), "utf8").includes('Environment="MA_BROWSER_NO_LAUNCH=1"'));
    });

    await check("batch 6 items 6+7: magpie entries run the wrapper, the skill is a read-only copy, skill-links only checks, deploy refuses local changes", async () => {
      const home = join(scratch, "magpie-home6");
      const bin = join(home, ".local/bin");
      const wrapper = join(bin, "ma-browser-mcp");
      const copy = join(home, ".local/share/ma-browser/skills/ma-browser");
      const cfg = join(home, ".config/magpie");
      const libFile = join(cfg, "library.json");
      const libSkill = join(cfg, "library/skills/ma-browser");
      mkdirSync(dirname(libSkill), { recursive: true });
      // What omega's library looked like after the batch 3 deploy: `node <npm-link path>` entries
      // (SyntaxError once the path is a shell wrapper) and a skill linked to the checkout.
      const oldMcp = join(home, ".local/share/mise/installs/node/26.7.0/bin/ma-browser-mcp");
      writeFileSync(libFile, JSON.stringify({
        mcp: [
          { name: "ma-browser", transport: "stdio", command: "/usr/bin/node", args: [oldMcp], env: { MA_BROWSER_NO_LAUNCH: "1" }, agents: ["claude", "pi"] },
          { name: "ma-browser-win", transport: "stdio", command: "node", args: [oldMcp, "--remote", "win"], agents: ["claude"] },
          { name: "other", transport: "stdio", command: "node", args: ["/srv/other/index.js"], agents: ["claude"] },
        ],
        skills: [{ name: "ma-browser", source: { kind: "folder", dir: join(repo, "skills/ma-browser") }, agents: ["claude", "pi"],
          home: { entries: [{ agent: "claude", path: join(home, ".claude/skills/ma-browser"), link: join(repo, "skills/ma-browser") }] } }],
      }, null, 2));
      symlinkSync(join(repo, "skills/ma-browser"), libSkill);
      // A fake magpie: the `library mcp` and `library sync` calls the scripts make, on that file.
      const fakebin = join(scratch, "fakebin6");
      const calls = join(scratch, "calls6.txt");
      mkdirSync(fakebin);
      writeFileSync(join(fakebin, "magpie"), `#!/usr/bin/env python3
import json, sys
open(${JSON.stringify(calls)}, "a").write("magpie " + " ".join(sys.argv[1:]) + "\\n")
path = ${JSON.stringify(libFile)}
lib = json.load(open(path))
a = sys.argv[1:]
find = lambda n: next((e for e in lib["mcp"] if e["name"] == n), None)
if a[:3] == ["library", "mcp", "show"]:
    e = find(a[3])
    if not e: sys.exit(1)
    print(json.dumps(e)); sys.exit(0)
if a[:3] == ["library", "mcp", "set"]:
    e = find(a[3])
    for kv in a[4:]:
        if kv.startswith("env-="): (e.get("env") or {}).pop(kv[5:], None)
elif a[:3] == ["library", "mcp", "rm"]:
    lib["mcp"] = [e for e in lib["mcp"] if e["name"] != a[3]]
elif a[:3] == ["library", "mcp", "add"]:
    rest = a[4:]; tail = rest[rest.index("--") + 1:] if "--" in rest else []
    rest = rest[:rest.index("--")] if "--" in rest else rest
    agents = [x[7:].split(",") for x in rest if x.startswith("agents=")][0]
    lib["mcp"].append({"name": a[3], "transport": "stdio", "command": rest[0], "args": tail, "agents": agents, "local": "--local" in rest})
elif a[:2] != ["library", "sync"]:
    sys.exit("fake magpie: unexpected " + " ".join(a))
json.dump(lib, open(path, "w"), indent=2)
`);
      writeFileSync(join(fakebin, "systemctl"), `#!/bin/sh\necho "systemctl $*" >> '${calls}'\n`);
      for (const f of ["magpie", "systemctl"]) chmodSync(join(fakebin, f), 0o755);
      const env = { HOME: home, PATH: `${fakebin}:/usr/bin:/bin`, MA_BROWSER_SYSTEMCTL: join(fakebin, "systemctl"), MA_BROWSER_MAGPIE: join(fakebin, "magpie") };
      const lib = () => JSON.parse(readFileSync(libFile, "utf8"));
      const entry = (name) => lib().mcp.find((e) => e.name === name);

      // Before the first install there is no copy yet: the check still lists what is wrong.
      const early = await run("bash", [join(repo, "scripts/install/skill-links.sh")], { env });
      assert.equal(early.code, 1, early.stdout + early.stderr);
      assert.match(early.stdout, new RegExp(`WRONG: ${libSkill} -> ${repo}/skills/ma-browser`));

      const install = await run("bash", [join(repo, "scripts/install-linux.sh"), "--node", process.execPath, "--no-systemd"], { env });
      assert.equal(install.code, 0, install.stdout + install.stderr);
      console.log(install.stdout.split("\n").filter((l) => /^(skill|magpie)/.test(l)).map((l) => `  ${l}`).join("\n"));
      assert.deepEqual([entry("ma-browser").command, entry("ma-browser").args], [wrapper, undefined], "node <path> becomes the wrapper");
      assert.deepEqual([entry("ma-browser-win").command, entry("ma-browser-win").args], [wrapper, ["--remote", "win"]], "the arguments after the script stay");
      assert.deepEqual(entry("other").args, ["/srv/other/index.js"], "other servers are left alone");
      assert.equal(lib().skills[0].source.dir, copy);
      assert.equal(lib().skills[0].home.entries[0].link, copy);
      assert.equal(readlinkSync(libSkill), copy, "magpie's library links the read-only copy");
      assert.ok(readFileSync(calls, "utf8").includes("magpie library sync\n"), "the agents get the new entries");
      assert.equal(readFileSync(join(copy, "SKILL.md"), "utf8"), readFileSync(join(repo, "skills/ma-browser/SKILL.md"), "utf8"));
      // An agent editing its skill through the links is refused, and cannot reach the checkout.
      symlinkSync(libSkill, join(home, ".claude-skill"));
      assert.throws(() => writeFileSync(join(home, ".claude-skill/SKILL.md"), "edited"), /EACCES/);
      assert.throws(() => writeFileSync(join(home, ".claude-skill/new.md"), "x"), /EACCES/);
      // A rerun replaces the read-only copy and finds the library up to date.
      const again = await run("bash", [join(repo, "scripts/install-linux.sh"), "--node", process.execPath, "--no-systemd"], { env });
      assert.equal(again.code, 0, again.stderr);
      assert.match(again.stdout, /^magpie: up to date$/m);

      // skill-links.sh only reports: one agent still links the checkout, nothing is relinked.
      mkdirSync(join(home, ".claude/skills"), { recursive: true });
      mkdirSync(join(home, ".pi/agent/skills"), { recursive: true });
      symlinkSync(libSkill, join(home, ".claude/skills/ma-browser"));
      symlinkSync(join(repo, "skills/ma-browser"), join(home, ".pi/agent/skills/ma-browser"));
      const check1 = await run("bash", [join(repo, "scripts/install/skill-links.sh")], { env });
      assert.equal(check1.code, 1, check1.stdout + check1.stderr);
      assert.match(check1.stdout, new RegExp(`ok: ${home}/\\.claude/skills/ma-browser -> ${copy}`));
      assert.match(check1.stdout, new RegExp(`WRONG: ${home}/\\.pi/agent/skills/ma-browser -> ${repo}/skills/ma-browser`));
      assert.equal(readlinkSync(join(home, ".pi/agent/skills/ma-browser")), join(repo, "skills/ma-browser"), "not relinked");
      rmSync(join(home, ".pi/agent/skills/ma-browser"));
      symlinkSync(libSkill, join(home, ".pi/agent/skills/ma-browser"));
      const check2 = await run("bash", [join(repo, "scripts/install/skill-links.sh")], { env });
      assert.equal(check2.code, 0, check2.stdout + check2.stderr);
      assert.match(check2.stdout, /3 skills lead to/);

      // omega-tiers.sh: environment.d loses MA_BROWSER_NO_LAUNCH and the user manager reloads it;
      // a ma-browser-win entry with another command is replaced by the wrapper with --remote win.
      const envd = join(home, ".config/environment.d/ma-browser.conf");
      mkdirSync(dirname(envd), { recursive: true });
      writeFileSync(envd, "MA_BROWSER_NO_LAUNCH=1\n");
      const libNow = lib();
      Object.assign(libNow.mcp.find((e) => e.name === "ma-browser-win"), { command: "/opt/old/ma-browser-mcp" });
      writeFileSync(libFile, JSON.stringify(libNow));
      writeFileSync(calls, "");
      const tiers = await run("bash", [join(repo, "scripts/install/omega-tiers.sh")], { env: { ...env, BB_BROWSER_HOME: join(home, ".bb-browser") } });
      assert.equal(tiers.code, 0, tiers.stdout + tiers.stderr);
      assert.ok(!existsSync(envd), "the emptied environment.d file is removed");
      assert.ok(readFileSync(calls, "utf8").includes("systemctl --user daemon-reload\n"), readFileSync(calls, "utf8"));
      assert.equal(entry("ma-browser").env?.MA_BROWSER_NO_LAUNCH, undefined);
      assert.deepEqual([entry("ma-browser-win").command, entry("ma-browser-win").args, entry("ma-browser-win").agents], [wrapper, ["--remote", "win"], ["claude", "pi"]]);
      assert.doesNotMatch(readFileSync(join(home, ".config/hypr/browser_tiers.lua"), "utf8") + readFileSync(join(bin, "chromium-ma"), "utf8"), /钉钉文档.*橙|Slack.*橙/);

      // deploy-linux.sh stops on local changes and names them, before it pulls anything.
      const deployRepo = join(scratch, "deploy repo");
      mkdirSync(join(deployRepo, "scripts"), { recursive: true });
      cpSync(join(repo, "scripts/deploy-linux.sh"), join(deployRepo, "scripts/deploy-linux.sh"));
      cpSync(join(repo, "skills/ma-browser/SKILL.md"), join(deployRepo, "SKILL.md"));
      const g = (...args) => execFileSync("git", ["-C", deployRepo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
      g("init", "-q"); g("add", "."); g("commit", "-qm", "base");
      writeFileSync(join(deployRepo, "SKILL.md"), "edited in place\n");
      writeFileSync(join(deployRepo, "notes.txt"), "new\n");
      const dirty = await run("bash", [join(deployRepo, "scripts/deploy-linux.sh")], { env });
      assert.equal(dirty.code, 1, dirty.stdout + dirty.stderr);
      assert.match(dirty.stderr, /has local changes; nothing was deployed/);
      assert.match(dirty.stderr, /^ {2} M SKILL\.md$/m);
      assert.match(dirty.stderr, /^ {2}\?\? notes\.txt$/m);
      g("checkout", "-q", "--", "SKILL.md"); rmSync(join(deployRepo, "notes.txt"));
      const clean = await run("bash", [join(deployRepo, "scripts/deploy-linux.sh")], { env });
      assert.notEqual(clean.code, 0, "no upstream to pull from here");
      assert.doesNotMatch(clean.stderr, /local changes/, "a clean checkout goes on to git pull");
      assert.match(clean.stderr, /no tracking information|There is no tracking/);
    });

    await check("item 3: status shows the running commit, and '落后 3 个提交' with the update command when origin/main is ahead", async () => {
      const dist = resolve(process.argv[2] ?? "dist");
      const built = commitOf(dist);
      assert.match(built, /^[0-9a-f]{40}$/, "the release build records its commit");
      // A test copy: this build's commit, plus origin/main 3 commits ahead of it.
      // A space in the path: the update command must quote it.
      const copy = join(scratch, "test copy");
      const git = (...args) => execFileSync("git", ["-C", copy, "-c", "user.name=e2e", "-c", "user.email=e2e@test", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
      mkdirSync(copy);
      git("init", "-q");
      git("fetch", "-q", "--depth", "1", `file://${repo}`, built);
      git("checkout", "-q", "--detach", built);
      for (let i = 1; i <= 3; i++) git("commit", "-q", "--allow-empty", "-m", `ahead ${i}`);
      const ahead = git("rev-parse", "HEAD");
      git("update-ref", "refs/remotes/origin/main", ahead);
      git("checkout", "-q", "--detach", built);
      cpSync(dist, join(copy, "dist"), { recursive: true });
      symlinkSync(join(repo, "node_modules"), join(copy, "node_modules"));

      const home = join(scratch, "deploy-home");
      const daemon = await spawnDaemon(join(copy, "dist"), home);
      try {
        const env = { ...process.env, BB_BROWSER_HOME: home, XDG_CONFIG_HOME: join(scratch, "no-config") };
        const status = async () => {
          const text = await run(process.execPath, [join(copy, "dist/cli.js"), "status"], { env });
          const json = JSON.parse((await run(process.execPath, [join(copy, "dist/cli.js"), "status", "--json"], { env })).stdout);
          return { text: text.stdout, json };
        };
        const behind = await status();
        console.log(behind.text.split("\n").filter((l) => /Commit|落后|更新/.test(l)).map((l) => `  ${l}`).join("\n"));
        assert.equal(behind.json.commit, built, "/status reports the daemon's commit");
        assert.equal(behind.json.deploy.behind, 3);
        assert.match(behind.text, new RegExp(`Commit: +${built}`));
        assert.match(behind.text, /部署落后 3 个提交/);
        const q = `'${copy}'`;
        assert.ok(behind.text.includes(`更新：git -C ${q} pull --ff-only && pnpm -C ${q} install --frozen-lockfile && pnpm -C ${q} build && ma-browser daemon shutdown`), behind.text);
        // With no git on PATH, status says git is missing, not that this is no git checkout.
        const noGit = JSON.parse((await run(process.execPath, [join(copy, "dist/cli.js"), "status", "--json"], { env: { ...env, PATH: "/nonexistent" } })).stdout);
        assert.match(noGit.deploy.unknown, /找不到 git 命令/, JSON.stringify(noGit.deploy));

        git("update-ref", "refs/remotes/origin/main", built);
        const current = await status();
        assert.equal(current.json.deploy.behind, 0);
        assert.equal(current.json.deploy.warning, undefined);
        assert.match(current.text, /与 origin\/main 一致/);
        assert.doesNotMatch(current.text, /落后|⚠️ 部署/);

        // With the systemd unit installed, the update is the deploy script (it restarts the unit).
        mkdirSync(join(scratch, "cfg/systemd/user"), { recursive: true });
        writeFileSync(join(scratch, "cfg/systemd/user/ma-browser-daemon.service"), "");
        git("update-ref", "refs/remotes/origin/main", ahead);
        const withUnit = (await run(process.execPath, [join(copy, "dist/cli.js"), "status", "--json"], { env: { ...env, XDG_CONFIG_HOME: join(scratch, "cfg") } })).stdout;
        assert.equal(JSON.parse(withUnit).deploy.action, `'${join(copy, "scripts/deploy-linux.sh")}'`);
      } finally {
        daemon.proc.kill();
        await daemon.exited;
      }
    });

    await check("item 8: an uncaught exception and an unhandled rejection leave an error-level stack in daemon.log; raw stderr is kept", async () => {
      const dist = resolve(process.argv[2] ?? "dist");
      for (const [kind, code] of [
        ["uncaught exception", "setTimeout(() => { throw new Error('e2e injected crash'); }, 1500);"],
        ["unhandled rejection", "setTimeout(() => { Promise.reject(new Error('e2e injected crash')); }, 1500);"],
      ]) {
        const home = join(scratch, `crash-${kind.split(" ")[0]}`);
        const preload = join(scratch, `crash-${kind.split(" ")[0]}.mjs`);
        writeFileSync(preload, `setTimeout(() => { process.stderr.write("e2e raw stderr line\\n"); process.emitWarning("e2e node warning"); }, 800);\n${code}\n`);
        // No browser on this port: the daemon stays up retrying CDP until the injected crash.
        const daemon = await spawnDaemon(dist, home, { nodeArgs: ["--import", preload], cdpPort: await freePort() });
        const exitCode = await Promise.race([daemon.exited, sleep(15000).then(() => "still running")]);
        assert.equal(exitCode, 1, `${kind}: daemon exits 1 (${daemon.stderr().slice(-300)})`);
        const log = readFileSync(join(home, "logs/daemon.log"), "utf8");
        const fatal = log.split("\n").findIndex((l) => l.includes(`[error] [Daemon] Fatal ${kind}: Error: e2e injected crash`));
        assert.ok(fatal >= 0, `${kind}: error-level line in daemon.log:\n${log.slice(-800)}`);
        assert.match(log.split("\n")[fatal + 1], /^\s+at /, "with its stack");
        assert.match(log, /\[warn\] e2e raw stderr line/, "a raw stderr write is kept");
        assert.match(log, /\[warn\] .*e2e node warning/, "a Node warning is kept");
        const token = readFileSync(join(home, "token"), "utf8").trim();
        assert.ok(token.length >= 16 && !log.includes(token) && !log.includes(token.slice(0, 8)), "no token in daemon.log");
        console.log(`  ${kind}: ${log.split("\n")[fatal].slice(0, 110)}…`);
      }
    });

    await check("item 8: a command timeout is logged at warn level with its classification, without the token", async () => {
      const owner = { BB_SESSION_ID: "b3-owner" };
      const tab = (await h.cli({ BB_SESSION_ID: "b3-other" }, ["tab", "new", `${h.origin}/hang`])).data.tab;
      await sleep(1500);
      const r = await h.cli({ ...owner, BB_COMMAND_TIMEOUT_GET_MS: "3000" }, ["get", "title", "--tab", tab], { allowFailure: true });
      assert.equal(r.code, "timeout", JSON.stringify(r));
      const line = h.daemonLog().split("\n").find((l) => l.includes("[warn] [Daemon] Command timeout"));
      assert.ok(line, h.daemonLog().slice(-1000));
      console.log(`  ${line.slice(0, 200)}`);
      assert.match(line, new RegExp(`Command timeout \\[(cdp|dispatch)\\] get after \\d+ms \\(budget 3000ms\\) session=b3-owner tab=${tab} \\(not opened by this session\\)`));
      const token = readFileSync(join(h.home, "token"), "utf8").trim();
      assert.ok(!h.daemonLog().includes(token), "no token in daemon.log");
      await h.cli({ BB_SESSION_ID: "b3-other" }, ["tab", "close", "--id", tab]);
    });
  } finally {
    execFileSync("chmod", ["-R", "u+w", scratch]); // install-linux.sh leaves read-only skill copies
    rmSync(scratch, { recursive: true, force: true });
  }
});
