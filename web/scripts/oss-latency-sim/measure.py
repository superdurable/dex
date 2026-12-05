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
             [--scenarios a,b,c,d,d2,e,g,h,idle,idle2] [--repeats 3] [--headed]

Every config starts from fresh storage, seeds $SIM/data/defs the same way, uses a
fresh Dex Web disk cache, a new headless Chromium context, and a new browser origin
(the web proxy port). Results go to $SIM/results/<label>.json and logs to $SIM/logs/<run id>/.
The run holds an exclusive lock on its fixed ports for its whole life, starts every service itself,
and keeps its state in $SIM/runs/<run id>/. It stops every service and deletes that directory when it
ends, fails, or receives SIGINT or SIGTERM. See README.md for the scenarios.
Needs the Python `playwright` package and its Chromium.
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import time

from playwright.sync_api import Error as PlaywrightError
from playwright.sync_api import sync_playwright

import sim_guard
from simulation_stack import DeferredSignals, SimulationStack, acquire_port_lock

SIM = sim_guard.sim_directory()
RUN = None
LOGS = None
SERVICES = None
# Marks whether .page-loading appeared since the observer was installed.
PAGE_LOADING_OBSERVER = """() => {
  window.__simPageLoadingSeen = false;
  const check = () => { if (document.querySelector('.page-loading')) window.__simPageLoadingSeen = true; };
  check();
  window.__simPageLoadingObserver = new MutationObserver(check);
  window.__simPageLoadingObserver.observe(document.documentElement, {childList: true, subtree: true});
}"""
WQ_READY = ".wq-list, .wq-list-empty"
FLOWS_READY = ".flow-table"
INBOX_READY = ".ai-list"
DESIGNS_READY = ".flow-rendering-graph"
FIELDS_READY = ".query-field-list"
CHANGED_FLOW_TYPE = "Sim00CustomerSummaryConnectorFlow"
CHANGED_MARKER = "ChangedForScenarioD"
CHANGED2_MARKER = "SecondChangeD2"
VIEWPORT = {"width": 1280, "height": 800}


def sh(*args, check=True):
    result = subprocess.run(list(args), capture_output=True, text=True)
    if check and result.returncode != 0:
        raise RuntimeError("%s failed: %s %s" % (args, result.stdout[-2000:], result.stderr[-2000:]))
    return result.stdout


def now_ms():
    return time.time() * 1000


def goto(page, url):
    page.goto(url, wait_until="domcontentloaded")


def reload(page):
    page.reload(wait_until="domcontentloaded")


def wait_selector(page, selector, timeout_ms=120000):
    try:
        page.wait_for_selector(selector, state="visible", timeout=timeout_ms)
        return True, None
    except PlaywrightError as error:
        return False, str(error)[:500]


def stats():
    return SERVICES.stats()


