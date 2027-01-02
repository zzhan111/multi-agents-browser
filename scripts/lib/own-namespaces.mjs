// Linux test entry points (unit-test.mjs, e2e.mjs, e2e-batch3-tiers.mjs, e2e-b8-restore.mjs,
// e2e-b8-restart-behavior.mjs) run in their own user, network and PID namespaces: only loopback,
// no port of the host (the user's browsers on 19825 and 19901, the daemon on 19824), and `kill`
// or /proc reach only the test's own processes. They refuse to run when the namespaces cannot be
// made. Inside, the test runs as the user's own uid (a nested user namespace: Chromium refuses to
// run as root) under bash as the namespace's first process, which reaps orphaned daemons.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";

const NS = ["--user", "--map-root-user", "--net", "--pid", "--fork", "--mount-proc", "--kill-child"];

/**
 * Call first, with top-level await: on Linux outside the namespaces this runs the same script again
 * inside them and exits with its code; inside (and on other platforms) it returns.
 */
export async function useOwnNamespaces() {
  if (process.platform !== "linux") return;
  const host = process.env.MA_TEST_HOST_NS;
  if (host) {
    const [net, pid] = host.split("|");
    assert.notEqual(readlinkSync("/proc/self/ns/net"), net, "the test runs in its own network namespace");
    assert.notEqual(readlinkSync("/proc/self/ns/pid"), pid, "the test runs in its own PID namespace");
    // A hand-set MA_TEST_HOST_NS does not pass: the namespace's first process is the init below.
    assert.match(readFileSync("/proc/1/cmdline", "utf8"), /ip link set lo up/, "the test runs under this file's namespace init");
    return;
  }
  const uid = process.getuid();
  const gid = process.getgid();
  const drop = `unshare --user --map-user=${uid} --map-group=${gid}`;
  const probe = spawnSync("unshare", [...NS, "bash", "-c", `ip link set lo up && ${drop} true`], { encoding: "utf8" });
  if (probe.status !== 0) {
    console.log(`FAIL this test runs only in its own user, network and PID namespaces, which could not be made (unshare ${NS.join(" ")}, then ${drop}: ${(probe.stderr || probe.error?.message || "").trim()}); it did not run on the host's`);
    process.exit(1);
  }
  const init = `ip link set lo up || exit 1; ${drop} "$@" & c=$!; for s in INT TERM HUP; do trap "kill -$s $c 2>/dev/null" $s; done; while :; do wait $c; s=$?; kill -0 $c 2>/dev/null || exit $s; done`;
  const child = spawn("unshare", [...NS, "bash", "-c", init, "bash", process.execPath, ...process.execArgv, ...process.argv.slice(1)], {
    stdio: "inherit",
    env: { ...process.env, MA_TEST_HOST_NS: `${readlinkSync("/proc/self/ns/net")}|${readlinkSync("/proc/self/ns/pid")}` },
  });
  // The test inside gets the same signals (same process group), ends its processes and exits; this one waits for it.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => {});
  process.exit(await new Promise((r) => child.on("exit", (code, signal) => r(code ?? (signal ? 128 : 1)))));
}
