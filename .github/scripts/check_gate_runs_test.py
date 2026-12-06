#!/usr/bin/env python3
# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""Exercise the Check Gate polling step with simulated GitHub API responses."""

import json
import os
import re
import subprocess
import textwrap
import unittest
from pathlib import Path

REPOSITORY_ROOT = Path(__file__).resolve().parents[2]
SERVER_WORKFLOW = "Server ZD CI"


def workflow_run(run_id, conclusion, *, suite=None, name=SERVER_WORKFLOW):
    return {
        "id": run_id,
        "name": name,
        "display_title": f"{name} #{run_id} ({suite})" if suite else "Example pull request",
        "status": "in_progress" if conclusion is None else "completed",
        "conclusion": conclusion,
        "html_url": f"https://example.com/runs/{run_id}",
    }


class CheckGateRunsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        workflow = (REPOSITORY_ROOT / ".github/workflows/check-gate-ci.yml").read_text()
        gate_step = workflow.split("      - name: Wait for required workflows\n", 1)[1]
        environment, gate_script = gate_step.split("        run: |\n", 1)
        cls.path_filters = re.findall(r"^          (FILTER_[A-Z0-9_]+):", environment, re.MULTILINE)
        cls.gate_script = textwrap.dedent(gate_script)

    def check_gate(self, *pages, filters=("FILTER_SERVER_ZD",), needs_db9=False, fast_merge=False):
        environment = {
            **os.environ,
            **dict.fromkeys(self.path_filters, "false"),
            **dict.fromkeys(filters, "true"),
            "EVENT_NAME": "pull_request",
            "HEAD_SHA": "example-sha",
            "REPO": "example/repository",
            "IS_DB9_TESTS": str(needs_db9).lower(),
            "IS_FAST_MERGE": str(fast_merge).lower(),
            "MOCK_RUNS": json.dumps([{"workflow_runs": runs} for runs in pages]),
        }
        mock_commands = """
gh() {
  [[ "$1 $2 $3" == 'api --paginate --slurp' ]] || return 1
  printf '%s\\n' "$MOCK_RUNS"
}
sleep() { exit 42; }
"""
        return subprocess.run(
            ["bash", "-c", mock_commands + self.gate_script],
            cwd=REPOSITORY_ROOT,
            env=environment,
            capture_output=True,
            text=True,
            timeout=10,
        )

    def test_newer_skipped_run_does_not_hide_real_result(self):
        for conclusion, exit_code in (("failure", 1), ("success", 0), (None, 42)):
            with self.subTest(conclusion=conclusion):
                result = self.check_gate([workflow_run(2, "skipped"), workflow_run(1, conclusion)])
                self.assertEqual(result.returncode, exit_code, result.stdout + result.stderr)
                self.assertIn("https://example.com/runs/1", result.stdout)
                self.assertNotIn("https://example.com/runs/2", result.stdout)

    def test_multiple_skipped_runs_do_not_hide_real_run_on_later_page(self):
        result = self.check_gate(
            [workflow_run(4, "skipped"), workflow_run(3, "skipped")],
            [workflow_run(2, "skipped"), workflow_run(1, "success")],
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("https://example.com/runs/1", result.stdout)

    def test_cancelled_or_pending_unrelated_label_does_not_hide_real_result(self):
        for conclusion, exit_code in (("failure", 1), ("success", 0), (None, 42)):
            with self.subTest(conclusion=conclusion):
                result = self.check_gate([
                    workflow_run(3, "cancelled", suite="unrelated label"),
                    workflow_run(2, None, suite="unrelated label"),
                    workflow_run(1, conclusion),
                ])
                self.assertEqual(result.returncode, exit_code, result.stdout + result.stderr)
                self.assertIn("https://example.com/runs/1", result.stdout)

    def test_only_skipped_runs_still_wait_for_the_required_workflow(self):
        result = self.check_gate([workflow_run(1, "skipped")])
        self.assertEqual(result.returncode, 42, result.stdout + result.stderr)
        self.assertIn("PENDING  Server ZD CI (not started)", result.stdout)

    def test_cancelled_real_run_requires_a_newer_real_run(self):
        runs = [workflow_run(2, "cancelled"), workflow_run(1, "success")]
        result = self.check_gate(runs)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("FAILED   Server ZD CI (cancelled)", result.stdout)

        result = self.check_gate([workflow_run(3, "success"), *runs])
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("https://example.com/runs/3", result.stdout)

    def test_db9_label_cannot_override_a_failing_or_running_changes_run(self):
        for conclusion, exit_code in (("failure", 1), (None, 42)):
            with self.subTest(conclusion=conclusion):
                result = self.check_gate([
                    workflow_run(2, "success", suite="db9-tests label"),
                    workflow_run(1, conclusion),
                ], needs_db9=True)
                self.assertEqual(result.returncode, exit_code, result.stdout + result.stderr)

    def test_db9_label_failure_still_blocks_after_changes_pass(self):
        result = self.check_gate([
            workflow_run(3, "cancelled", suite="unrelated label"),
            workflow_run(2, "failure", suite="db9-tests label"),
            workflow_run(1, "success"),
        ], needs_db9=True)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("FAILED   Server ZD CI (failure) https://example.com/runs/2", result.stdout)

    def test_db9_label_waits_for_a_run_unless_changes_already_cover_db9(self):
        result = self.check_gate([workflow_run(1, "success")], needs_db9=True)
        self.assertEqual(result.returncode, 42, result.stdout + result.stderr)

        result = self.check_gate([
            workflow_run(2, "success", suite="changes with db9-tests"),
            workflow_run(1, "cancelled", suite="db9-tests label"),
        ], needs_db9=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_cli_and_blob_cache_are_required_without_fast_merge(self):
        for path_filter, name in (("FILTER_CLI", "Dex CLI CI"), ("FILTER_BLOB_CACHE_GO", "Blob Cache Go CI")):
            with self.subTest(workflow=name):
                result = self.check_gate([workflow_run(1, "failure", name=name)], filters=(path_filter,))
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertIn(f"FAILED   {name} (failure)", result.stdout)

                result = self.check_gate(
                    [workflow_run(2, "success")],
                    filters=(path_filter, "FILTER_SERVER_ZD"),
                    fast_merge=True,
                )
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertIn(f"NOT WAITING {name} (ci:fast-merge)", result.stdout)


if __name__ == "__main__":
    unittest.main()
