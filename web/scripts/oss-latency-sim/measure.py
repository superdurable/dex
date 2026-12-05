#!/usr/bin/env python3

# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""Runs the Dex Web Flow-definition scenarios against one (server, web, delay) config.

Usage:
  measure.py --server base|main --web <label> --delay 40ms --port 18820 --label NAME
             [--scenarios a,b,c,d,d2,e,g,h,idle,idle2] [--repeats 3]

Every config starts from fresh storage, seeds $SIM/data/defs the same way, uses a
fresh Dex Web disk cache, and a new browser origin (the web proxy port). Results go to
$SIM/results/<label>.json. See README.md for the scenarios.
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import time

SIM = os.environ.get("SIM", "/tmp/dex-oss-sim")
STACK = os.path.join(os.path.dirname(os.path.abspath(__file__)), "stack.sh")
RUN = SIM + "/run"
LOGS = SIM + "/logs"
PAGE_ID_FILE = RUN + "/page.id"
WQ_READY = ".wq-list, .wq-list-empty"
FLOWS_READY = ".flow-table"
INBOX_READY = ".ai-list"
DESIGNS_READY = ".flow-rendering-graph"
FIELDS_READY = ".query-field-list"
CHANGED_FLOW_TYPE = "Sim00CustomerSummaryConnectorFlow"
CHANGED_MARKER = "ChangedForScenarioD"
CHANGED2_MARKER = "SecondChangeD2"


def sh(*args, check=True):
    result = subprocess.run(list(args), capture_output=True, text=True)
    if check and result.returncode != 0:
        raise RuntimeError("%s failed: %s %s" % (args, result.stdout[-2000:], result.stderr[-2000:]))
    return result.stdout


def stack(*args):
    out = sh(STACK, *args)
    if out.strip():
        print("  stack %s: %s" % (" ".join(args), out.strip()[:300]))
    return out


def orca(*args, timeout=None):
    command = ["orca", *args, "--json"]
    result = subprocess.run(command, capture_output=True, text=True, timeout=timeout)
    try:
        return json.loads(result.stdout)
    except json.JSONDecodeError:
        return {"ok": False, "raw": result.stdout[-500:] + result.stderr[-500:]}


def page_id(base_url):
    if os.path.exists(PAGE_ID_FILE):
        page = open(PAGE_ID_FILE).read().strip()
        if orca("goto", "--page", page, "--url", "about:blank").get("ok"):
            return page
    created = orca("tab", "create", "--url", "about:blank")
    page = created["result"]["browserPageId"]
    with open(PAGE_ID_FILE, "w") as handle:
        handle.write(page)
    return page


def now_ms():
    return time.time() * 1000


def wait_selector(page, selector, timeout_ms=120000):
    response = orca("wait", "--page", page, "--selector", selector, "--timeout", str(timeout_ms))
    return bool(response.get("ok")), response


def stats():
    return json.loads(sh(STACK, "stats-json"))


def reset():
    sh(STACK, "reset")


def read_jsonl(path, since_ms):
    entries = []
    if not os.path.exists(path):
        return entries
    with open(path) as handle:
        for line in handle:
            line = line.strip()
            if not line:
                continue
            entry = json.loads(line)
            if entry["endMs"] >= since_ms:
                entries.append(entry)
    return entries


def window_timing(t0, t1, kind):
    """Network timing of the browser requests that started in [t0, t1]."""
    entries = [entry for entry in read_jsonl(LOGS + "/web-requests.jsonl", t0) if t0 <= entry["startMs"] <= t1]
    api = [entry for entry in entries if entry["path"].startswith("/api/")]
    pages = [entry for entry in entries if entry["op"].startswith("page") and entry["path"] != "/readyz"]
    start = pages[0]["startMs"] if (kind == "load" and pages) else (api[0]["startMs"] if api else t0)
    last_api_end = max((entry["endMs"] for entry in api), default=None)
    ready_api_end = max((entry["endMs"] for entry in api if entry["endMs"] <= t1), default=None)
    slowest = sorted(api, key=lambda entry: entry["startMs"] - entry["endMs"])[:4]
    return {
        "t0": t0,
        "t1": t1,
        "networkReadyMs": round(ready_api_end - start) if ready_api_end else 0,
        "apiSettledMs": round(last_api_end - start) if last_api_end else 0,
        "apiRequests": ["%s %s?%s %d-%dms" % (entry["method"], entry["path"], entry["query"][:70],
                                              entry["startMs"] - start, entry["endMs"] - start) for entry in api],
        "slowestApi": ["%s %s?%s %dms" % (entry["method"], entry["path"], entry["query"][:60],
                                          entry["endMs"] - entry["startMs"]) for entry in slowest],
    }


