#!/usr/bin/env bash
# Batch 6 baseline (contract item 1): prints every metric with the command that
# produced it. Run from the repository root on a clean, installed checkout:
#   docs/audits/measure.sh          # sizes, counts, build and unit-test time
#   docs/audits/measure.sh --e2e    # also the headless e2e suite (~9 min)
# Timings use `turbo --force` so a warm cache does not hide the work.
# Writes nothing outside the repository's own dist/ outputs.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

lines() { xargs -r cat | wc -l; }
echo "commit $(git rev-parse --short HEAD)"
echo "ts_src_lines      $(git ls-files 'packages/*/src/*.ts' 'packages/*/src/**/*.ts' | grep -v __tests__ | lines)"
echo "ts_test_lines     $(git ls-files 'packages/*/src/__tests__/*' | lines)"
echo "scripts_bin_lines $(git ls-files scripts bin | lines)"
echo "docs_md_lines     $(git ls-files '*.md' | lines)"
echo "tracked_files     $(git ls-files | wc -l)"
echo "scripts_count     $(git ls-files scripts bin | wc -l)"
echo "dependencies      $(git ls-files '*package.json' | node -e '
  let n = 0;
  for (const f of require("fs").readFileSync(0, "utf8").split("\n").filter(Boolean)) {
    const p = require("./" + f);
    for (const k of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) n += Object.keys(p[k] || {}).length;
  }
  console.log(n);')"
echo "cli_commands      $(grep -cE '^      case "[a-z-]+": \{' packages/cli/src/index.ts)"

# MCP: tool count and description tokens (chars/4 over name + description + JSON schema, plus the server instructions).
node --input-type=module -e '
  import { Client } from "@modelcontextprotocol/sdk/client/index.js";
  import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
  const client = new Client({ name: "measure", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["dist/mcp.js"], env: { ...process.env, MA_BROWSER_CONNECT_ONLY: "1" } }));
  const { tools } = await client.listTools();
  const chars = tools.reduce((n, t) => n + t.name.length + (t.description ?? "").length + JSON.stringify(t.inputSchema).length, 0);
  const instr = (client.getInstructions() ?? "").length;
  console.log("mcp_tools         " + tools.length);
  console.log("mcp_tool_tokens   " + Math.round(chars / 4) + "  (chars/4 of name+description+schema)");
  console.log("mcp_instr_tokens  " + Math.round(instr / 4) + "  (chars/4 of server instructions)");
  await client.close();'

t() { local s=$EPOCHREALTIME; "$@" >/dev/null 2>&1; local rc=$?; echo "$(awk "BEGIN{printf \"%.1f\", $EPOCHREALTIME - $s}")s exit=$rc"; }
echo "build_seconds     $(t bash -c 'pnpm turbo run build --force && pnpm build:release')"
s=$EPOCHREALTIME
out=$(pnpm turbo run test --force --concurrency=1 2>&1) && rc=0 || rc=$?
echo "unit_seconds      $(awk "BEGIN{printf \"%.1f\", $EPOCHREALTIME - $s}")s exit=$rc"
echo "unit_tests        $(awk '/ℹ tests /{t+=$NF} /ℹ fail /{f+=$NF} END{print t" tests, "f" fail"}' <<<"$out")"
if [ "${1:-}" = "--e2e" ]; then
  echo "e2e_seconds       $(t pnpm test:e2e)"
fi