def reset():
    SERVICES.reset()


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
    # A page load always waits for /api responses, so a load without one is a measurement failure.
    if ready_api_end is not None:
        network_ready = round(ready_api_end - start)
    else:
        network_ready = None if kind == "load" else 0
    return {
        "t0": t0,
        "t1": t1,
        "networkReadyMs": network_ready,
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
    ok, error = wait_selector(page, selector)
    t1 = now_ms()
    time.sleep(settle_s)
    result = {"scenario": label, "ok": ok, "wallReadyMs": round(t1 - t0)}
    if not ok:
        result["waitError"] = error
    result.update(window_timing(t0, t1, kind))
    result.update(summarize_counts(stats()))
    print("  %-14s ok=%s wall=%sms net=%sms flowdef=%s rpc=%s" % (
        label, ok, result["wallReadyMs"], result["networkReadyMs"], result["storageFlowdef"], result["rpc"]))
    return result


def nav_locator(page, name, role="link"):
    locator = page.get_by_role(role, name=name, exact=True)
    if locator.count() == 0:
        raise RuntimeError("no %s named %s" % (role, name))
    return locator.first


def click_nav(page, name, role="link"):
    locator = nav_locator(page, name, role)
    return lambda: locator.click()


def page_text(page):
    """Returns all DOM text, hidden included; Work Queue without runs keeps Step names out of view."""
    try:
        return page.text_content("body") or ""
    except PlaywrightError:
        return ""


def start_web(args, cache_dir):
    SERVICES.start_web(args.web, cache_dir)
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
    parser.add_argument("--headed", action="store_true", help="show the browser window")
    args = parser.parse_args()
    if args.repeats < 1:
        parser.error("--repeats must be at least 1")
    global RUN, LOGS, SERVICES
    reason = sim_guard.rejection_reason(SIM)
    if reason:
        print(reason, file=sys.stderr)
        return 1
    signals = DeferredSignals()
    signals.install()
    # Held until exit, before any write, so a second run fails here and leaves this one untouched.
    port_lock = acquire_port_lock()
    run_id = "%s-%s-%d" % (args.label, time.strftime("%Y%m%d-%H%M%S"), os.getpid())
    RUN = "%s/runs/%s" % (SIM, run_id)
    LOGS = "%s/logs/%s" % (SIM, run_id)
    SERVICES = SimulationStack(SIM, RUN, LOGS, signals, os.environ.get("BUILD_PROFILE", "release"))
    try:
        os.makedirs(RUN)
        os.makedirs(LOGS)
        return measure(args)
    finally:
        with signals.critical():
            SERVICES.stop()
            shutil.rmtree(RUN, ignore_errors=True)
            print("stopped every service; logs are in %s" % LOGS)
            port_lock.close()


def measure(args):
    scenarios = args.scenarios.split(",")
    cache_dir = "%s/webcache-%s" % (RUN, args.label)
    base_url = "http://127.0.0.1:%d" % args.port
    results = {"config": vars(args), "runId": os.path.basename(RUN), "results": [], "stepSeconds": []}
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

    # Replace any earlier result of this label at once, so a failed setup never leaves stale numbers.
    save()
    print("config %s run %s" % (vars(args), RUN))
    SERVICES.start_storage(args.delay)
    mark("start s3local and OSS proxy")
    SERVICES.start_server(args.server)
    mark("start server-zd (until gRPC port opens)")
    seed = SERVICES.upload_definitions(SIM + "/data/defs", "seed.json", attempts=60)
    print("  seed: %d definitions created" % seed.count('"outcome":"CREATED"'))
    mark("seed 50 Flow types (includes waiting for server readiness)")
    SERVICES.start_web_proxy(args.port)
    start_web(args, cache_dir)
    time.sleep(3)
    mark("start Dex Web and web proxy (includes 4 s fixed settle)")

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=not args.headed)
        context = browser.new_context(viewport=VIEWPORT)
        page = context.new_page()
        mark("start the browser")
        try:
            run_scenarios(args, scenarios, page, base_url, cache_dir, results, save)
        finally:
            save()
            context.close()
            browser.close()
    print("wrote %s" % out_path)


