#!/usr/bin/env bash
# Nightly cassette job (spec 08 section 3.5): re-record the shared LLM cassettes with the Python
# reference recorder, replay them in Python and TS, and secret-scan them. A provider whose API key
# is set records live; the others fall back to the local stub and stay marked "synthetic".
#   PYTHON=python3.13 scripts/conformance/record-cassettes.sh
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
python="${PYTHON:-$root/.cache/py/bin/python}"
export PYTHONDONTWRITEBYTECODE=1 PYTHONPATH="$root/reference/continuum-python/src"
recorder="$root/conformance/cassettes/python/record_providers.py"

"$python" "$recorder"
"$python" "$recorder" --verify
node "$root/scripts/conformance/scan-cassettes.ts"
cd "$root" && CONTINUUM_CASSETTES=replay pnpm vitest run --project conformance conformance/runners/ts/cassettes.test.ts
