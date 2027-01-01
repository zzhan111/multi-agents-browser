/**
 * A test run's cleanup ends only processes it can prove are its own (scripts/lib/e2e-sessions-harness.mjs
 * endProcessesOf, scripts/lib/win-job.mjs). Windows gives an ended process's pid to the next one at
 * once, and in the 01-01 WIN runs a cleanup that went by pids it had seen ended a `gh` call of the
 * user's own pipeline. Here another program's process holds a pid the run has seen: the cleanup
 * must leave it, and still end the run's own.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const lib = (name: string) => pathToFileURL(fileURLToPath(new URL(`../../../../scripts/lib/${name}`, import.meta.url))).href;
const unshare = ["--user", "--map-root-user", "--pid", "--fork", "--mount-proc", "--kill-child"];
const canUnshare = process.platform === "linux" && spawnSync("unshare", [...unshare, "true"]).status === 0;

function runChild(script: string, prefix: string[] = []) {
  const dir = mkdtempSync(path.join(tmpdir(), "ma-cleanup-"));
  const file = path.join(dir, "child.mjs");
  writeFileSync(file, script);
  const [cmd, ...args] = [...prefix, process.execPath, file];
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 60_000, windowsHide: true });
  rmSync(dir, { recursive: true, force: true });
  const line = r.stdout.trim().split("\n").at(-1) ?? "";
  assert.equal(r.status, 0, `child: ${r.status}\n${r.stdout}\n${r.stderr}`);
  return JSON.parse(line);
}

test("Linux: another program's process that got a pid the run saw is left; the run's own is ended", { skip: !canUnshare && "needs Linux user and PID namespaces" }, () => {
  // In its own PID namespace the child is root over the pids, so it can hand a pid on (ns_last_pid).
  const out = runChild(`
    import { spawn } from "node:child_process";
    import { mkdtempSync, writeFileSync } from "node:fs";
    import { tmpdir } from "node:os";
    import { join } from "node:path";
    import { alive, endProcessesOf } from ${JSON.stringify(lib("e2e-sessions-harness.mjs"))};
    const sleeper = ["-e", "setInterval(() => {}, 1000)"];
    const dir = mkdtempSync(join(tmpdir(), "ma-reuse-"));
    const runEnv = { ...process.env, TMPDIR: dir };
    const exited = (c) => new Promise((r) => c.once("exit", r));
    let outsider = null, seen = 0;
    for (let i = 0; i < 10 && !outsider; i++) {
      const p = spawn(process.execPath, sleeper, { env: runEnv, stdio: "ignore" });
      seen = p.pid;
      // What a sampler records of the run (the old Windows cleanup ended what it listed).
      writeFileSync(join(dir, "tracked-pids"), seen + "\\t" + process.pid + "\\n");
      p.kill("SIGKILL"); await exited(p);
      writeFileSync("/proc/sys/kernel/ns_last_pid", String(seen - 1));
      const o = spawn(process.execPath, sleeper, { stdio: "ignore" });
      if (o.pid === seen) outsider = o; else { o.kill("SIGKILL"); await exited(o); }
    }
    if (!outsider) throw new Error("no pid was reused");
    const own = spawn(process.execPath, sleeper, { env: runEnv, stdio: "ignore" });
    await new Promise((r) => setTimeout(r, 300));
    const { ended } = endProcessesOf(dir);
    console.log(JSON.stringify({ seen, outsider: outsider.pid, outsiderAlive: alive(outsider.pid), own: own.pid, ownAlive: alive(own.pid), ended }));
    outsider.kill("SIGKILL");
  `, ["unshare", ...unshare]);
  assert.equal(out.outsider, out.seen, "the outsider got the pid the run had seen");
  assert.equal(out.outsiderAlive, true, "the outsider still runs");
  assert.ok(!out.ended.includes(out.outsider), `the cleanup did not end ${out.outsider}: ${JSON.stringify(out.ended)}`);
  assert.equal(out.ownAlive, false, "the run's own process was ended");
  assert.ok(out.ended.includes(out.own));
});

test("Windows: a process outside the run's Job Object is left even when named by pid; the run's own is ended", { skip: process.platform !== "win32" && "Windows only" }, () => {
  const out = runChild(`
    import { spawn } from "node:child_process";
    import { mkdtempSync } from "node:fs";
    import { tmpdir } from "node:os";
    import { join } from "node:path";
    import { alive, endProcessesOf } from ${JSON.stringify(lib("e2e-sessions-harness.mjs"))};
    import { endInJob, useJob } from ${JSON.stringify(lib("win-job.mjs"))};
    const sleeper = ["-e", "setInterval(() => {}, 1000)"];
    const dir = mkdtempSync(join(tmpdir(), "ma-reuse-"));
    const outsider = spawn(process.execPath, sleeper, { stdio: "ignore", windowsHide: true });
    await useJob();
    const own = spawn(process.execPath, [...sleeper, dir], { stdio: "ignore", windowsHide: true });
    const named = endInJob([outsider.pid]);
    const all = endProcessesOf(dir);
    console.log(JSON.stringify({ outsider: outsider.pid, outsiderAlive: alive(outsider.pid), named, own: own.pid, ownAlive: alive(own.pid), all }));
    outsider.kill();
  `);
  assert.deepEqual(out.named, { ended: [], left: [out.outsider], gone: [] }, "named by pid, the outsider is left");
  assert.equal(out.outsiderAlive, true, "the outsider still runs");
  assert.ok(!out.all.ended.includes(out.outsider));
  assert.ok(out.all.ended.includes(out.own), `the run's own process was ended: ${JSON.stringify(out.all)}`);
  assert.equal(out.ownAlive, false);
});