def run_scenarios(args, scenarios, page, base_url, cache_dir, results, save):
    wq_url = base_url + "/v1/work-queue"
    if "a" in scenarios:
        results["results"].append(timed(page, "a-cold", lambda: goto(page, wq_url), WQ_READY, "load", settle_s=6))
        results["cacheFilesAfterA"] = sum(len(files) for _, _, files in os.walk(cache_dir))
        save()
    if "b" in scenarios:
        for index in range(args.repeats):
            results["results"].append(timed(page, "b-reload-%d" % (index + 1), lambda: reload(page),
                                            WQ_READY, "load"))
        save()
    if "c" in scenarios:
        for index in range(args.repeats):
            goto(page, wq_url)
            wait_selector(page, WQ_READY)
            time.sleep(3)
            steps = []
            steps.append(timed(page, "c%d-flows" % (index + 1), click_nav(page, "Flows"), FLOWS_READY, "click", 3))
            steps.append(timed(page, "c%d-wq-transit" % (index + 1), click_nav(page, "Work Queue"), WQ_READY,
                               "click", 3))
            steps.append(timed(page, "c%d-inbox" % (index + 1), click_nav(page, "Agents"), INBOX_READY, "click", 3))
            steps.append(timed(page, "c%d-wq" % (index + 1), click_nav(page, "Work Queue"), WQ_READY, "click", 3))
            results["results"].extend(steps)
        save()
    if "d" in scenarios:
        goto(page, wq_url + "/" + CHANGED_FLOW_TYPE)
        wait_selector(page, WQ_READY)
        time.sleep(3)
        before = CHANGED_MARKER in page_text(page)
        change = SERVICES.upload_definitions(SIM + "/data/changed", "change-one.json").strip()
        result = timed(page, "d-change-reload", lambda: reload(page), WQ_READY, "load")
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
        goto(page, wq_url + "/" + CHANGED_FLOW_TYPE)
        wait_selector(page, WQ_READY)
        time.sleep(3)
        SERVICES.upload_definitions(SIM + "/data/changed2", "change-two.json")
        nav_locator(page, "Flows").click()
        wait_selector(page, FLOWS_READY)
        time.sleep(2)
        work_queue = nav_locator(page, "Work Queue")
        page.evaluate(PAGE_LOADING_OBSERVER)
        reset()
        t0 = now_ms()
        work_queue.click()
        ok, _ = wait_selector(page, WQ_READY)
        t1 = now_ms()
        seen = page.evaluate("() => window.__simPageLoadingSeen")
        flash_evidence = {}
        if seen is None:
            # The document was replaced, which is itself a full-page load.
            flash_evidence["documentReplaced"] = True
        flash = seen is not False
        time.sleep(4)
        after_path = LOGS + "/d2-%s-after.png" % args.label
        page.screenshot(path=after_path)
        flash_evidence["screenshotAfter"] = after_path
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
        SERVICES.stop("web")
        start_web(args, cache_dir)
        time.sleep(2)
        goto(page, "about:blank")
        result = timed(page, "e-web-restart", lambda: goto(page, wq_url), WQ_READY, "load", settle_s=6)
        result["cacheFiles"] = sum(len(files) for _, _, files in os.walk(cache_dir))
        # The d2 marker contains the d marker, so check the newest one uploaded.
        latest_marker = CHANGED2_MARKER if "d2" in scenarios else CHANGED_MARKER
        result["latestMarker"] = latest_marker
        result["markerInPage"] = latest_marker in page_text(page)
        results["results"].append(result)
        save()
    if "g" in scenarios:
        goto(page, wq_url)
        wait_selector(page, WQ_READY)
        time.sleep(3)
        results["results"].append(timed(page, "g-designs", click_nav(page, "Designs"), DESIGNS_READY, "click", 4))
        results["results"].append(timed(page, "g-flows", click_nav(page, "Flows"), FLOWS_READY, "click", 3))
        results["results"].append(timed(page, "g-fields", click_nav(page, "Fields", role="button"), FIELDS_READY,
                                        "click", 4))
        save()
    if "h" in scenarios:
        started = subprocess.run([SIM + "/bin/startruns", "127.0.0.1:18801", CHANGED_FLOW_TYPE, "3"],
                                 capture_output=True, text=True)
        print("  h start runs exit=%d %s" % (started.returncode, (started.stdout + started.stderr)[-300:]))
        goto(page, wq_url + "/" + CHANGED_FLOW_TYPE)
        wait_selector(page, WQ_READY)
        time.sleep(4)
        steps = []
        rows = page.get_by_text("sim-run")
        row_found = rows.count() > 0
        if row_found:
            first_row = rows.first
            steps.append(timed(page, "h-row", lambda: first_row.click(), WQ_READY, "click", 3))
        else:
            print("  h: no Work Queue row found")
        steps.append(timed(page, "h-flows", click_nav(page, "Flows"), FLOWS_READY, "click", 3))
        steps.append(timed(page, "h-wq-transit", click_nav(page, "Work Queue"), WQ_READY, "click", 3))
        steps.append(timed(page, "h-inbox", click_nav(page, "Agents"), INBOX_READY, "click", 3))
        steps.append(timed(page, "h-wq", click_nav(page, "Work Queue"), WQ_READY, "click", 3))
        by_type = sum(step["web"].get("GET /api/flow-definitions/by-type", 0) for step in steps)
        print("  h: row found=%s by-type requests after first load=%d" % (row_found, by_type))
        results["results"].extend(steps)
        results["hRowFound"] = row_found
        results["hByTypeAfterFirstLoad"] = by_type
        save()
    if "idle" in scenarios:
        goto(page, wq_url)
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
        goto(page, wq_url)
        wait_selector(page, WQ_READY)
        time.sleep(30)
        reset()
        time.sleep(60)
        idle = summarize_counts(stats())
        idle["scenario"] = "idle2-60s-after-30s"
        print("  idle2 flowdef=%s rpc=%s web=%s" % (idle["storageFlowdef"], idle["rpc"], idle["web"]))
        results["results"].append(idle)
    goto(page, "about:blank")


if __name__ == "__main__":
    sys.exit(main())
