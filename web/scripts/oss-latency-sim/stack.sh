#!/usr/bin/env bash

# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

# Starts and stops the OSS latency simulation stack for one measure.py run.
# measure.py sets SIM_RUN_DIR (state, PID files) and SIM_LOG_DIR (logs) to directories of that run.
#   s3local (aliyun-oss dialect) 127.0.0.1:19000
#   OSS latency proxy  127.0.0.1:9100 and [::1]:9100 (virtual host <bucket>.oss.localhost), control 9101
#   server-zd gRPC     127.0.0.1:18801 (metrics 19464), counting gRPC proxy 127.0.0.1:18802 (control 18803)
#   Dex Web            127.0.0.1:18811, counting web proxy 127.0.0.1:<port> (control <port>+1)
set -u
SIM=${SIM:-/tmp/dex-oss-sim}
HERE=$(cd "$(dirname "$0")" && pwd)

# check-sim: rejects a SIM inside the repository unless Git ignores that path.
check_sim() {
  local repo absolute
  repo=$(git -C "$HERE" rev-parse --show-toplevel)
  case "$SIM" in /*) absolute=$SIM ;; *) absolute=$PWD/$SIM ;; esac
  case "$absolute/" in
    "$repo"/*)
      if ! git -C "$repo" check-ignore -q "$absolute"; then
        echo "SIM=$SIM is inside the repository and not ignored by Git; use a path outside it, such as /tmp/dex-oss-sim" >&2
        exit 1
      fi
      ;;
  esac
}
if [ "${1:-}" = check-sim ]; then check_sim; exit 0; fi

if [ -z "${SIM_RUN_DIR:-}" ] || [ -z "${SIM_LOG_DIR:-}" ]; then
  echo "stack.sh needs SIM_RUN_DIR and SIM_LOG_DIR; run it through measure.py" >&2
  exit 2
fi
TARGET=${CARGO_TARGET_DIR:-$SIM/target}
# Cargo writes the dev profile to target/debug and every other profile to target/<profile>.
case "${BUILD_PROFILE:-release}" in
  dev) PROFILE_DIR=$TARGET/debug ;;
  *) PROFILE_DIR=$TARGET/${BUILD_PROFILE:-release} ;;
esac
RUN=$SIM_RUN_DIR
LOGS=$SIM_LOG_DIR
BIN=$SIM/bin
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

require_free_ports() {
  for port in "$@"; do
    if port_open "$port"; then
      echo "port $port is already in use by another process, maybe another OSS simulation run; stop it first" >&2
      exit 1
    fi
  done
}

wait_port() {
  for _ in $(seq 1 150); do
    if port_open "$1"; then return 0; fi
    sleep 0.2
  done
  echo "port $1 did not open" >&2
  return 1
}

# The start time plus the command line identifies a process; a reused PID never matches both.
process_identity() { ps -o lstart=,command= -p "$1" 2>/dev/null; }

# start_process <name> <log> <command>...: starts it in the background and records its PID.
start_process() {
  local name=$1 log=$2
  shift 2
  "$@" >> "$log" 2>&1 &
  echo $! > "$RUN/$name.pid"
}

# Records the identity after the process opened its port, so the shell has already exec'd it.
record_identity() {
  process_identity "$(cat "$RUN/$1.pid")" > "$RUN/$1.identity" || true
}

# Signals the process only while its PID still names the process this run started.
stop_pidfile() {
  local file=$RUN/$1.pid identity_file=$RUN/$1.identity pid expected current
  [ -f "$file" ] || return 0
  pid=$(cat "$file")
  expected=$(cat "$identity_file" 2>/dev/null || true)
  current=$(process_identity "$pid" || true)
  if [ -z "$expected" ] || [ "$current" != "$expected" ]; then
    if [ -n "$current" ]; then
      echo "not stopping PID $pid: it is not the $1 process this run started" >&2
    fi
    rm -f "$file" "$identity_file"
    return 0
  fi
  kill "$pid" 2>/dev/null
  for _ in $(seq 1 50); do
    [ "$(process_identity "$pid" || true)" = "$expected" ] || break
    sleep 0.2
  done
  if [ "$(process_identity "$pid" || true)" = "$expected" ]; then kill -9 "$pid" 2>/dev/null; fi
  rm -f "$file" "$identity_file"
}

# start_checked <name> <port> <log> <command>...: starts a process, waits for its port, records it.
start_checked() {
  local name=$1 port=$2 log=$3
  shift 3
  start_process "$name" "$log" "$@"
  local status=0
  wait_port "$port" || status=1
  record_identity "$name"
  if [ "$status" -ne 0 ]; then tail -20 "$log" >&2; exit 1; fi
}

web_control_port() { echo $(( $(cat "$RUN/webproxy.port") + 1 )); }

case "$1" in
  start-storage)
    # start-storage <delay>: fresh s3local (aliyun-oss dialect) plus the latency proxy.
    delay=${2:-40ms}
    require_free_ports 19000 9100 9101
    rm -rf "$RUN/s3local-data"
    start_checked s3local 19000 "$LOGS/s3local.log" "$PROFILE_DIR/s3local" --data-directory "$RUN/s3local-data" \
      --listen-address 127.0.0.1:19000 --api-dialect aliyun-oss --durability process-crash-safe
    curl -s -X PUT http://127.0.0.1:19000/dexsim -o /dev/null -w "create bucket %{http_code}\n"
    start_checked ossproxy 9100 "$LOGS/oss-proxy.log" "$BIN/simproxy" -mode oss -listen "127.0.0.1:9100,[::1]:9100" \
      -control 127.0.0.1:9101 -target http://127.0.0.1:19000 -delay "$delay" -request-log "$LOGS/oss-requests.jsonl"
    ;;
  start-server)
    # start-server <base|main>: server-zd on a fresh local store over the existing bucket data.
    binary=$(server_binary "$2")
    require_free_ports 18801 19464
    rm -rf "$RUN/server-local" "$RUN/server-local-"*
    sed "s#/tmp/dex-oss-sim/run/server-local#$RUN/server-local#" "$HERE/server-config.yaml" > "$RUN/server-config.yaml"
    DEX_ZD_OBJECT_STORE_ACCESS_KEY_ID=s3local DEX_ZD_OBJECT_STORE_SECRET_ACCESS_KEY=s3local \
      start_checked server 18801 "$LOGS/server-$2.log" "$binary" serve --config "$RUN/server-config.yaml"
    if [ ! -f "$RUN/grpcproxy.pid" ]; then
      require_free_ports 18802 18803
      start_checked grpcproxy 18802 "$LOGS/grpc-proxy.log" "$BIN/simproxy" -mode grpc -listen 127.0.0.1:18802 \
        -control 127.0.0.1:18803 -target http://127.0.0.1:18801 -request-log "$LOGS/grpc-requests.jsonl"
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
    require_free_ports 18811
    cache_args=()
    if [ "$2" != base ]; then cache_args=(--flow-definition-cache-dir "$3"); fi
    start_checked web 18811 "$LOGS/web-$2.log" "$BIN/dex-web-$2" --bind-address 127.0.0.1 --port 18811 \
      --flow-service-address 127.0.0.1:18802 ${cache_args[@]+"${cache_args[@]}"}
    ;;
  start-webproxy)
    # start-webproxy <port>: the counting browser proxy; a new port gives the browser a new origin.
    stop_pidfile webproxy
    require_free_ports "$2" "$(( $2 + 1 ))"
    echo "$2" > "$RUN/webproxy.port"
    start_checked webproxy "$2" "$LOGS/web-proxy.log" "$BIN/simproxy" -mode web -listen "127.0.0.1:$2" \
      -control "127.0.0.1:$(( $2 + 1 ))" -target http://127.0.0.1:18811 -request-log "$LOGS/web-requests.jsonl"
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
  *) echo "usage: $0 check-sim|start-storage|start-server|seed|change-one|start-web|start-webproxy|stop-web|stop-server|stop-all|reset|stats-json" >&2; exit 2 ;;
esac
