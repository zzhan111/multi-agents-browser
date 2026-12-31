// Preloaded into every unit-test process (`tsx --import`): a test never resolves
// to the user's real ~/.bb-browser, where the orange marker would make a launch
// drive the real login browser (12-30 incident). Without BB_BROWSER_HOME the run
// gets a fresh temporary home, removed when the runner exits; pointing it at the
// real home fails before any test starts. Test files inherit the runner's choice.
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const norm = (p) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
const real = join(homedir(), ".bb-browser");
const set = process.env.BB_BROWSER_HOME;
if (set && norm(set) === norm(real)) {
  throw new Error(`unit tests refuse BB_BROWSER_HOME=${set}: that is the real ma-browser home; unset it or use a temporary directory`);
}
if (!set) {
  const home = mkdtempSync(join(tmpdir(), "ma-test-home-"));
  process.env.BB_BROWSER_HOME = home;
  process.on("exit", () => rmSync(home, { recursive: true, force: true }));
}
