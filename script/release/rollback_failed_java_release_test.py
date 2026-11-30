# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

from __future__ import annotations

import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Mapping, Sequence
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))
import rollback_failed_java_release as rollback_module  # noqa: E402
from rollback_failed_java_release import RollbackError, rollback_failed_java_release  # noqa: E402
from server_zd_compatibility import RegistryClient  # noqa: E402

REPOSITORY = "example/dex"
TAG = "sdk-java/v1.45.3"
POM_URL = "https://repo1.maven.org/maven2/io/superdurable/dex-sdk/1.45.3/dex-sdk-1.45.3.pom"


class FakeRegistry:
    """Answers registry requests with fixed HTTP statuses and records each URL."""

    def __init__(self, *statuses: int) -> None:
        self.statuses = list(statuses)
        self.urls: list[str] = []

    def fetch(self, url: str, _headers: Mapping[str, str]) -> int:
        self.urls.append(url)
        return self.statuses.pop(0) if len(self.statuses) > 1 else self.statuses[0]

    def client(self, attempts: int = 3) -> RegistryClient:
        return RegistryClient(attempts, 0, fetch=self.fetch)


RELEASE_LOOKUP = ("api", f"repos/{REPOSITORY}/releases/tags/sdk-java%2Fv1.45.3")


class FakeGh:
    """Records gh calls; release_error is the stderr of a failed release lookup."""

    def __init__(self, *, release_error: str = "", delete_error: str = "") -> None:
        self.release_error = release_error
        self.delete_error = delete_error
        self.calls: list[tuple[str, ...]] = []

    def __call__(self, arguments: Sequence[str]) -> subprocess.CompletedProcess[str]:
        self.calls.append(tuple(arguments))
        if tuple(arguments) == RELEASE_LOOKUP:
            return subprocess.CompletedProcess(arguments, 1 if self.release_error else 0, "", self.release_error)
        return subprocess.CompletedProcess(arguments, 1 if self.delete_error else 0, "", self.delete_error)


class RollbackFailedJavaReleaseTest(unittest.TestCase):
    def test_an_unpublished_version_loses_its_release_and_tag_after_the_wait(self) -> None:
        registry = FakeRegistry(404)
        gh = FakeGh()

        lines = rollback_failed_java_release("1.45.3", REPOSITORY, registry.client(attempts=3), gh)

        self.assertEqual(registry.urls, [POM_URL] * 3)
        self.assertEqual(
            gh.calls,
            [RELEASE_LOOKUP, ("release", "delete", TAG, "--repo", REPOSITORY, "--cleanup-tag", "--yes")],
        )
        self.assertIn("were deleted", lines[0])
        self.assertIn("reuses 1.45.3", lines[1])

    def test_a_version_that_appears_during_the_wait_keeps_its_release_and_tag(self) -> None:
        gh = FakeGh()

        lines = rollback_failed_java_release("1.45.3", REPOSITORY, FakeRegistry(404, 404, 200).client(attempts=5), gh)

        self.assertEqual(gh.calls, [])
        self.assertIn("already has Java SDK 1.45.3", lines[0])

    def test_a_tag_without_a_release_is_deleted_by_its_ref(self) -> None:
        gh = FakeGh(release_error="gh: Not Found (HTTP 404)")

        rollback_failed_java_release("1.45.3", REPOSITORY, FakeRegistry(404).client(), gh)

        self.assertEqual(gh.calls[-1], ("api", "--method", "DELETE", f"repos/{REPOSITORY}/git/refs/tags/{TAG}"))

    def test_a_failed_release_lookup_keeps_the_tag(self) -> None:
        gh = FakeGh(release_error="gh: Bad credentials (HTTP 401)")

        with self.assertRaisesRegex(RollbackError, "cannot read the GitHub Release of sdk-java/v1.45.3, so it is kept"):
            rollback_failed_java_release("1.45.3", REPOSITORY, FakeRegistry(404).client(), gh)

        self.assertEqual(gh.calls, [RELEASE_LOOKUP])

    def test_a_version_on_maven_central_keeps_its_release_and_tag(self) -> None:
        gh = FakeGh()

        lines = rollback_failed_java_release("1.45.3", REPOSITORY, FakeRegistry(200).client(), gh)

        self.assertEqual(gh.calls, [])
        self.assertIn("already has Java SDK 1.45.3", lines[0])
        self.assertIn("Release the next patch version", lines[1])

    def test_a_registry_error_fails_and_keeps_the_tag(self) -> None:
        registry = FakeRegistry(503)
        gh = FakeGh()

        with self.assertRaisesRegex(RollbackError, "cannot tell whether Maven Central has 1.45.3, so sdk-java/v1.45.3 is kept"):
            rollback_failed_java_release("1.45.3", REPOSITORY, registry.client(attempts=3), gh)

        self.assertEqual(len(registry.urls), 3)
        self.assertEqual(gh.calls, [])

    def test_a_retried_network_failure_still_gets_an_answer(self) -> None:
        gh = FakeGh()

        rollback_failed_java_release("1.45.3", REPOSITORY, FakeRegistry(0, 200).client(), gh)

        self.assertEqual(gh.calls, [])

    def test_a_failed_deletion_fails_the_rollback(self) -> None:
        gh = FakeGh(delete_error="HTTP 403")

        with self.assertRaisesRegex(RollbackError, "cannot delete sdk-java/v1.45.3: HTTP 403"):
            rollback_failed_java_release("1.45.3", REPOSITORY, FakeRegistry(404).client(), gh)

    def test_an_invalid_version_is_rejected_before_any_request(self) -> None:
        registry = FakeRegistry(404)
        gh = FakeGh()

        with self.assertRaisesRegex(RollbackError, "not a X.Y.Z"):
            rollback_failed_java_release("1.45", REPOSITORY, registry.client(), gh)

        self.assertEqual((registry.urls, gh.calls), ([], []))

    def test_main_reports_a_registry_error_in_the_step_summary_and_fails(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            summary = Path(directory) / "summary.md"
            registry = FakeRegistry(500)
            with (
                mock.patch.dict("os.environ", {"GITHUB_STEP_SUMMARY": str(summary)}),
                mock.patch.object(rollback_module, "RegistryClient", lambda *_: registry.client(1)),
                mock.patch.object(rollback_module, "run_gh", FakeGh()),
                mock.patch("sys.stderr"),
            ):
                status = rollback_module.main(["--version", "1.45.3", "--repository", REPOSITORY])

            self.assertEqual(status, 1)
            text = summary.read_text(encoding="utf-8")
            self.assertIn("### Java SDK release rollback", text)
            self.assertIn("Rollback failed: cannot tell whether Maven Central has 1.45.3", text)


if __name__ == "__main__":
    unittest.main()