def summarize_counts(snapshot):
    storage = snapshot["storage"]
    flowdef = {key.split(":")[1]: value for key, value in storage.items()
               if key.startswith("op:") and key.endswith(":flowdef")}
    return {
        "storageFlowdef": flowdef,
        "storageFlowdefTotal": sum(flowdef.values()),
        "storageTotal": storage.get("total", 0),
        "rpc": {key.replace("rpc /dex.FlowService/", ""): value for key, value in snapshot["rpc"].items()
                if key != "total"},
        "web": {key: value for key, value in snapshot["web"].items() if key.startswith(("GET /api", "POST /api"))},
        "webTotal": snapshot["web"].get("total", 0),
    }


def timed(page, label, action, selector, kind, settle_s=4):
    reset()
    t0 = now_ms()
    action()
    ok, response = wait_selector(page, selector)
    t1 = now_ms()
    time.sleep(settle_s)
    result = {"scenario": label, "ok": ok, "wallReadyMs": round(t1 - t0)}
    if not ok:
        result["waitError"] = response
    result.update(window_timing(t0, t1, kind))
    result.update(summarize_counts(stats()))
    print("  %-14s ok=%s wall=%sms net=%sms flowdef=%s rpc=%s" % (
        label, ok, result["wallReadyMs"], result["networkReadyMs"], result["storageFlowdef"], result["rpc"]))
    return result


def find_ref(page, name, role="link"):
    snapshot = orca("snapshot", "--page", page, "--interactive")
    refs = snapshot.get("result", {}).get("refs", {})
    matches = sorted((int(ref[1:]), ref) for ref, info in refs.items()
                     if info.get("role") == role and info.get("name") == name)
    if not matches:
        raise RuntimeError("no %s named %s" % (role, name))
    return matches[0][1]


def click_ref(page, ref):
    return lambda: orca("click", "--page", page, "--element", ref)


def page_text(page):
    response = orca("exec", "--page", page, "--command", "read")
    return response.get("result", {}).get("content", "")


