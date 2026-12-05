#!/usr/bin/env python3

# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""Generate 50 distinct Flow Definition Graph 2.0 documents from the docs examples.

Usage: gen_defs.py <source_dir> <out_dir> [agent_session_template]
The last definition comes from the agent session template, so Dex Web shows the Agent Inbox.
Writes <out_dir>/defs/*.json (50 Flow types), and <out_dir>/changed and <out_dir>/changed2 with
two later versions of the first definition, each with a later generatedAt and a renamed Step.
"""
import copy
import json
import os
import sys

COUNT = 50
AGENT_PLACEHOLDERS = {"<action-permission>": "agents.operate"}


def fill_placeholders(value):
    """Replaces the agent template placeholders that are whole JSON string values."""
    if isinstance(value, dict):
        return {key: fill_placeholders(item) for key, item in value.items()}
    if isinstance(value, list):
        return [fill_placeholders(item) for item in value]
    if isinstance(value, str):
        return AGENT_PLACEHOLDERS.get(value, value)
    return value


def main():
    source_dir, out_dir = sys.argv[1], sys.argv[2]
    sources = []
    for root, _, files in os.walk(source_dir):
        for name in sorted(files):
            if name.endswith(".json"):
                sources.append(os.path.join(root, name))
    sources.sort()
    defs_dir = os.path.join(out_dir, "defs")
    changed_dir = os.path.join(out_dir, "changed")
    os.makedirs(defs_dir, exist_ok=True)
    os.makedirs(changed_dir, exist_ok=True)
    agent_template = sys.argv[3] if len(sys.argv) > 3 else None
    first = None
    for index in range(COUNT):
        is_agent = agent_template is not None and index == COUNT - 1
        with open(agent_template if is_agent else sources[index % len(sources)]) as handle:
            document = json.load(handle)
        if is_agent:
            document = fill_placeholders(document)
        base_name = "AgentSessionFlow" if is_agent else document["flow"]["name"]
        flow_type = "Sim%02d%s" % (index, base_name)
        document["flow"]["name"] = flow_type
        document["generatedAt"] = "2026-12-01T00:00:00Z"
        path = os.path.join(defs_dir, flow_type + ".json")
        with open(path, "w") as handle:
            json.dump(document, handle, indent=1)
        if first is None:
            first = (flow_type, document)
    flow_type, document = first
    changed = copy.deepcopy(document)
    changed["generatedAt"] = "2026-12-02T00:00:00Z"
    for node in changed.get("nodes", []):
        if node.get("kind") == "step":
            node["name"] = node.get("name", "") + "ChangedForScenarioD"
            break
    with open(os.path.join(changed_dir, flow_type + ".json"), "w") as handle:
        json.dump(changed, handle, indent=1)
    # Scenario d2 needs a third version of the same Flow type.
    second = copy.deepcopy(changed)
    second["generatedAt"] = "2026-12-03T00:00:00Z"
    for node in second.get("nodes", []):
        if node.get("kind") == "step":
            node["name"] = node["name"] + "SecondChangeD2"
            break
    os.makedirs(os.path.join(out_dir, "changed2"), exist_ok=True)
    with open(os.path.join(out_dir, "changed2", flow_type + ".json"), "w") as handle:
        json.dump(second, handle, indent=1)
    print("wrote %d definitions; changed %s" % (COUNT, flow_type))


if __name__ == "__main__":
    main()
