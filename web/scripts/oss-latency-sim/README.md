# OSS latency simulation for Dex Web Flow-definition loading

This harness measures how fast Dex Web loads uploaded Flow definitions when server-zd stores them on
Aliyun OSS, and whether Dex Web loads them correctly. It runs server-zd for real with
`objectStore.provider: aliyunOSS`. The storage is a local s3local with the `aliyun-oss` dialect,
behind a proxy that adds a fixed delay to every storage request. The browser is headless Chromium,
driven by Python Playwright.

It is an on-demand check, not part of `make ci`. One run takes minutes. The **Web OSS latency
simulation** workflow runs it on a pull request labeled `run-oss-latency-sim`, or by manual dispatch.
Check Gate CI does not wait for it.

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
- The Python `playwright` package and its Chromium: `pip install playwright` and
  `python -m playwright install chromium`. Every page is measured in a 1280 px wide viewport.
- `gh`, signed in, only to download the base server-zd release.

`build.sh` builds `dexcli` from the first Dex Web source, so no installed `dexcli` is needed.

## CI run and regression limits

`ci.sh` is what the workflow runs. It builds this checkout's `HEAD` with the debug profile, measures one
config (50 Flow types, 40 ms per storage request, scenarios `a,b,c,d,d2,e,g,idle`), and runs
`check_thresholds.py`. It writes `$SIM/results/summary.md` and exits non-zero when a check fails.

```bash
SIM=/tmp/dex-oss-sim web/scripts/oss-latency-sim/ci.sh
```

`ci.sh` accepts `DELAY`, `SCENARIOS`, `REPEATS` (at least 1), `WEB_REF`, and `BUILD_PROFILE`. Each limit can be overridden:

| Variable | Default | Checks |
| --- | --- | --- |
| `OSS_SIM_COLD_LOAD_MS` | 6000 | (a) page-ready network time and page-ready wall time, each |
| `OSS_SIM_RELOAD_MS` | 3000 | (b), (d), (e) page-ready network time and page-ready wall time, each |
| `OSS_SIM_CLICK_MS` | 3000 | (c), (g), (h) click to page-ready wall time |
| `OSS_SIM_COLD_LIST_DEFINITIONS` | 1 | (a) `ListFlowDefinitions` RPCs |
| `OSS_SIM_COLD_GET_DEFINITIONS` | 55 | (a) `GetFlowDefinitions` RPCs |
| `OSS_SIM_RELOAD_GET_DEFINITIONS` | 2 | (b), (e) `GetFlowDefinitions` RPCs with unchanged revisions |
| `OSS_SIM_CHANGE_GET_DEFINITIONS` | 3 | (d) `GetFlowDefinitions` RPCs after one definition changed |

`OSS_SIM_REQUIRED_SCENARIOS` (default `a,b,c,d,d2,e,g,idle`) lists the scenarios a run must cover.
Only those scenarios are checked, and an unknown scenario name fails. These checks have no override:

- every required scenario was measured, and every step of it recorded its fields;
- every page load has an `/api` response before page-ready, so its network time is not 0;
- every page becomes ready;
- the changed Step shows in (d) and (d2), and `by-type` returns it;
- after the Dex Web restart in (e), the newest change shows, not an older cached revision;
- (d2) shows no full-page `.page-loading` state;
- no scenario calls `GET /api/flow-definitions` or `GET /api/v2/catalog`, the routes that load every
  definition;
- (h) makes no `by-type` request after the first load;
- (idle) and (idle2) make no Flow-definition RPC or storage request.

## Compare versions

```bash
git fetch origin
# Build s3local and server-zd from this checkout (release profile), the base server-zd release,
# the proxies, dexcli, and each Dex Web.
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
| `SIM` | Working directory. The default is `/tmp/dex-oss-sim`. A path inside the repository is rejected unless Git ignores it. |
| `CARGO_TARGET_DIR` | Rust build output. The default is `$SIM/target`. |
| `BUILD_PROFILE` | The Cargo profile of server-zd and s3local. The default is `release`; `ci.sh` uses `dev`. |
| `BASE_SERVER_TAG` | The server-zd release used as `--server base`. The default is `server-zd/v0.1.38`. Empty skips the download. |
| `build.sh <label>=<git-ref>` | Builds `$SIM/bin/dex-web-<label>` from that ref. |
| `measure.py --server base or main` | Selects the base release or server-zd built from this checkout. |
| `--delay` | The fixed delay per storage request. |
| `--port` | The browser proxy port. Each config needs its own port, so the browser starts with a clean origin. |
| `--headed` | Shows the browser window. |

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

Page-ready means that Playwright has seen the page's main list visible. The network time runs to
the last `/api` response that finished before then.

## Outputs

- `$SIM/results/<label>.json`. For each step it records:
  - the page-ready time and the browser wall time;
  - browser `/api` counts;
  - Dex Server RPC counts by method;
  - storage counts by type, including `flowdef`;
  - for scenario d, whether the change shows in the page's DOM text.

  The file also records `stepSeconds`, the wall time of each setup step and scenario.
- `$SIM/logs/<run id>/`. The process logs, one `*-requests.jsonl` per proxy with one JSON line per
  request, and the d2 screenshot.
- `$SIM/logs/run-<label>.log`, from `matrix.sh`. A one-line summary per step.

## Processes, ports, and cleanup

`measure.py` starts every service itself (`simulation_stack.py`) and keeps the process handles. Each
run keeps its state, s3local data, and Dex Web disk cache in `$SIM/runs/<run id>/`. The fixed ports
are listed in `simulation_stack.py`.

- Before it writes anything, a run takes an exclusive lock on `/tmp/dex-oss-sim-ports.lock`
  (`OSS_SIM_PORT_LOCK`). A second run fails at once and leaves the first one untouched.
- A run also refuses to start a service when its port, including `[::1]:9100`, is in use.
- A service is ready when its port opens while the started process is still running.
- Every service runs in its own process group. The run stops a group through its process handle:
  TERM, up to 10 s, then KILL. It never signals a process by PID file.
- When the run ends, fails, or receives SIGINT or SIGTERM, it stops every service and deletes
  `$SIM/runs/<run id>/`. A signal that arrives while a service is being spawned or stopped waits until
  that step ends, so no started service is missed. `ci.sh` and `matrix.sh` forward SIGINT and SIGTERM
  to the current run.
- `build.sh`, `ci.sh`, `matrix.sh`, and `measure.py` run `sim_guard.py` before their first write. It
  rejects a `SIM` that resolves, through symbolic links, to a path in the repository that Git does not
  ignore.

Every run keeps `$SIM/results/` and `$SIM/logs/`. The build output `$SIM/bin`, `$SIM/src`,
`$SIM/data`, and `$SIM/target` stays for the next run. Delete `$SIM` when you are done.
