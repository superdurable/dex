#!/usr/bin/env bash

# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

# Starts and stops the OSS latency simulation stack. All state lives under $SIM/run.
#   s3local (aliyun-oss dialect) 127.0.0.1:19000
#   OSS latency proxy  127.0.0.1:9100 and [::1]:9100 (virtual host <bucket>.oss.localhost), control 9101
#   server-zd gRPC     127.0.0.1:18801, counting gRPC proxy 127.0.0.1:18802 (control 18803)
#   Dex Web            127.0.0.1:18811, counting web proxy 127.0.0.1:<port> (control <port>+1)
set -u
SIM=${SIM:-/tmp/dex-oss-sim}
HERE=$(cd "$(dirname "$0")" && pwd)
TARGET=${CARGO_TARGET_DIR:-$SIM/target}
# Cargo writes the dev profile to target/debug and every other profile to target/<profile>.
case "${BUILD_PROFILE:-release}" in
  dev) PROFILE_DIR=$TARGET/debug ;;
  *) PROFILE_DIR=$TARGET/${BUILD_PROFILE:-release} ;;
esac
RUN=$SIM/run
BIN=$SIM/bin
LOGS=$SIM/logs
DEXCLI=$BIN/dexcli
mkdir -p "$RUN" "$LOGS"

server_binary() {
  case "$1" in
    base) echo "$BIN/server-base/dex-server-zd" ;;
    main) echo "$PROFILE_DIR/dex-server-zd" ;;
    *) echo "unknown server $1" >&2; exit 2 ;;
  esac
}

port_open() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

wait_port() {
  for _ in $(seq 1 150); do
    if port_open "$1"; then return 0; fi
    sleep 0.2
  done
  echo "port $1 did not open" >&2
  return 1
}

stop_pidfile() {
  local file=$RUN/$1.pid
  if [ -f "$file" ]; then
    kill "$(cat "$file")" 2>/dev/null
    for _ in $(seq 1 50); do kill -0 "$(cat "$file")" 2>/dev/null || break; sleep 0.2; done
    kill -9 "$(cat "$file")" 2>/dev/null
    rm -f "$file"
  fi
}

web_control_port() { echo $(( $(cat "$RUN/webproxy.port") + 1 )); }

case "$1" in
  start-storage)
    # start-storage <delay>: fresh s3local (aliyun-oss dialect) plus the latency proxy.
    delay=${2:-40ms}
    rm -rf "$RUN/s3local-data"
    "$PROFILE_DIR/s3local" --data-directory "$RUN/s3local-data" --listen-address 127.0.0.1:19000 \
      --api-dialect aliyun-oss --durability process-crash-safe > "$LOGS/s3local.log" 2>&1 &
    echo $! > "$RUN/s3local.pid"
    wait_port 19000 || exit 1
    curl -s -X PUT http://127.0.0.1:19000/dexsim -o /dev/null -w "create bucket %{http_code}\n"
    "$BIN/simproxy" -mode oss -listen "127.0.0.1:9100,[::1]:9100" -control 127.0.0.1:9101 \
      -target http://127.0.0.1:19000 -delay "$delay" -request-log "$LOGS/oss-requests.jsonl" > "$LOGS/oss-proxy.log" 2>&1 &
    echo $! > "$RUN/ossproxy.pid"
    wait_port 9100 || exit 1
    ;;
  start-server)
    # start-server <base|main>: server-zd on a fresh local store over the existing bucket data.
    binary=$(server_binary "$2")
    rm -rf "$RUN/server-local" "$RUN/server-local-"*
    sed "s#/tmp/dex-oss-sim/run/server-local#$RUN/server-local#" "$HERE/server-config.yaml" > "$RUN/server-config.yaml"
    DEX_ZD_OBJECT_STORE_ACCESS_KEY_ID=s3local DEX_ZD_OBJECT_STORE_SECRET_ACCESS_KEY=s3local \
      "$binary" serve --config "$RUN/server-config.yaml" > "$LOGS/server-$2.log" 2>&1 &
    echo $! > "$RUN/server.pid"
    wait_port 18801 || { tail -20 "$LOGS/server-$2.log"; exit 1; }
    if [ ! -f "$RUN/grpcproxy.pid" ]; then
      "$BIN/simproxy" -mode grpc -listen 127.0.0.1:18802 -control 127.0.0.1:18803 \
        -target http://127.0.0.1:18801 -request-log "$LOGS/grpc-requests.jsonl" > "$LOGS/grpc-proxy.log" 2>&1 &
      echo $! > "$RUN/grpcproxy.pid"
      wait_port 18802 || exit 1
    fi
    ;;
  seed)
    for _ in $(seq 1 60); do
      "$DEXCLI" flow-definition upload "$SIM/data/defs" --server 127.0.0.1:18801 --output json > "$LOGS/seed.json" 2>&1 && break
      sleep 1
    done
    echo "seed outcomes: $(grep -o '"outcome":"[A-Z_]*"' "$LOGS/seed.json" | sort | uniq -c | tr '\n' ' ')"
    ;;
  change-one)
    "$DEXCLI" flow-definition upload "$SIM/data/changed" --server 127.0.0.1:18801 --output json > "$LOGS/change-one.json" 2>&1
    echo "change exit $?: $(cat "$LOGS/change-one.json")"
    ;;
  start-web)
    # start-web <base|main|pr> <cache-dir>: Dex Web on 18811 against the counting gRPC proxy.
    web=$BIN/dex-web-$2
    cache_args=()
    if [ "$2" != base ]; then cache_args=(--flow-definition-cache-dir "$3"); fi
    "$web" --bind-address 127.0.0.1 --port 18811 --flow-service-address 127.0.0.1:18802 \
      ${cache_args[@]+"${cache_args[@]}"} >> "$LOGS/web-$2.log" 2>&1 &
    echo $! > "$RUN/web.pid"
    wait_port 18811 || { tail -20 "$LOGS/web-$2.log"; exit 1; }
    ;;
  start-webproxy)
    # start-webproxy <port>: the counting browser proxy; a new port gives the browser a new origin.
    stop_pidfile webproxy
    echo "$2" > "$RUN/webproxy.port"
    "$BIN/simproxy" -mode web -listen "127.0.0.1:$2" -control "127.0.0.1:$(( $2 + 1 ))" \
      -target http://127.0.0.1:18811 -request-log "$LOGS/web-requests.jsonl" > "$LOGS/web-proxy.log" 2>&1 &
    echo $! > "$RUN/webproxy.pid"
    wait_port "$2" || exit 1
    ;;
  stop-web) stop_pidfile web ;;
  stop-server) stop_pidfile server ;;
  stop-all)
    for name in web webproxy grpcproxy server ossproxy s3local; do stop_pidfile $name; done
    ;;
  reset)
    for port in 9101 18803 "$(web_control_port)"; do curl -s -X POST "http://127.0.0.1:$port/__reset" >/dev/null; done
    ;;
  stats-json)
    printf '{"storage":%s,"rpc":%s,"web":%s}\n' "$(curl -s http://127.0.0.1:9101/__stats)" \
      "$(curl -s http://127.0.0.1:18803/__stats)" "$(curl -s "http://127.0.0.1:$(web_control_port)/__stats")"
    ;;
  *) echo "usage: $0 start-storage|start-server|seed|change-one|start-web|start-webproxy|stop-web|stop-server|stop-all|reset|stats-json" >&2; exit 2 ;;
esac
