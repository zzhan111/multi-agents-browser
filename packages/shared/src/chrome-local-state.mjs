// Plain JavaScript (with chrome-local-state.d.mts for TypeScript) so the test and
// e2e scripts under scripts/ can import the same function as the daemon.
import { closeSync, mkdirSync, openSync, readFileSync, readlinkSync, renameSync, writeFileSync, writeSync } from "node:fs";
import os from "node:os";
import process from "node:process";
import path from "node:path";

/**
 * Local State that stops Chromium's blank-password check on a fresh profile.
 *
 * Chromium 153+ calls LogonUser with an empty password once per new profile
 * (CheckBlankPasswordWithPrefs) to learn whether the Windows account has a
 * password. Each call logs a failed logon (event 4625), and enough of them in
 * 10 minutes lock the Windows account. With these prefs Chromium skips the check.
 * os_password_last_changed must be a string: Chromium ignores a number and checks anyway.
 * https://issues.chromium.org/issues/541310282
 */
export const BLANK_PASSWORD_CHECK_OFF = Object.freeze({
  password_manager: Object.freeze({ os_password_blank: false, os_password_last_changed: "9223372036854775807" }),
});

/**
 * Write BLANK_PASSWORD_CHECK_OFF as `<profileDir>/Local State` before Chromium first
 * starts on `profileDir`. Only a new profile gets it: when Local State already
 * exists the file is left exactly as it is. Returns true when it wrote the file.
 */
export function seedNewProfileLocalState(profileDir) {
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  let fd;
  try {
    // "wx": create only, so an existing profile (and a race with Chromium) is never overwritten.
    fd = openSync(path.join(profileDir, "Local State"), "wx", 0o600);
  } catch (err) {
    if (err && err.code === "EEXIST") return false;
    throw err;
  }
  try {
    writeSync(fd, JSON.stringify(BLANK_PASSWORD_CHECK_OFF));
  } finally {
    closeSync(fd);
  }
  return true;
}

/** Whether a Chromium process holds the profile lock of `profileDir`. */
function profileInUse(profileDir) {
  if (process.platform === "win32") {
    // Chromium keeps "lockfile" open without sharing while it runs.
    try {
      closeSync(openSync(path.join(profileDir, "lockfile"), "r+"));
      return false;
    } catch (err) {
      return !!err && err.code !== "ENOENT";
    }
  }
  let target;
  try {
    target = readlinkSync(path.join(profileDir, "SingletonLock"));
  } catch {
    return false;
  }
  const dash = target.lastIndexOf("-");
  const pid = Number(target.slice(dash + 1));
  if (target.slice(0, dash) !== os.hostname() || !Number.isInteger(pid) || pid <= 0) return true;
  try {
    // ma-guard: allow — signal 0 only checks whether the lock holder is alive
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return !!err && err.code === "EPERM";
  }
}

/**
 * Mark the last session of `profileDir` as ended normally when Chromium
 * recorded a crash, before Chromium starts on it. After an unclean end
 * (SIGKILL, power loss) Chromium stops saving the session until the user
 * acknowledges the crash, by the crash bubble or a window opened outside
 * startup (ExitTypeService, chrome/browser/sessions/exit_type_service.cc).
 * The managed browser hides that bubble and opens every tab in its startup
 * window, so the acknowledgement never comes: no Session_ file is written
 * and the crash mark survives every later restart (docs/audits/batch8-audit.md).
 * Only that one value changes; the file is otherwise left byte for byte.
 * Returns true when it changed the file.
 */
export function clearCrashedExitType(profileDir) {
  const file = path.join(profileDir, "Default", "Preferences");
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return false;
  }
  const crashed = '"exit_type":"Crashed"';
  let prefs;
  try {
    prefs = JSON.parse(raw);
  } catch {
    return false;
  }
  if (prefs?.profile?.exit_type !== "Crashed" || raw.split(crashed).length !== 2 || profileInUse(profileDir)) return false;
  const tmp = `${file}.ma-browser.tmp`;
  writeFileSync(tmp, raw.replace(crashed, '"exit_type":"Normal"'), { mode: 0o600 });
  renameSync(tmp, file);
  return true;
}
