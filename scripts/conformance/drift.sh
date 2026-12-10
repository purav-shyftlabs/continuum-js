#!/usr/bin/env bash
# Conformance drift check (spec 08 section 4.4): regenerate every fixture from the real Python SDK
# into a temp dir and diff it against conformance/fixtures. Exit 1 when they differ.
#   PYTHON=python3.13 scripts/conformance/drift.sh
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
python="${PYTHON:-$root/.cache/py/bin/python}"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

PYTHONDONTWRITEBYTECODE=1 "$python" "$root/conformance/generators/python/run_all.py" "$tmp" >/dev/null

status=0
for dir in "$tmp"/*/; do
  area="$(basename "$dir")"
  diff -r "$dir" "$root/conformance/fixtures/$area" >"$tmp/$area.diff" || {
    status=1
    echo "drift in conformance/fixtures/$area:"
    head -n 40 "$tmp/$area.diff"
  }
done
if [ "$status" -ne 0 ]; then
  echo "Fixtures differ from the Python SDK output. Update the fixtures and the TS code together," >&2
  echo "or treat the change as a Python regression (spec 08 section 4.4)." >&2
else
  echo "conformance drift: none"
fi
exit "$status"
