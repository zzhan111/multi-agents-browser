#!/usr/bin/env bash
# Deploy a commit to the Windows machine from this checkout on omega, over ssh only: the Windows
# machine never reaches GitHub itself (a clone there times out).
#   1. git push the commit into the Windows checkout, as refs/remotes/omega/main
#   2. run that commit's scripts/deploy-windows.ps1 there: it refuses local changes, fast-forwards,
#      stops the tray, fixes line endings, installs, builds and starts the tray
#
# Usage: scripts/deploy-windows.sh [--host HOST] [--dir DIR] [--git-only] [COMMIT]
#   COMMIT      what to deploy (default: this checkout's HEAD)
#   --host      ssh host of the Windows machine (default: zzhan111-work)
#   --dir       its checkout, with forward slashes (default: D:/ma-browser)
#   --git-only  only the git part on Windows: no tray, no build (tests)
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
host=zzhan111-work
dir=D:/ma-browser
git_only=""
commit=HEAD
while [ $# -gt 0 ]; do
  case "$1" in
    --host) host="${2:?--host needs a value}"; shift 2 ;;
    --dir) dir="${2:?--dir needs a value}"; shift 2 ;;
    --git-only) git_only=" -GitOnly"; shift ;;
    -h|--help) sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
    -*) echo "deploy-windows: unknown option: $1 (see --help)" >&2; exit 2 ;;
    *) commit="$1"; shift ;;
  esac
done
sha="$(git -C "$repo" rev-parse --verify "$commit^{commit}")"

git -C "$repo" push --quiet "$host:$dir" "+$sha:refs/remotes/omega/main"
echo "pushed $sha to $host:$dir (refs/remotes/omega/main)"
win_dir="${dir//\//\\}"
# The deploy script of that commit, not the one checked out there: it may not exist yet.
ps="\$s = (git -C '$win_dir' show '$sha:scripts/deploy-windows.ps1') -join [char]10
if (\$LASTEXITCODE -ne 0) { exit 1 }
& ([scriptblock]::Create(\$s)) -Repo '$win_dir' -Commit '$sha'$git_only
exit \$LASTEXITCODE"
ssh -o BatchMode=yes "$host" "powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand $(printf '%s' "$ps" | iconv -t UTF-16LE | base64 -w0)"
