#!/usr/bin/env python3

# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""Checks one measured config against regression limits and prints a Markdown check table.

Usage: check_thresholds.py <label> ; reads $SIM/results/<label>.json and exits 1 when a check fails.
Each limit has a default and an OSS_SIM_* environment override; see README.md.
Count checks are exact and stable. Time checks are loose, because CI runners are noisy.
"""
import json
import os
import sys

RESULTS = os.path.join(os.environ.get("SIM", "/tmp/dex-oss-sim"), "results")
LOAD_ALL_ENDPOINTS = ("GET /api/flow-definitions", "GET /api/v2/catalog")
FLOW_DEFINITION_RPCS = ("GetFlowDefinitions", "ListFlowDefinitions")


def limit(name, default):
    return int(os.environ.get("OSS_SIM_" + name, default))


LIMITS = {
    "COLD_LOAD_MS": limit("COLD_LOAD_MS", 6000),
    "RELOAD_MS": limit("RELOAD_MS", 3000),
    "CLICK_MS": limit("CLICK_MS", 3000),
    "COLD_GET_DEFINITIONS": limit("COLD_GET_DEFINITIONS", 55),
    "COLD_LIST_DEFINITIONS": limit("COLD_LIST_DEFINITIONS", 1),
    "RELOAD_GET_DEFINITIONS": limit("RELOAD_GET_DEFINITIONS", 2),
    "CHANGE_GET_DEFINITIONS": limit("CHANGE_GET_DEFINITIONS", 3),
}


class Checker:
    def __init__(self, results):
        self.results = results
        self.rows = []

    def steps(self, prefix):
        return [item for item in self.results if item["scenario"].startswith(prefix)]

    def record(self, check, scenario, measured, expected, passed):
        self.rows.append((check, scenario, measured, expected, passed))

    def at_most(self, check, prefix, value_of, maximum):
        steps = self.steps(prefix)
        if not steps:
            self.record(check, prefix, "missing", "<= %s" % maximum, False)
        for step in steps:
            value = value_of(step)
            self.record(check, step["scenario"], value, "<= %s" % maximum, value is not None and value <= maximum)

    def is_true(self, check, prefix, key, expected=True):
        steps = self.steps(prefix)
        if not steps:
            self.record(check, prefix, "missing", expected, False)
        for step in steps:
            self.record(check, step["scenario"], step.get(key), expected, step.get(key) is expected)

    def failed(self):
        return [row for row in self.rows if not row[4]]

    def markdown(self):
        lines = ["| check | scenario | measured | limit | result |", "| --- | --- | --- | --- | --- |"]
        for check, scenario, measured, expected, passed in self.rows:
            lines.append("| %s | %s | %s | %s | %s |" % (check, scenario, measured, expected,
                                                          "pass" if passed else "**FAIL**"))
        return "\n".join(lines)


def rpc(name):
    return lambda step: step.get("rpc", {}).get(name, 0)


def run_checks(results):
    checker = Checker(results)
    for step in results:
        if "ok" in step:
            checker.record("page became ready", step["scenario"], step["ok"], True, step["ok"] is True)
    checker.at_most("page-ready network time (ms)", "a-cold", lambda step: step.get("networkReadyMs"),
                    LIMITS["COLD_LOAD_MS"])
    for prefix in ("b-reload", "d-change-reload", "e-web-restart"):
        checker.at_most("page-ready network time (ms)", prefix, lambda step: step.get("networkReadyMs"),
                        LIMITS["RELOAD_MS"])
    for prefix in ("c", "g-"):
        steps = [step for step in checker.steps(prefix) if "wallReadyMs" in step]
        for step in steps:
            checker.record("click to page-ready wall time (ms)", step["scenario"], step["wallReadyMs"],
                           "<= %s" % LIMITS["CLICK_MS"], step["wallReadyMs"] <= LIMITS["CLICK_MS"])
    checker.at_most("ListFlowDefinitions RPCs", "a-cold", rpc("ListFlowDefinitions"),
                    LIMITS["COLD_LIST_DEFINITIONS"])
    checker.at_most("GetFlowDefinitions RPCs", "a-cold", rpc("GetFlowDefinitions"), LIMITS["COLD_GET_DEFINITIONS"])
    for prefix in ("b-reload", "e-web-restart"):
        checker.at_most("GetFlowDefinitions RPCs (unchanged revisions)", prefix, rpc("GetFlowDefinitions"),
                        LIMITS["RELOAD_GET_DEFINITIONS"])
    checker.at_most("GetFlowDefinitions RPCs (one changed)", "d-change-reload", rpc("GetFlowDefinitions"),
                    LIMITS["CHANGE_GET_DEFINITIONS"])
    checker.is_true("changed Step shows after reload", "d-change-reload", "markerInPageAfterReload")
    checker.is_true("by-type returns the changed definition", "d-change-reload", "markerInByTypeApi")
    checker.is_true("latest change shows after a Dex Web restart", "e-web-restart", "markerInPage")
    checker.is_true("second change shows after in-app navigation", "d2-change", "markerInPage")
    checker.is_true("no full-page loading state", "d2-change", "fullPageLoadingSeen", expected=False)
    for step in results:
        calls = sum(step.get("web", {}).get(endpoint, 0) for endpoint in LOAD_ALL_ENDPOINTS)
        if calls:
            checker.record("no load-all endpoint calls", step["scenario"], calls, 0, False)
    load_all_failures = [row for row in checker.rows if row[0] == "no load-all endpoint calls"]
    if not load_all_failures:
        checker.record("no load-all endpoint calls", "all", 0, 0, True)
    checker.at_most("Flow-definition RPCs while idle", "idle",
                    lambda step: sum(step.get("rpc", {}).get(name, 0) for name in FLOW_DEFINITION_RPCS), 0)
    checker.at_most("Flow-definition storage requests while idle", "idle",
                    lambda step: step.get("storageFlowdefTotal"), 0)
    return checker


def main():
    label = sys.argv[1]
    path = "%s/%s.json" % (RESULTS, label)
    if not os.path.exists(path):
        print("No results at %s; the measurement did not start.\n" % path)
        return 1
    with open(path) as handle:
        loaded = json.load(handle)
    checker = run_checks(loaded["results"])
    failed = checker.failed()
    config = loaded["config"]
    print("## OSS latency simulation: %s\n" % ("FAILED" if failed else "passed"))
    print("Config: %s per storage request, Dex Web `%s`, server-zd `%s`, measured in %s s.\n" % (
        config["delay"], config["web"], config["server"], loaded.get("totalSeconds")))
    print("Limits: %s\n" % ", ".join("`OSS_SIM_%s=%s`" % item for item in LIMITS.items()))
    print(checker.markdown())
    print()
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
