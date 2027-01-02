#!/usr/bin/env node
// The Windows job's mutants (batch 8): each commits a broken deploy-windows.ps1 on a throwaway
// branch of the CI checkout, runs the behavior test's deploy cases (E2E_ONLY=deploy) and requires
// the named case to fail; then it returns to the commit under test. Run it on CI only: it
// commits and checks out in the repository it is in.
//   kill-after-start   ends the browser after `tray start` (B8r4 P01; the deploy ran with no
//                      browser until a second deploy with one running was added)
//   kill-before-start  ends the browser just before `tray start` (B8r5 N01)
//   kill-before-stop   ends the browser before `tray stop`, with no browser word nearby (B8r5 M01)
//   stop-after-merge   no tray stop before the fast-forward: the order before batch 8's fix
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

if (process.env.GITHUB_ACTIONS !== "true") {
  console.log("FAIL ci-windows-mutants.mjs commits on a branch of the checkout it runs in; it runs only on CI");
  process.exit(1);
}
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const git = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" }).trim();
const file = join(repo, "scripts", "deploy-windows.ps1");
const head = git("rev-parse", "HEAD");
const killBrowser = "if (Test-Path -LiteralPath (Join-Path $browserDir 'browser-pid')) { [Diagnostics.Process]::GetProcessById([int](Get-Content (Join-Path $browserDir 'browser-pid'))).Kill() }";
const mutants = [
  ["kill-after-start", "Native 'tray start'", (s) => s.replace(/^(\s*)(Native 'tray start'.*)$/m, `$1$2\n$1${killBrowser}`), /FAIL deploy-windows\.ps1 \(the tray's daemon launches the browser\)/],
  ["kill-before-start", "Native 'tray start'", (s) => s.replace(/^(\s*)(Native 'tray start'.*)$/m, `$1${killBrowser}\n$1$2`), /FAIL deploy-windows\.ps1 \(the tray's daemon launches the browser\)/],
  ["kill-before-stop", "Native 'tray stop'", (s) => s.replace(/^(\s*)(Native 'tray stop'.*)$/m, `$1${killBrowser}\n$1$2`), /FAIL deploy-windows\.ps1 \(the tray's daemon launches the browser\)/],
  ["stop-after-merge", "the tray stop before the merge", (s) => s.replace("if (-not $GitOnly -and (Test-Path -LiteralPath $pidFile)) {", "if ($false) {"), /FAIL deploy-windows\.ps1 over a tray that does not exit/],
];
let bad = 0;
for (const [name, where, mutate, expected] of mutants) {
  const src = readFileSync(file, "utf8");
  const changed = mutate(src);
  assert.notEqual(changed, src, `${name}: ${where} not found in deploy-windows.ps1`);
  git("checkout", "-q", "-B", `mutant-${name}`, head);
  writeFileSync(file, changed);
  git("-c", "user.name=ci-mutant", "-c", "user.email=ci-mutant@invalid", "commit", "-q", "--no-verify", "-am", `mutant ${name}`);
  const t = Date.now();
  const r = spawnSync(process.execPath, [join(repo, "scripts", "e2e-b8-restart-behavior.mjs"), join(repo, "dist")], { encoding: "utf8", env: { ...process.env, E2E_ONLY: "deploy" }, timeout: 900000 });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const caught = r.status !== 0 && expected.test(out);
  console.log(`${caught ? "PASS" : "FAIL"} mutant ${name} (${where}): behavior test exit ${r.status}, ${Math.round((Date.now() - t) / 1000)} s${caught ? "" : `, expected ${expected}`}`);
  for (const l of out.split(/\r?\n/).filter((l) => /^(PASS|FAIL)|^\s+(deploy|tray|the |after )/.test(l)).slice(0, 12)) console.log(`    ${l.slice(0, 300)}`);
  if (!caught) bad++;
  git("checkout", "-q", "--detach", head);
  git("branch", "-q", "-D", `mutant-${name}`);
}
console.log(bad ? `${bad} mutant(s) not caught` : `all ${mutants.length} mutants caught`);
process.exit(bad ? 1 : 0);
