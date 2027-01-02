// Every Linux test entry point (unit-test.mjs, every scripts/e2e-*.mjs, e2e-all.mjs and
// driveby-check.mjs; scripts/check-repo.sh checks each calls it first) runs in its own user,
// network, PID and mount namespaces: only loopback, no port of the host (the user's browsers on
// 19825 and 19901, the daemon on 19824); `kill` or /proc reach only the test's own processes; /tmp
// is a tmpfs of its own, holding of the host's files only the socket of a private X display
// (:100 to :999, with-xvfb.sh), never the desktop's; and no XDG_RUNTIME_DIR or
// DBUS_SESSION_BUS_ADDRESS leads to the user's session bus. They refuse to run when the
// namespaces cannot be made. Inside, the test runs as the user's own uid (a nested user namespace:
// Chromium refuses to run as root) under bash as the namespace's first process, which reaps
// orphaned daemons. A suite run by e2e-all.mjs finds itself inside already and goes on.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, readlinkSync, statSync } from "node:fs";

const NS = ["--user", "--map-root-user", "--net", "--pid", "--mount", "--fork", "--mount-proc", "--kill-child"];
// What leads a process to the user's session bus and systemd user manager.
const SESSION_VARS = ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"];
// A tmpfs on /tmp; a private display's socket (only :100 to :999) is bound back in through a
// descriptor of the host's /tmp/.X11-unix opened before the mount hides it (--no-canonicalize: mount
// would resolve that path again, in the new /tmp).
const PRIVATE_TMP = `if [ -d /tmp/.X11-unix ]; then exec 3</tmp/.X11-unix; fi; mount -t tmpfs -o mode=1777 tmpfs /tmp || exit 1; `
  + `case "$DISPLAY" in :[1-9][0-9][0-9]|:[1-9][0-9][0-9].*) d="\${DISPLAY#:}"; d="\${d%%.*}"; `
  + `if [ -S "/proc/self/fd/3/X$d" ]; then mkdir -p /tmp/.X11-unix && : > "/tmp/.X11-unix/X$d" && mount --no-canonicalize --bind "/proc/self/fd/3/X$d" "/tmp/.X11-unix/X$d" || exit 1; fi;; esac; exec 3<&-; `;

/**
 * Call first, with top-level await: on Linux outside the namespaces this runs the same script again
 * inside them and exits with its code; inside (and on other platforms) it returns.
 */
export async function useOwnNamespaces() {
  if (process.platform !== "linux") return;
  const host = process.env.MA_TEST_HOST_NS;
  if (host) {
    const [net, pid, mnt, tmpDev] = host.split("|");
    assert.notEqual(readlinkSync("/proc/self/ns/net"), net, "the test runs in its own network namespace");
    assert.notEqual(readlinkSync("/proc/self/ns/pid"), pid, "the test runs in its own PID namespace");
    assert.notEqual(readlinkSync("/proc/self/ns/mnt"), mnt, "the test runs in its own mount namespace");
    assert.notEqual(String(statSync("/tmp").dev), tmpDev, "the test's /tmp is its own tmpfs, not the host's");
    for (const k of SESSION_VARS) assert.equal(process.env[k], undefined, `${k} is not passed into the test`);
    // A hand-set MA_TEST_HOST_NS does not pass: the namespace's first process is the init below.
    assert.match(readFileSync("/proc/1/cmdline", "utf8"), /ip link set lo up/, "the test runs under this file's namespace init");
    return;
  }
  const uid = process.getuid();
  const gid = process.getgid();
  const drop = `unshare --user --map-user=${uid} --map-group=${gid}`;
  const probe = spawnSync("unshare", [...NS, "bash", "-c", `ip link set lo up && ${PRIVATE_TMP}${drop} true`], { encoding: "utf8" });
  if (probe.status !== 0) {
    console.log(`FAIL this test runs only in its own user, network, PID and mount namespaces, which could not be made (unshare ${NS.join(" ")}, then ${drop}: ${(probe.stderr || probe.error?.message || "").trim()}); it did not run on the host's`);
    process.exit(1);
  }
  const init = `ip link set lo up || exit 1; ${PRIVATE_TMP}${drop} "$@" & c=$!; for s in INT TERM HUP; do trap "kill -$s $c 2>/dev/null" $s; done; while :; do wait $c; s=$?; kill -0 $c 2>/dev/null || exit $s; done`;
  const child = spawn("unshare", [...NS, "bash", "-c", init, "bash", process.execPath, ...process.execArgv, ...process.argv.slice(1)], {
    stdio: "inherit",
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !SESSION_VARS.includes(k))),
      // No test reaches the real systemctl or magpie (install-linux.sh runs `magpie library sync`):
      // a test that needs them sets its own stand-in inside.
      MA_BROWSER_SYSTEMCTL: "/bin/false",
      MA_BROWSER_MAGPIE: "/bin/false",
      MA_TEST_HOST_NS: [readlinkSync("/proc/self/ns/net"), readlinkSync("/proc/self/ns/pid"), readlinkSync("/proc/self/ns/mnt"), statSync("/tmp").dev].join("|"),
    },
  });
  // The test inside gets the same signals (same process group), ends its processes and exits; this one waits for it.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => {});
  process.exit(await new Promise((r) => child.on("exit", (code, signal) => r(code ?? (signal ? 128 : 1)))));
}
