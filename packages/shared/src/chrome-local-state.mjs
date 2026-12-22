// Plain JavaScript (with chrome-local-state.d.mts for TypeScript) so the test and
// e2e scripts under scripts/ can import the same function as the daemon.
import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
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
