// A stand-in for `systemctl --user`, for scripts/e2e-b8-restart-behavior.mjs (Linux): the
// deploy and install scripts take it as MA_BROWSER_SYSTEMCTL="node scripts/lib/fake-systemctl.mjs".
// It runs the unit file install-linux.sh wrote ($XDG_CONFIG_HOME/systemd/user/<unit>.service):
// start runs ExecStart with the unit's Environment= lines (plus HOME, USER, LANG and TMPDIR, as a
// user manager gives) and, with Restart=on-failure, starts it again when it fails at once, logging
// each such failure to calls.log (a test fails on one); stop acts as the unit's KillMode says: process ends the main process
// only; control-group (the default) and mixed also end every other process of the unit, as a
// cgroup would: each process whose environment carries this unit's MA_FAKE_CGROUP, which its
// children inherit (a browser the daemon launched detached too).
// State and one line per call go to $FAKE_SYSTEMCTL_STATE (a directory).
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { alive, processesWith } from "./e2e-sessions-harness.mjs";

const state = process.env.FAKE_SYSTEMCTL_STATE;
if (!state) { console.error("fake-systemctl: FAKE_SYSTEMCTL_STATE is not set"); process.exit(1); }
mkdirSync(state, { recursive: true });
const args = process.argv.slice(2).filter((a) => a !== "--user");
appendFileSync(join(state, "calls.log"), JSON.stringify(args) + "\n");

const unitFile = (name) => join(process.env.XDG_CONFIG_HOME ?? join(process.env.HOME, ".config"), "systemd", "user", `${name.replace(/\.service$/, "")}.service`);
const pidFile = (name) => join(state, `${name}.pid`);
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const mainPid = (name) => (existsSync(pidFile(name)) ? Number(readFileSync(pidFile(name), "utf8")) : 0);

/** The unit's [Service] settings; ExecStart and Environment as install-linux.sh's sdq() quotes them. */
function parse(name) {
  const words = (line) => [...line.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)].map((m) => (m[1] ?? m[2]).replace(/\\(.)/g, "$1").replace(/\$\$/g, "$").replace(/%%/g, "%"));
  const unit = { env: {}, killMode: "control-group", timeout: 90, restart: "no", restartSec: 0.1 };
  for (const line of readFileSync(unitFile(name), "utf8").split("\n")) {
    const [key, ...rest] = line.split("=");
    const value = rest.join("=");
    if (key === "ExecStart") unit.exec = words(value);
    if (key === "Environment") for (const kv of words(value)) { const i = kv.indexOf("="); unit.env[kv.slice(0, i)] = kv.slice(i + 1); }
    if (key === "KillMode") unit.killMode = value.trim();
    if (key === "TimeoutStopSec") unit.timeout = Number(value);
    if (key === "Restart") unit.restart = value.trim();
    if (key === "RestartSec") unit.restartSec = Number(value);
  }
  return unit;
}

/** Processes of the unit's cgroup: their environment names it. */
const cgroup = (name) => processesWith([`MA_FAKE_CGROUP=${join(state, name)}`]);

function stop(name) {
  const { killMode, timeout } = parse(name);
  const main = mainPid(name);
  const others = killMode === "process" ? [] : cgroup(name).filter((p) => p !== main);
  if (main && alive(main)) process.kill(main, "SIGTERM");
  for (const pid of others) try { process.kill(pid, "SIGTERM"); } catch {}
  const deadline = Date.now() + timeout * 1000;
  while (Date.now() < deadline && [main, ...others].some((p) => p && alive(p))) sleep(50);
  for (const pid of [main, ...others]) if (pid && alive(pid)) try { process.kill(pid, "SIGKILL"); } catch {}
  rmSync(pidFile(name), { force: true });
}

/** Whether something listens on 127.0.0.1:`port`. */
const listening = (port) => new Promise((r) => {
  const s = connect({ host: "127.0.0.1", port }).once("connect", () => { s.destroy(); r(true); }).once("error", () => r(false));
});

/**
 * Starts ExecStart; with Restart=on-failure, a start that fails within 2 s is tried again after
 * RestartSec, up to 3 times. A port still taken when it starts (what fails the real unit with
 * EADDRINUSE, however fast the daemon binds) is logged as "(EADDRINUSE)".
 */
async function start(name) {
  if (mainPid(name) && alive(mainPid(name))) return;
  const { exec, env, restart, restartSec } = parse(name);
  const at = exec.indexOf("--port");
  const port = Number(at >= 0 ? exec[at + 1] : env.BB_DAEMON_PORT);
  if (port && (await listening(port))) appendFileSync(join(state, "calls.log"), JSON.stringify(["(EADDRINUSE)", name, port]) + "\n");
  const base = Object.fromEntries(["HOME", "USER", "LANG", "TMPDIR"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  for (let attempt = 1; ; attempt++) {
    const out = openSync(join(state, `${name}.log`), "a");
    const child = spawn(exec[0], exec.slice(1), { detached: true, stdio: ["ignore", out, out], env: { ...base, ...env, MA_FAKE_CGROUP: join(state, name) } });
    writeFileSync(pidFile(name), String(child.pid));
    const code = await Promise.race([new Promise((r) => child.once("exit", (c) => r(c ?? 1))), new Promise((r) => setTimeout(() => r(null), 2000))]);
    child.unref();
    if (code === null || code === 0 || restart !== "on-failure" || attempt === 3) return;
    appendFileSync(join(state, "calls.log"), JSON.stringify(["(Restart=on-failure)", name, `exit ${code}`]) + "\n");
    await new Promise((r) => setTimeout(r, restartSec * 1000));
  }
}

const [command, ...rest] = args;
const name = rest.filter((a) => !a.startsWith("-")).at(-1) ?? "";
switch (command) {
  case "show-environment": case "daemon-reload": case "reenable": case "enable":
    process.exit(0);
  case "show":
    // `show -p MainPID --value`: the unit's daemon (0 when none runs), as systemd; else Transient=no.
    console.log(rest.includes("MainPID") ? (mainPid(name) && alive(mainPid(name)) ? mainPid(name) : 0) : "no");
    process.exit(0);
  case "is-active":
    process.exit(name === "graphical-session.target" || (mainPid(name) && alive(mainPid(name))) ? 0 : 3);
  case "start": await start(name); process.exit(0);
  case "stop": stop(name); process.exit(0);
  case "restart": stop(name); await start(name); process.exit(0);
  default:
    console.error(`fake-systemctl: ${command} is not supported`);
    process.exit(1);
}
