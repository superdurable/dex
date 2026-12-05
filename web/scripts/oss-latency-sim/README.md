# OSS latency simulation for Dex Web Flow-definition loading

This harness measures how fast Dex Web loads uploaded Flow definitions when server-zd stores them on
Aliyun OSS, and whether Dex Web loads them correctly. It runs server-zd for real with
`objectStore.provider: aliyunOSS`. The storage is a local s3local with the `aliyun-oss` dialect,
behind a proxy that adds a fixed delay to every storage request. The browser is the Orca browser.

It is an on-demand check, not part of `make ci`. One run takes minutes and needs a desktop browser.

## How it works

The stack has five parts:

```text
browser -> simproxy (web mode, counts /api) -> Dex Web -> simproxy (grpc mode, counts RPCs)
  -> server-zd (aliyunOSS) -> simproxy (oss mode: delay, virtual host -> path style, counts) -> s3local
```

- **s3local** runs with `--api-dialect aliyun-oss`. That dialect gives OSS create-only writes through
  `x-oss-forbid-overwrite`.
- **The OSS proxy** listens on `oss.localhost:9100`. It rewrites virtual-hosted requests
  (`<bucket>.oss.localhost`) to path style, sleeps the configured delay, and counts requests.
  The counts are split into LIST, GET, ranged GET, HEAD, and PUT, and by key area:
  `flowdef`, `lease`, `log`, or `other`.
- **server-zd** uses the default `Listing` version discovery. So every Flow-definition listing costs
  one LIST, plus one ranged GET of each key's newest version.
- **Seeding** uploads the same 50 Flow types with `dexcli flow-definition upload`, from fresh storage
  for every config:
  - 49 renamed docs example graphs;
  - 1 agent session graph, so the Agent Inbox appears.

## Required tools

- Rust (cargo), Go, Node.js (npm), and Python 3.
- `gh`, signed in.
- `dexcli` on `PATH`.
- `nc`.
- The Orca CLI (`orca`) with its browser. Every page is measured in a laptop-width tab.

## Run

```bash
git fetch origin
# Build s3local, server-zd from this checkout, the base server-zd release, the proxies, and each Dex Web.
web/scripts/oss-latency-sim/build.sh base=web/v1.45.21 main=origin/main
# Measure each Dex Web label against the new server (40 ms and 80 ms) and server-zd v0.1.38 (40 ms).
SIM=/tmp/dex-oss-sim web/scripts/oss-latency-sim/matrix.sh base main
# Print the Markdown tables.
python3 web/scripts/oss-latency-sim/report.py base-40ms main-40ms
```

To run one config, call `measure.py` directly:

```bash
python3 web/scripts/oss-latency-sim/measure.py --server main --web main --delay 40ms \
  --port 18820 --label main-40ms --scenarios a,b,c,d,d2,e,g,h,idle2
```

## Inputs

| Input | Meaning |
| --- | --- |
| `SIM` | Working directory. The default is `/tmp/dex-oss-sim`. `server-config.yaml` expects `$SIM/run/server-local`. |
| `CARGO_TARGET_DIR` | Rust build output. The default is `$SIM/target`. |
| `BASE_SERVER_TAG` | The server-zd release used as `--server base`. The default is `server-zd/v0.1.38`. |
| `build.sh <label>=<git-ref>` | Builds `$SIM/bin/dex-web-<label>` from that ref. |
| `measure.py --server base or main` | Selects the base release or server-zd built from this checkout. |
| `--delay` | The fixed delay per storage request. |
| `--port` | The browser proxy port. Each config needs its own port, so the browser starts with a clean origin. |

## Scenarios

| Scenario | What it does |
| --- | --- |
| `a` | Opens Work Queue with a cold Dex Web disk cache and a new browser origin. |
| `b` | Reloads the browser 3 times. |
| `c` | Clicks Work Queue -> Flows -> Work Queue -> Agent Inbox -> Work Queue, 3 times. |
| `d` | Re-uploads one changed definition, then reloads. Checks that the renamed Step shows. |
| `d2` | Changes the definition again while Work Queue is open, then navigates in-app. Records whether a full-page `.page-loading` state appears. |
| `e` | Restarts Dex Web with the same disk cache, then loads Work Queue. |
| `g` | Clicks Designs, then Flows, then the Fields panel. |
| `h` | Starts 3 runs, then navigates as in `c` and counts `by-type` requests after the first load. |
| `idle`, `idle2` | Counts requests while Work Queue sits idle for 60 s. `idle2` waits 30 s first. |

Page-ready means that `orca wait --selector` has seen the page's main list. The network time runs to
the last `/api` response that finished before then.

## Outputs

- `$SIM/results/<label>.json`. For each step it records:
  - the page-ready time and the `orca` wall time;
  - browser `/api` counts;
  - Dex Server RPC counts by method;
  - storage counts by type, including `flowdef`;
  - for scenario d, whether the change shows on the page.

  The file also records `stepSeconds`, the wall time of each setup step and scenario.
- `$SIM/logs/*-requests.jsonl`. One JSON line per request for each proxy.
- `$SIM/logs/run-<label>.log`. A one-line summary per step.

## Cleanup

`stack.sh stop-all` stops every process. Delete `$SIM` afterwards, including `$SIM/target`.
