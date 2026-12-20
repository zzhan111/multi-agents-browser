import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RotatingLogFile } from "../http-server.js";

describe("RotatingLogFile", () => {
  it("rotates by size while running, keeps the newest `keep` archives, and drops the oldest", () => {
    const dir = mkdtempSync(join(tmpdir(), "ma-log-"));
    try {
      const path = join(dir, "daemon.log");
      const log = new RotatingLogFile(path, 100, 3);
      assert.ok(log.open());
      // 40-byte lines: two fit under 100 bytes, the third starts a new file.
      for (let i = 1; i <= 10; i++) log.write(`line ${String(i).padStart(2, "0")} ${"x".repeat(31)}\n`);
      const lines = (p: string) => readFileSync(p, "utf8").trim().split("\n").map((l) => l.slice(5, 7));
      assert.deepEqual(lines(path), ["09", "10"]);
      assert.deepEqual(lines(`${path}.1`), ["07", "08"]);
      assert.deepEqual(lines(`${path}.2`), ["05", "06"]);
      assert.deepEqual(lines(`${path}.3`), ["03", "04"]);
      assert.equal(existsSync(`${path}.4`), false, "only 3 archives are kept");
      for (const p of [path, `${path}.1`, `${path}.2`, `${path}.3`]) assert.ok(statSync(p).size <= 100, p);
      // NTFS has no POSIX mode bits: Node reports 0o666 for any writable file, and access is
      // governed by the profile directory's ACL instead, so the check only means something off Windows.
      if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600, "the log is private to its user");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("continues an existing file and rotates it once it is full", () => {
    const dir = mkdtempSync(join(tmpdir(), "ma-log-"));
    try {
      const path = join(dir, "daemon.log");
      const first = new RotatingLogFile(path, 100, 3);
      first.open();
      first.write(`${"a".repeat(79)}\n`);
      // A restarted daemon opens the same file: it counts what is already there.
      const second = new RotatingLogFile(path, 100, 3);
      second.open();
      second.write(`${"b".repeat(39)}\n`);
      assert.equal(readFileSync(`${path}.1`, "utf8"), `${"a".repeat(79)}\n`);
      assert.equal(readFileSync(path, "utf8"), `${"b".repeat(39)}\n`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
