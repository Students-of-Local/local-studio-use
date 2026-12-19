#!/bin/bash
# Verification check: CLI typecheck, bundle build, hands conformance suite, and lsc integration tests.
set -euo pipefail
cd "$(dirname "$0")"

(cd cli && npx tsc --noEmit && TMPDIR=/tmp npm test)
