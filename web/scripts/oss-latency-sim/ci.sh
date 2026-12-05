#!/usr/bin/env bash

# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

# Usage: ci.sh ; builds and measures this checkout, then writes $SIM/results/summary.md.
set -u
SIM=${SIM:-/tmp/dex-oss-sim}
HERE=$(cd "$(dirname "$0")" && pwd)
LABEL=${LABEL:-ci-${DELAY:-40ms}}
export SIM BUILD_PROFILE=${BUILD_PROFILE:-dev} BASE_SERVER_TAG=${BASE_SERVER_TAG-}
python3 "$HERE/sim_guard.py" || exit 1
mkdir -p "$SIM/results"
summary=$SIM/results/summary.md
# measure.py stops its own stack; forward a signal so it can.
child=""
trap '[ -n "$child" ] && kill -TERM "$child" 2>/dev/null; [ -n "$child" ] && wait "$child"; exit 143' INT TERM

started=$(date +%s)
if ! "$HERE/build.sh" "current=${WEB_REF:-HEAD}"; then
  printf '## OSS latency simulation: FAILED\n\nThe build failed. See the build logs.\n' > "$summary"
  exit 1
fi
echo "build finished in $(( $(date +%s) - started ))s"

measure_status=0
python3 -u "$HERE/measure.py" --server main --web current --delay "${DELAY:-40ms}" --port 18820 \
  --label "$LABEL" --scenarios "${SCENARIOS:-a,b,c,d,d2,e,g,idle}" --repeats "${REPEATS:-3}" &
child=$!
wait "$child" || measure_status=$?
child=""

check_status=0
python3 "$HERE/check_thresholds.py" "$LABEL" > "$summary" || check_status=$?
if [ "$measure_status" -ne 0 ]; then
  printf '\nThe measurement exited with status %s before it finished.\n' "$measure_status" >> "$summary"
fi
if [ -f "$SIM/results/$LABEL.json" ]; then
  printf '\n## Measured tables\n\n' >> "$summary"
  python3 "$HERE/report.py" "$LABEL" >> "$summary"
fi
echo "total $(( $(date +%s) - started ))s"
cat "$summary"
[ "$measure_status" -eq 0 ] && [ "$check_status" -eq 0 ]
