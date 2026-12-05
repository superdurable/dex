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
export SIM
python3 "$HERE/sim_guard.py" || exit 1
cd "$SIM" || exit 1
mkdir -p "$SIM/logs"
port=${PORT_BASE:-18820}
# Each measure.py run stops its own stack; forward a signal so the current one can.
child=""
trap '[ -n "$child" ] && kill -TERM "$child" 2>/dev/null; [ -n "$child" ] && wait "$child"; exit 143' INT TERM
run() {
  local label=$1; shift
  echo "=== $label $*"
  python3 -u "$HERE/measure.py" --label "$label" --port "$port" "$@" > "$SIM/logs/run-$label.log" 2>&1 &
  child=$!
  wait "$child" || echo "FAILED $label"
  child=""
  tail -1 "$SIM/logs/run-$label.log"
  port=$((port + 10))
}
for web in "$@"; do
  run "$web-40ms" --server main --web "$web" --delay 40ms --scenarios a,b,c,d,d2,e,g,idle2
  run "compat-$web-40ms" --server base --web "$web" --delay 40ms --scenarios a,b,c,d,d2,e,g,h,idle2
  run "$web-80ms" --server main --web "$web" --delay 80ms --scenarios a,b,d,e
done
echo "=== matrix done"
