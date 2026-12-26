#!/bin/bash
# The tests that must pass before a release (deploy.sh).
#
#   bash scripts/test-gate.sh <repository> <node>
#
# Some tests give a child process a second or less. Other jobs on the machine can make that too
# little, and one late process then stopped releases whose code was fine. So a file with a failure
# runs once more, on its own: what is broken fails again, what was only late passes.
set -uo pipefail
cd "$1" || exit 1
NODE=$2
LOG=$(mktemp)

# Some tests start `node` by name, so the one the site runs on comes first on PATH.
# The time limit is for a test that hangs. It counts for whole files too, and the longest ones need
# more than 20 s on a busy machine.
run() { PATH="$(dirname "$NODE"):$PATH" "$NODE" --test --test-timeout=90000 "$@" >"$LOG" 2>&1; }
failures() { grep -E '^ *not ok ' "$LOG" | head -20 >&2; }

run test/*.test.js && { rm -f "$LOG"; exit 0; }
failures
again=$(grep -A4 -E '^ *not ok ' "$LOG" | grep -oE 'test/[A-Za-z0-9_.-]+\.test\.js' | sort -u)
[ -n "$again" ] || { echo "测试未通过，停止部署。完整输出：$LOG" >&2; exit 1; }
for file in $again; do
  echo "单独重跑 $file"
  run "$file" || { failures; echo "单独重跑仍未通过，停止部署。完整输出：$LOG" >&2; exit 1; }
done
rm -f "$LOG"
