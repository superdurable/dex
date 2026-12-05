#!/usr/bin/env python3

# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""Builds Markdown tables from $SIM/results/*.json.

Usage: report.py <label>... ; prints one table per scenario with one column per label.
Repeated scenarios (b-reload-N, cN-step) report the median of their repeats.
"""
import json
import os
import statistics
import sys

RESULTS = os.path.join(os.environ.get("SIM", "/tmp/dex-oss-sim"), "results")
SCENARIOS = [
    ("a", "a-cold", "(a) Work Queue first load, cold cache"),
    ("b", "b-reload", "(b) Browser reload (median of 3)"),
    ("c-flows", "-flows", "(c1) Work Queue -> Flows click (median of 3)"),
    ("c-wq-transit", "-wq-transit", "(c2) Flows -> Work Queue click (median of 3)"),
    ("c-inbox", "-inbox", "(c3) Work Queue -> Agent Inbox click (median of 3)"),
    ("c-wq", "-wq", "(c4) Agent Inbox -> Work Queue click (median of 3)"),
    ("d", "d-change-reload", "(d) Re-upload one definition, then reload"),
    ("d2", "d2-change-then-navigate", "(d2) Change the open Flow type, then navigate in-app"),
    ("e", "e-web-restart", "(e) Dex Web restart, then load"),
    ("g1", "g-designs", "(g1) Work Queue -> Designs click"),
    ("g2", "g-flows", "(g2) Designs -> Flows click"),
    ("g3", "g-fields", "(g3) Open the Fields panel on Flows"),
    ("idle", "idle-60s", "Idle 60 s on Work Queue (refetch-loop check)"),
]


def matches(result, key, needle):
    name = result["scenario"]
    if key.startswith("c-"):
        return name.startswith("c") and name.endswith(needle) and not (
            needle == "-wq" and name.endswith("-wq-transit"))
    if key == "b":
        return name.startswith("b-reload")
    return name == needle


def median(values):
    values = [value for value in values if value is not None]
    return round(statistics.median(values)) if values else None


def merge_counts(dicts):
    keys = sorted({key for item in dicts for key in item})
    return {key: median([item.get(key, 0) for item in dicts]) for key in keys}


def fmt_counts(counts):
    return ", ".join("%s %s" % (key, value) for key, value in counts.items() if value) or "0"


def cell_rows(group):
    if not group:
        return None
    rows = {}
    if "wallReadyMs" in group[0]:
        rows["ok"] = "yes" if all(item.get("ok") for item in group) else "NO"
        rows["page-ready, network (ms)"] = median([item.get("networkReadyMs") for item in group])
        rows["page-ready, browser wall (ms)"] = median([item.get("wallReadyMs") for item in group])
        rows["all /api settled (ms)"] = median([item.get("apiSettledMs") for item in group])
    rows["browser /api requests"] = fmt_counts(merge_counts([item["web"] for item in group]))
    rows["Dex Server RPCs"] = fmt_counts(merge_counts([item["rpc"] for item in group]))
    rows["storage flowdef ops"] = fmt_counts(merge_counts([item["storageFlowdef"] for item in group]))
    rows["storage flowdef total"] = median([item["storageFlowdefTotal"] for item in group])
    rows["storage total (incl. lease)"] = median([item["storageTotal"] for item in group])
    for extra in ("markerBeforeChange", "markerInPageAfterReload", "markerInByTypeApi", "cacheFiles", "markerInPage",
                  "fullPageLoadingSeen"):
        if extra in group[0]:
            rows[extra] = group[0][extra]
    if group[0].get("slowestApi"):
        rows["slowest /api (first run)"] = "<br>".join(group[0]["slowestApi"][:3])
    return rows


def main():
    labels = sys.argv[1:]
    loaded = {}
    for label in labels:
        with open("%s/%s.json" % (RESULTS, label)) as handle:
            loaded[label] = json.load(handle)
    for key, needle, title in SCENARIOS:
        cells = {label: cell_rows([item for item in loaded[label]["results"] if matches(item, key, needle)])
                 for label in labels}
        present = [label for label in labels if cells[label]]
        if not present:
            continue
        print("### %s\n" % title)
        print("| metric | " + " | ".join(present) + " |")
        print("| --- | " + " | ".join("---" for _ in present) + " |")
        metrics = []
        for label in present:
            for metric in cells[label]:
                if metric not in metrics:
                    metrics.append(metric)
        for metric in metrics:
            print("| %s | %s |" % (metric, " | ".join(str(cells[label].get(metric, "")) for label in present)))
        print()


if __name__ == "__main__":
    main()
