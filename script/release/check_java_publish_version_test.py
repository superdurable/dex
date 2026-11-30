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
import unittest
from pathlib import Path
from typing import Mapping, Sequence

sys.path.insert(0, str(Path(__file__).parent))
from check_java_publish_version import PublishVersionError, check_java_publish_version  # noqa: E402
from server_zd_compatibility import RegistryClient  # noqa: E402

RUN_COMMIT = "1" * 40
OTHER_COMMIT = "2" * 40
TAG_OBJECT = "3" * 40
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


def fake_git(stdout: str = "", returncode: int = 0, stderr: str = ""):
    calls: list[tuple[str, ...]] = []

    def git(arguments: Sequence[str]) -> subprocess.CompletedProcess[str]:
        calls.append(tuple(arguments))
        return subprocess.CompletedProcess(arguments, returncode, stdout, stderr)

    return git, calls


class CheckJavaPublishVersionTest(unittest.TestCase):
    def test_an_untagged_unpublished_version_may_publish(self) -> None:
        registry = FakeRegistry(404)
        git, calls = fake_git()

        reason = check_java_publish_version("1.45.3", RUN_COMMIT, registry.client(), git)

        self.assertIn("does not exist yet", reason)
        self.assertEqual(calls, [("ls-remote", "--tags", "origin", f"refs/tags/{TAG}", f"refs/tags/{TAG}^{{}}")])
        self.assertEqual(registry.urls, [POM_URL])

    def test_a_tag_on_this_commit_may_publish(self) -> None:
        git, _ = fake_git(f"{RUN_COMMIT}\trefs/tags/{TAG}\n")

        reason = check_java_publish_version("1.45.3", RUN_COMMIT, FakeRegistry(404).client(), git)

        self.assertIn("names this commit", reason)

    def test_an_annotated_tag_is_compared_by_its_commit(self) -> None:
        git, _ = fake_git(f"{TAG_OBJECT}\trefs/tags/{TAG}\n{RUN_COMMIT}\trefs/tags/{TAG}^{{}}\n")

        check_java_publish_version("1.45.3", RUN_COMMIT, FakeRegistry(404).client(), git)

    def test_a_tag_on_another_commit_fails_before_the_registry_check(self) -> None:
        registry = FakeRegistry(404)
        git, _ = fake_git(f"{OTHER_COMMIT}\trefs/tags/{TAG}\n")

        with self.assertRaisesRegex(PublishVersionError, f"{TAG} names {OTHER_COMMIT}, not this run's commit"):
            check_java_publish_version("1.45.3", RUN_COMMIT, registry.client(), git)

        self.assertEqual(registry.urls, [])

    def test_a_version_on_maven_central_fails(self) -> None:
        git, _ = fake_git()

        with self.assertRaisesRegex(PublishVersionError, "Maven Central already has Java SDK 1.45.3"):
            check_java_publish_version("1.45.3", RUN_COMMIT, FakeRegistry(200).client(), git)

    def test_a_registry_error_fails(self) -> None:
        registry = FakeRegistry(503)
        git, _ = fake_git()

        with self.assertRaisesRegex(PublishVersionError, "cannot tell whether Maven Central has 1.45.3"):
            check_java_publish_version("1.45.3", RUN_COMMIT, registry.client(attempts=2), git)

        self.assertEqual(len(registry.urls), 2)

    def test_an_origin_error_fails(self) -> None:
        git, _ = fake_git(returncode=128, stderr="fatal: could not read from remote repository")

        with self.assertRaisesRegex(PublishVersionError, f"cannot read {TAG} on origin: fatal"):
            check_java_publish_version("1.45.3", RUN_COMMIT, FakeRegistry(404).client(), git)

    def test_an_invalid_version_fails_before_any_request(self) -> None:
        registry = FakeRegistry(404)
        git, calls = fake_git()

        with self.assertRaisesRegex(PublishVersionError, "not a Maven release version"):
            check_java_publish_version("1.45", RUN_COMMIT, registry.client(), git)

        self.assertEqual((registry.urls, calls), ([], []))


if __name__ == "__main__":
    unittest.main()
