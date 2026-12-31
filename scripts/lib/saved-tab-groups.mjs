// Titles of Chrome's saved tab groups in a profile, read from its write-ahead
// logs. Chrome keeps every tab group it saves (even with sync off) in the
// LevelDB at <profile>/Default/Sync Data/LevelDB, one record per group or tab,
// key "saved_tab_group-dt-<guid>". There is no API for them, so the e2e checks
// (batch 8 item 8) replay the log: the last write or delete of a key wins.
// Only *.log files are read, which is enough for a test profile: Chrome moves
// records into compressed tables only once the log reaches 4 MB.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const BLOCK = 32768;

function varint(buf, at) {
  let value = 0;
  let shift = 0;
  for (;;) {
    const b = buf[at++];
    value += (b & 0x7f) * 2 ** shift;
    shift += 7;
    if (b < 128) return [value, at];
  }
}

/** The logical records of a LevelDB log file (each one a write batch). */
function records(buf) {
  const out = [];
  let pending = [];
  for (let at = 0; at + 7 <= buf.length;) {
    const left = BLOCK - (at % BLOCK);
    if (left < 7) { at += left; continue; }
    const length = buf.readUInt16LE(at + 4);
    const type = buf[at + 6];
    if (type === 0 && length === 0) { at += left; continue; }
    const fragment = buf.subarray(at + 7, at + 7 + length);
    at += 7 + length;
    if (type === 1) out.push(fragment);
    else if (type === 2) pending = [fragment];
    else if (type === 3) pending.push(fragment);
    else if (type === 4) { pending.push(fragment); out.push(Buffer.concat(pending)); pending = []; }
  }
  return out;
}

/** Group titles among `titles` that Chrome still keeps as saved tab groups of `profileDir`. */
export function savedGroupTitles(profileDir, titles) {
  const dir = join(profileDir, "Default", "Sync Data", "LevelDB");
  if (!existsSync(dir)) return [];
  const live = new Map();
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".log")).sort()) {
    for (const batch of records(readFileSync(join(dir, file)))) {
      let at = 12;
      const count = batch.readUInt32LE(8);
      for (let i = 0; i < count; i++) {
        const tag = batch[at++];
        let size;
        [size, at] = varint(batch, at);
        const key = batch.toString("latin1", at, at + size);
        at += size;
        if (tag === 1) {
          [size, at] = varint(batch, at);
          live.set(key, batch.subarray(at, at + size));
          at += size;
        } else {
          live.delete(key);
        }
      }
    }
  }
  const values = [...live].filter(([k]) => k.startsWith("saved_tab_group-dt-")).map(([, v]) => v);
  return titles.filter((t) => values.some((v) => v.includes(Buffer.from(t, "utf8"))));
}
