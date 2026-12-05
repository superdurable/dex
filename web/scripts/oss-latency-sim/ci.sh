#!/usr/bin/env bash

# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

# Usage: ci.sh ; builds this checkout, measures one config, and checks it against the limits.
# Writes $SIM/results/summary.md and exits non-zero when the run or a check fails.
# The OSS latency simulation workflow runs it; it also runs on macOS and Linux desktops.
set -u
SIM=${SIM:-/tmp/dex-oss-sim}
HERE=$(cd "$(dirname "$0")" && pwd)
LABEL=${LABEL:-ci-${DELAY:-40ms}}
export SIM BUILD_PROFILE=${BUILD_PROFILE:-dev} BASE_SERVER_TAG=${BASE_SERVER_TAG-}
mkdir -p "$SIM/results"
summary=$SIM/results/summary.md
trap '"$HERE/stack.sh" stop-all' EXIT

started=$(date +%s)
if ! "$HERE/build.sh" "current=${WEB_REF:-HEAD}"; then
  printf '## OSS latency simulation: FAILED\n\nThe build failed. See the build logs.\n' > "$summary"
  exit 1
fi
echo "build finished in $(( $(date +%s) - started ))s"

measure_status=0
python3 -u "$HERE/measure.py" --server main --web current --delay "${DELAY:-40ms}" --port 18820 \
  --label "$LABEL" --scenarios "${SCENARIOS:-a,b,c,d,d2,e,g,idle}" --repeats "${REPEATS:-3}" || measure_status=$?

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