def start_web(args, cache_dir):
    stack("start-web", args.web, cache_dir)
    time.sleep(1)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--server", required=True)
    parser.add_argument("--web", required=True)
    parser.add_argument("--delay", default="40ms")
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--label", required=True)
    parser.add_argument("--scenarios", default="a,b,c,d,e,g,idle")
    parser.add_argument("--repeats", type=int, default=3)
    args = parser.parse_args()
    scenarios = args.scenarios.split(",")
    cache_dir = "%s/webcache-%s" % (RUN, args.label)
    base_url = "http://127.0.0.1:%d" % args.port
    results = {"config": vars(args), "results": [], "stepSeconds": []}
    out_path = "%s/results/%s.json" % (SIM, args.label)
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    started_at = time.time()
    clock = {"last": started_at, "reported": 0}

    def mark(step):
        current = time.time()
        results["stepSeconds"].append([step, round(current - clock["last"], 1)])
        clock["last"] = current

    def save():
        names = [item["scenario"] for item in results["results"][clock["reported"]:]]
        if names:
            mark("scenario starting with %s (%d measured steps)" % (names[0], len(names)))
            clock["reported"] = len(results["results"])
        results["totalSeconds"] = round(time.time() - started_at, 1)
        with open(out_path, "w") as handle:
            json.dump(results, handle, indent=1)

    print("config %s" % vars(args))
    stack("stop-all")
    shutil.rmtree(cache_dir, ignore_errors=True)
    mark("stop previous stack")
    stack("start-storage", args.delay)
    mark("start s3local and OSS proxy")
    stack("start-server", args.server)
    mark("start server-zd (until gRPC port opens)")
    stack("seed")
    mark("seed 50 Flow types (includes waiting for server readiness)")
    stack("start-webproxy", str(args.port))
    start_web(args, cache_dir)
    time.sleep(3)
    mark("start Dex Web and web proxy (includes 4 s fixed settle)")
    page = page_id(base_url)
    wq_url = base_url + "/v1/work-queue"

    if "a" in scenarios:
        results["results"].append(timed(page, "a-cold", lambda: orca("goto", "--page", page, "--url", wq_url),
                                        WQ_READY, "load", settle_s=6))
        results["cacheFilesAfterA"] = sum(len(files) for _, _, files in os.walk(cache_dir))
        save()
    if "b" in scenarios:
        for index in range(args.repeats):
            results["results"].append(timed(page, "b-reload-%d" % (index + 1),
                                            lambda: orca("reload", "--page", page), WQ_READY, "load"))
        save()
    if "c" in scenarios:
        for index in range(args.repeats):
            orca("goto", "--page", page, "--url", wq_url)
            wait_selector(page, WQ_READY)
            time.sleep(3)
            steps = []
            ref = find_ref(page, "Flows")
            steps.append(timed(page, "c%d-flows" % (index + 1), click_ref(page, ref), FLOWS_READY, "click", 3))
            ref = find_ref(page, "Work Queue")
            steps.append(timed(page, "c%d-wq-transit" % (index + 1), click_ref(page, ref), WQ_READY, "click", 3))
            ref = find_ref(page, "Agents")
            steps.append(timed(page, "c%d-inbox" % (index + 1), click_ref(page, ref), INBOX_READY, "click", 3))
            ref = find_ref(page, "Work Queue")
            steps.append(timed(page, "c%d-wq" % (index + 1), click_ref(page, ref), WQ_READY, "click", 3))
            results["results"].extend(steps)
        save()
    if "d" in scenarios:
        orca("goto", "--page", page, "--url", wq_url + "/" + CHANGED_FLOW_TYPE)
        wait_selector(page, WQ_READY)
        time.sleep(3)
        before = CHANGED_MARKER in page_text(page)
        change = sh(STACK, "change-one").strip()
        result = timed(page, "d-change-reload", lambda: orca("reload", "--page", page), WQ_READY, "load")
        time.sleep(2)
        api = sh("curl", "-s", "%s/api/flow-definitions/by-type?flowType=%s" % (base_url, CHANGED_FLOW_TYPE),
                 check=False)
        result["changeOutcome"] = change[-400:]
        result["markerBeforeChange"] = before
        result["markerInPageAfterReload"] = CHANGED_MARKER in page_text(page)
        result["markerInByTypeApi"] = CHANGED_MARKER in api
        print("  d markers: before=%s page=%s api=%s" % (before, result["markerInPageAfterReload"],
                                                         result["markerInByTypeApi"]))
        results["results"].append(result)
        save()
    if "d2" in scenarios:
        # Change a revision while Work Queue is open, then return to Work Queue in-app; watch for a full-page flash.
        orca("goto", "--page", page, "--url", wq_url + "/" + CHANGED_FLOW_TYPE)
        wait_selector(page, WQ_READY)
        time.sleep(3)
        sh("dexcli", "flow-definition", "upload", SIM + "/data/changed2", "--server", "127.0.0.1:18801", check=False)
        ref = find_ref(page, "Flows")
        orca("click", "--page", page, "--element", ref)
        wait_selector(page, FLOWS_READY)
        time.sleep(2)
        ref = find_ref(page, "Work Queue")
        reset()
        t0 = now_ms()
        orca("click", "--page", page, "--element", ref)
        flash = orca("wait", "--page", page, "--selector", ".page-loading", "--timeout", "3000").get("ok", False)
        during = orca("screenshot", "--page", page) if flash else {}
        flash_text = orca("exec", "--page", page, "--command", "get text .page-loading") if flash else {}
        ok, _ = wait_selector(page, WQ_READY)
        t1 = now_ms()
        time.sleep(4)
        shot = orca("screenshot", "--page", page)
        flash_evidence = {"screenshotDuring": json.dumps(during)[:300], "loadingText": json.dumps(flash_text)[:300],
                          "screenshotAfter": json.dumps(shot)[:300]}
        result = {"scenario": "d2-change-then-navigate", "ok": ok, "wallReadyMs": round(t1 - t0),
                  "fullPageLoadingSeen": bool(flash), "flashEvidence": flash_evidence,
                  "markerInPage": CHANGED2_MARKER in page_text(page)}
        result.update(window_timing(t0, t1, "click"))
        result.update(summarize_counts(stats()))
        print("  d2 flash=%s marker=%s wall=%s web=%s" % (result["fullPageLoadingSeen"], result["markerInPage"],
                                                         result["wallReadyMs"], result["web"]))
        results["results"].append(result)
        save()
    if "e" in scenarios:
        stack("stop-web")
        start_web(args, cache_dir)
        time.sleep(2)
        orca("goto", "--page", page, "--url", "about:blank")
        result = timed(page, "e-web-restart", lambda: orca("goto", "--page", page, "--url", wq_url),
                       WQ_READY, "load", settle_s=6)
        result["cacheFiles"] = sum(len(files) for _, _, files in os.walk(cache_dir))
        result["markerInPage"] = CHANGED_MARKER in page_text(page)
        results["results"].append(result)
        save()
    if "g" in scenarios:
        orca("goto", "--page", page, "--url", wq_url)
        wait_selector(page, WQ_READY)
        time.sleep(3)
        ref = find_ref(page, "Designs")
        results["results"].append(timed(page, "g-designs", click_ref(page, ref), DESIGNS_READY, "click", 4))
        ref = find_ref(page, "Flows")
        results["results"].append(timed(page, "g-flows", click_ref(page, ref), FLOWS_READY, "click", 3))
        ref = find_ref(page, "Fields", role="button")
        results["results"].append(timed(page, "g-fields", click_ref(page, ref), FIELDS_READY, "click", 4))
        save()
    if "h" in scenarios:
        started = subprocess.run([SIM + "/bin/startruns", "127.0.0.1:18801", CHANGED_FLOW_TYPE, "3"],
                                 capture_output=True, text=True)
        print("  h start runs exit=%d %s" % (started.returncode, (started.stdout + started.stderr)[-300:]))
        orca("goto", "--page", page, "--url", wq_url + "/" + CHANGED_FLOW_TYPE)
        wait_selector(page, WQ_READY)
        time.sleep(4)
        steps = []
        refs = orca("snapshot", "--page", page, "--interactive").get("result", {}).get("refs", {})
        rows = sorted((int(ref[1:]), ref) for ref, info in refs.items() if "sim-run" in info.get("name", ""))
        if rows:
            steps.append(timed(page, "h-row", click_ref(page, rows[0][1]), WQ_READY, "click", 3))
        else:
            print("  h: no Work Queue row found")
        ref = find_ref(page, "Flows")
        steps.append(timed(page, "h-flows", click_ref(page, ref), FLOWS_READY, "click", 3))
        ref = find_ref(page, "Work Queue")
        steps.append(timed(page, "h-wq-transit", click_ref(page, ref), WQ_READY, "click", 3))
        ref = find_ref(page, "Agents")
        steps.append(timed(page, "h-inbox", click_ref(page, ref), INBOX_READY, "click", 3))
        ref = find_ref(page, "Work Queue")
        steps.append(timed(page, "h-wq", click_ref(page, ref), WQ_READY, "click", 3))
        by_type = sum(step["web"].get("GET /api/flow-definitions/by-type", 0) for step in steps)
        print("  h: row found=%s by-type requests after first load=%d" % (bool(rows), by_type))
        results["results"].extend(steps)
        results["hRowFound"] = bool(rows)
        results["hByTypeAfterFirstLoad"] = by_type
        save()
    if "idle" in scenarios:
        orca("goto", "--page", page, "--url", wq_url)
        wait_selector(page, WQ_READY)
        time.sleep(5)
        reset()
        time.sleep(60)
        idle = summarize_counts(stats())
        idle["scenario"] = "idle-60s"
        print("  idle-60s flowdef=%s rpc=%s web=%s" % (idle["storageFlowdef"], idle["rpc"], idle["web"]))
        results["results"].append(idle)
        save()
    if "idle2" in scenarios:
        orca("goto", "--page", page, "--url", wq_url)
        wait_selector(page, WQ_READY)
        time.sleep(30)
        reset()
        time.sleep(60)
        idle = summarize_counts(stats())
        idle["scenario"] = "idle2-60s-after-30s"
        print("  idle2 flowdef=%s rpc=%s web=%s" % (idle["storageFlowdef"], idle["rpc"], idle["web"]))
        results["results"].append(idle)
    orca("goto", "--page", page, "--url", "about:blank")
    save()
    print("wrote %s" % out_path)


if __name__ == "__main__":
    sys.exit(main())
