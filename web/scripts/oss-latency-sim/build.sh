#!/usr/bin/env bash

# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

# Usage: build.sh <web-label>=<git-ref>... ; builds every binary the harness needs into $SIM/bin and
# generates $SIM/data. Run it from a Dex checkout after `git fetch origin`.
# Example: build.sh base=web/v1.45.21 main=origin/main
set -eu
SIM=${SIM:-/tmp/dex-oss-sim}
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(git -C "$HERE" rev-parse --show-toplevel)
BASE_SERVER_TAG=${BASE_SERVER_TAG:-server-zd/v0.1.38}
export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-$SIM/target}
mkdir -p "$SIM/bin" "$SIM/logs" "$SIM/src"

timed() {
  local name=$1; shift
  local start; start=$(date +%s)
  "$@" > "$SIM/logs/build-$name.log" 2>&1
  echo "built $name in $(( $(date +%s) - start ))s"
}

timed s3local bash -c "cd '$REPO/s3local' && cargo build --release -p s3local-server"
timed server-zd bash -c "cd '$REPO/server-zd' && cargo build --release -p dexzd-server"
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) platform=darwin_arm64 ;; Darwin-x86_64) platform=darwin_amd64 ;;
  Linux-aarch64) platform=linux_arm64 ;; *) platform=linux_amd64 ;;
esac
version=${BASE_SERVER_TAG#server-zd/}
timed server-base bash -c "cd '$SIM/bin' && rm -rf server-base && mkdir server-base && \
  gh release download '$BASE_SERVER_TAG' --repo superdurable/dex -p 'dex-server-zd_${version}_${platform}.tar.gz' -O - | tar -xz -C server-base"
timed harness-go bash -c "cd '$HERE' && GOWORK=off GOFLAGS=-mod=mod go build -o '$SIM/bin/simproxy' ./cmd/simproxy && \
  GOWORK=off GOFLAGS=-mod=mod go build -o '$SIM/bin/startruns' ./cmd/startruns"
for pair in "$@"; do
  label=${pair%%=*}; ref=${pair#*=}
  rm -rf "$SIM/src/web-$label" && mkdir -p "$SIM/src/web-$label"
  git -C "$REPO" archive "$ref" web sdk-go | tar -x -C "$SIM/src/web-$label"
  timed "web-$label" bash -c "cd '$SIM/src/web-$label/web' && npm ci --no-audit --no-fund && npm run build && \
    GOWORK=off go build -trimpath -o '$SIM/bin/dex-web-$label' ./cmd/dex-web"
done
if [ ! -d "$SIM/data/defs" ]; then
  python3 "$HERE/gen_defs.py" "$REPO/docs/src/data/flow-definitions" "$SIM/data" \
    "$REPO/agents/python/core/src/dex_agents/session_flow_graph.json"
fi
