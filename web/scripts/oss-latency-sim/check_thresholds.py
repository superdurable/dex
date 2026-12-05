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

One coverage rule: every scenario in OSS_SIM_REQUIRED_SCENARIOS must be measured, and only those
scenarios are checked. An unknown scenario name fails.
"""
import json
import os
import sys

RESULTS = os.path.join(os.environ.get("SIM", "/tmp/dex-oss-sim"), "results")
LOAD_ALL_ENDPOINTS = ("GET /api/flow-definitions", "GET /api/v2/catalog")
FLOW_DEFINITION_RPCS = ("GetFlowDefinitions", "ListFlowDefinitions")
REQUIRED_SCENARIOS = [name for name in os.environ.get(
    "OSS_SIM_REQUIRED_SCENARIOS", "a,b,c,d,d2,e,g,idle").split(",") if name]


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


def expected_steps(scenario, repeats):
    """Returns the (step name, kind) pairs that one scenario must record, or None for an unknown scenario.

    The kind is load, click, change (a click with no time limit), or idle.
    Scenario h also records h-row when it finds a run row; run_checks checks that step when present.
    """
    steps = {
        "a": [("a-cold", "load")],
        "b": [("b-reload-%d" % index, "load") for index in range(1, repeats + 1)],
        "c": [("c%d-%s" % (index, name), "click") for index in range(1, repeats + 1)
              for name in ("flows", "wq-transit", "inbox", "wq")],
        "d": [("d-change-reload", "load")],
        "d2": [("d2-change-then-navigate", "change")],
        "e": [("e-web-restart", "load")],
        "g": [("g-designs", "click"), ("g-flows", "click"), ("g-fields", "click")],
        "h": [("h-flows", "click"), ("h-wq-transit", "click"), ("h-inbox", "click"), ("h-wq", "click")],
        "idle": [("idle-60s", "idle")],
        "idle2": [("idle2-60s-after-30s", "idle")],
    }
    return steps.get(scenario)


class Checker:
    def __init__(self, results):
        self.by_name = {step["scenario"]: step for step in results}
        self.rows = []

    def record(self, check, scenario, measured, expected, passed):
        self.rows.append((check, scenario, measured, expected, passed))

    def at_most(self, check, name, value, maximum):
        passed = isinstance(value, (int, float)) and value <= maximum
        self.record(check, name, value, "<= %s" % maximum, passed)

    def equals(self, check, name, key, expected):
        value = self.by_name[name].get(key)
        self.record(check, name, value, expected, value is expected)

    def failed(self):
        return [row for row in self.rows if not row[4]]

    def markdown(self):
        lines = ["| check | scenario | measured | limit | result |", "| --- | --- | --- | --- | --- |"]
        for check, scenario, measured, expected, passed in self.rows:
            lines.append("| %s | %s | %s | %s | %s |" % (check, scenario, measured, expected,
                                                          "pass" if passed else "**FAIL**"))
        return "\n".join(lines)


def rpc_count(step, name):
    return step.get("rpc", {}).get(name, 0)


def positive_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0


def missing_fields(step, kind):
    if kind == "idle":
        required = ("rpc", "storageFlowdefTotal", "web")
    else:
        required = ("ok", "wallReadyMs", "networkReadyMs", "rpc", "web")
    missing = [field for field in required if step.get(field) is None]
    # Every time the checker compares must be a positive number of milliseconds.
    timed_fields = {"load": ("networkReadyMs", "wallReadyMs"), "click": ("wallReadyMs",),
                    "change": ("wallReadyMs",)}.get(kind, ())
    for field in timed_fields:
        if field not in missing and not positive_number(step.get(field)):
            missing.append("%s (not a positive number: %s)" % (field, step.get(field)))
    return missing


def check_step(checker, name, kind):
    """Checks presence, fields, readiness, and time limits of one step; returns whether it is usable."""
    step = checker.by_name.get(name)
    if step is None:
        checker.record("step measured", name, "missing", "present", False)
        return False
    missing = missing_fields(step, kind)
    checker.record("required fields recorded", name, ", ".join(missing) or "all", "all", not missing)
    if missing:
        return False
    if kind == "idle":
        return True
    checker.record("page became ready", name, step["ok"], True, step["ok"] is True)
    if kind == "load":
        maximum = LIMITS["COLD_LOAD_MS"] if name == "a-cold" else LIMITS["RELOAD_MS"]
        checker.at_most("page-ready network time (ms)", name, step["networkReadyMs"], maximum)
        checker.at_most("page-ready wall time (ms)", name, step["wallReadyMs"], maximum)
    elif kind == "click":
        checker.at_most("click to page-ready wall time (ms)", name, step["wallReadyMs"], LIMITS["CLICK_MS"])
    return True


def check_scenario_metrics(checker, scenario, names):
    """Runs the count and correctness checks of one covered scenario over its usable steps."""
    steps = {name: checker.by_name[name] for name in names}
    for name, step in steps.items():
        calls = sum(step["web"].get(endpoint, 0) for endpoint in LOAD_ALL_ENDPOINTS)
        checker.record("no load-all endpoint calls", name, calls, 0, calls == 0)
    if scenario == "a" and "a-cold" in steps:
        checker.at_most("ListFlowDefinitions RPCs", "a-cold", rpc_count(steps["a-cold"], "ListFlowDefinitions"),
                        LIMITS["COLD_LIST_DEFINITIONS"])
        checker.at_most("GetFlowDefinitions RPCs", "a-cold", rpc_count(steps["a-cold"], "GetFlowDefinitions"),
                        LIMITS["COLD_GET_DEFINITIONS"])
    if scenario in ("b", "e"):
        for name, step in steps.items():
            checker.at_most("GetFlowDefinitions RPCs (unchanged revisions)", name,
                            rpc_count(step, "GetFlowDefinitions"), LIMITS["RELOAD_GET_DEFINITIONS"])
    if scenario == "d" and "d-change-reload" in steps:
        checker.at_most("GetFlowDefinitions RPCs (one changed)", "d-change-reload",
                        rpc_count(steps["d-change-reload"], "GetFlowDefinitions"), LIMITS["CHANGE_GET_DEFINITIONS"])
        checker.equals("changed Step shows after reload", "d-change-reload", "markerInPageAfterReload", True)
        checker.equals("by-type returns the changed definition", "d-change-reload", "markerInByTypeApi", True)
    if scenario == "d2" and "d2-change-then-navigate" in steps:
        checker.equals("second change shows after in-app navigation", "d2-change-then-navigate", "markerInPage", True)
        checker.equals("no full-page loading state", "d2-change-then-navigate", "fullPageLoadingSeen", False)
    if scenario == "e" and "e-web-restart" in steps:
        checker.equals("latest change shows after a Dex Web restart", "e-web-restart", "markerInPage", True)
    if scenario == "h":
        by_type = sum(step["web"].get("GET /api/flow-definitions/by-type", 0) for step in steps.values())
        checker.at_most("by-type requests after the first load", "h", by_type, 0)
    if scenario in ("idle", "idle2"):
        for name, step in steps.items():
            checker.at_most("Flow-definition RPCs while idle", name,
                            sum(rpc_count(step, rpc) for rpc in FLOW_DEFINITION_RPCS), 0)
            checker.at_most("Flow-definition storage requests while idle", name, step["storageFlowdefTotal"], 0)


def run_checks(results, config):
    checker = Checker(results)
    measured = [name for name in config["scenarios"].split(",") if name]
    repeats = config.get("repeats")
    if not isinstance(repeats, int) or isinstance(repeats, bool) or repeats < 1:
        checker.record("repeats at least 1", "config", repeats, ">= 1", False)
        return checker
    for scenario in sorted(set(measured) | set(REQUIRED_SCENARIOS)):
        if expected_steps(scenario, repeats) is None:
            checker.record("known scenario name", scenario, "unknown", "a known scenario", False)
    for scenario in REQUIRED_SCENARIOS:
        steps = expected_steps(scenario, repeats)
        if steps is None:
            continue
        if scenario not in measured:
            checker.record("required scenario covered", scenario, "not covered", "in --scenarios", False)
            continue
        if scenario == "h" and "h-row" in checker.by_name:
            steps = steps + [("h-row", "click")]
        usable = [name for name, kind in steps if check_step(checker, name, kind)]
        check_scenario_metrics(checker, scenario, usable)
    return checker


def main():
    label = sys.argv[1]
    path = "%s/%s.json" % (RESULTS, label)
    if not os.path.exists(path):
        print("No results at %s; the measurement did not start.\n" % path)
        return 1
    with open(path) as handle:
        loaded = json.load(handle)
    config = loaded["config"]
    checker = run_checks(loaded["results"], config)
    failed = checker.failed()
    print("## OSS latency simulation: %s\n" % ("FAILED" if failed else "passed"))
    print("Config: %s per storage request, Dex Web `%s`, server-zd `%s`, measured in %s s.\n" % (
        config["delay"], config["web"], config["server"], loaded.get("totalSeconds")))
    print("Required scenarios: `%s`. Limits: %s\n" % (",".join(REQUIRED_SCENARIOS), ", ".join(
        "`OSS_SIM_%s=%s`" % item for item in LIMITS.items())))
    print(checker.markdown())
    print()
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
