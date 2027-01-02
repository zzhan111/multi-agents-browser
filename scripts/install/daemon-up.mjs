// Whether the daemon that answered is the one this deploy started: reads `ma-browser daemon status
// --json` on stdin and exits 0 only when it parses, says running, its pid is the unit's MainPID and
// it runs this deploy's commit. An old daemon still on the port, or one that says it is not
// running, is not up. Used by deploy-linux.sh and install-linux.sh.
// Usage: ma-browser daemon status --json | node daemon-up.mjs <MainPID> <commit>
let text = "";
for await (const chunk of process.stdin) text += chunk;
let status;
try {
  status = JSON.parse(text);
} catch {
  process.exit(1);
}
const [pid, commit] = process.argv.slice(2);
process.exit(status?.running === true && status.pid === Number(pid) && typeof status.commit === "string" && status.commit === commit ? 0 : 1);
