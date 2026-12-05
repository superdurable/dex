#!/usr/bin/env bash

# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

# Usage: matrix.sh <web-label>... ; measures each Dex Web build in $SIM/bin/dex-web-<label>.
# For every label: the new server at 40 ms (all scenarios), server-zd v0.1.38 at 40 ms
# (compatibility, with scenario h), and the new server at 80 ms (a, b, d, e).
# Each config gets a new browser origin, so ports advance by 10.
set -u
SIM=${SIM:-/tmp/dex-oss-sim}
HERE=$(cd "$(dirname "$0")" && pwd)
cd "$SIM" || exit 1
port=${PORT_BASE:-18820}
run() {
  local label=$1; shift
  echo "=== $label $*"
  python3 -u "$HERE/measure.py" --label "$label" --port "$port" "$@" > "$SIM/logs/run-$label.log" 2>&1 || echo "FAILED $label"
  tail -1 "$SIM/logs/run-$label.log"
  port=$((port + 10))
}
for web in "$@"; do
  run "$web-40ms" --server main --web "$web" --delay 40ms --scenarios a,b,c,d,d2,e,g,idle2
  run "compat-$web-40ms" --server base --web "$web" --delay 40ms --scenarios a,b,c,d,d2,e,g,h,idle2
  run "$web-80ms" --server main --web "$web" --delay 80ms --scenarios a,b,d,e
done
"$HERE/stack.sh" stop-all
echo "=== matrix done"
