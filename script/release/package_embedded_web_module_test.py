# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""Tests how the embedded Dex Web module chooses its sdk-go requirement and verifies a publication.

Each test uses a fixture git repository and a fake go executable, so it needs no network.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

import check_embedded_web_module  # noqa: E402
import package_embedded_web_module as packaging  # noqa: E402

SDK_GO_PACKAGE = packaging.SDK_GO_MODULE + "/gen/dexpb"
FAKE_GO = """#!/usr/bin/env python3
import json
import os
import sys

arguments = " ".join(sys.argv[1:])
with open(os.environ["FAKE_GO_CALLS"], "a") as calls:
    calls.write(json.dumps({"arguments": arguments, "GOENV": os.environ.get("GOENV"),
                            "GOPROXY": os.environ.get("GOPROXY"), "GOMODCACHE": os.environ.get("GOMODCACHE")}) + "\\n")
with open(os.environ["FAKE_GO_RESPONSES"]) as responses_file:
    responses = json.load(responses_file)
for prefix, response in responses.items():
    if arguments.startswith(prefix):
        sys.stdout.write(response.get("stdout", ""))
        sys.stderr.write(response.get("stderr", ""))
        sys.exit(response.get("exit", 0))
sys.stderr.write("unexpected go " + arguments)
sys.exit(97)
"""


class EmbeddedWebModuleSdkGoTest(unittest.TestCase):
    def setUp(self) -> None:
        temporary_directory = tempfile.TemporaryDirectory(prefix="dex-web-embedded-test-")
        self.addCleanup(temporary_directory.cleanup)
        self.directory = Path(temporary_directory.name)
        self.checkout = self.directory / "checkout"
        remote = self.directory / "remote.git"
        subprocess.run(("git", "init", "--quiet", "--bare", str(remote)), check=True)
        self.checkout.mkdir()
        self.git("init", "--quiet", "-b", "main")
        self.git("config", "user.name", "Release Test")
        self.git("config", "user.email", "release-test@example.com")
        self.git("remote", "add", "origin", str(remote))
        self.write_sdk_go("package dexpb\n")
        self.git("tag", "sdk-go/v1.45.17")
        self.git("push", "--quiet", "origin", "main")
        self.git("fetch", "--quiet", "origin")

        fake_go_directory = self.directory / "bin"
        fake_go_directory.mkdir()
        fake_go = fake_go_directory / "go"
        fake_go.write_text(FAKE_GO)
        fake_go.chmod(0o755)
        self.calls = self.directory / "go-calls.jsonl"
        self.responses = self.directory / "go-responses.json"
        self.set_go_responses({})
        environment = {
            "PATH": f"{fake_go_directory}{os.pathsep}{os.environ['PATH']}",
            "FAKE_GO_CALLS": str(self.calls),
            "FAKE_GO_RESPONSES": str(self.responses),
        }
        for patcher in (
            mock.patch.dict(os.environ, environment),
            mock.patch.object(packaging, "ROOT", self.checkout),
            mock.patch.object(packaging, "go_list_dependencies", return_value=[SDK_GO_PACKAGE]),
            mock.patch.object(packaging, "PROXY_LOOKUP_ATTEMPTS", 2),
            mock.patch.object(packaging, "PROXY_LOOKUP_RETRY_DELAY_SECONDS", 0),
            mock.patch.object(check_embedded_web_module, "PUBLISHED_LOOKUP_ATTEMPTS", 2),
            mock.patch.object(check_embedded_web_module, "PUBLISHED_LOOKUP_RETRY_DELAY_SECONDS", 0),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def git(self, *arguments: str) -> str:
        return subprocess.run(
            ("git", *arguments), cwd=self.checkout, check=True, capture_output=True, text=True
        ).stdout.strip()

    def write_sdk_go(self, text: str) -> str:
        source = self.checkout / "sdk-go/gen/dexpb/dex.pb.go"
        source.parent.mkdir(parents=True, exist_ok=True)
        source.write_text(text)
        self.git("add", ".")
        self.git("commit", "--quiet", "-m", "change sdk-go")
        return self.git("rev-parse", "HEAD")

    def set_go_responses(self, responses: dict[str, dict]) -> None:
        self.responses.write_text(json.dumps(responses))

    def go_calls(self) -> list[dict]:
        if not self.calls.exists():
            return []
        return [json.loads(line) for line in self.calls.read_text().splitlines()]

    def pseudo_version_response(self, commit: str, origin: dict | None) -> dict:
        module = {"Path": packaging.SDK_GO_MODULE, "Version": f"v1.45.18-0.20261202051325-{commit[:12]}"}
        if origin is not None:
            module["Origin"] = origin
        return {f"list -m -json {packaging.SDK_GO_MODULE}@{commit}": {"stdout": json.dumps(module)}}

    def commit_unreleased_sdk_go_on_main(self) -> str:
        commit = self.write_sdk_go("package dexpb\n\nconst Added = 1\n")
        self.git("push", "--quiet", "origin", "main")
        self.git("fetch", "--quiet", "origin")
        return commit

    def test_requires_the_release_when_it_has_every_sdk_go_package_web_uses(self) -> None:
        self.assertEqual(packaging.resolve_sdk_go_version(), "v1.45.17")
        self.assertEqual(self.go_calls(), [])

    def test_refuses_a_commit_not_on_origin_main_before_any_proxy_lookup(self) -> None:
        commit = self.write_sdk_go("package dexpb\n\nconst Unpushed = 1\n")
        with self.assertRaises(packaging.UnreleasedSdkGoError) as raised:
            packaging.resolve_sdk_go_version()
        self.assertIn(f"{commit} is not on origin/main", str(raised.exception))
        self.assertEqual(self.go_calls(), [])

    def test_requires_the_pseudo_version_of_a_commit_on_origin_main(self) -> None:
        commit = self.commit_unreleased_sdk_go_on_main()
        self.set_go_responses(self.pseudo_version_response(commit, {"VCS": "git", "Hash": commit}))
        self.assertEqual(packaging.resolve_sdk_go_version(), f"v1.45.18-0.20261202051325-{commit[:12]}")
        (call,) = self.go_calls()
        self.assertEqual(call["GOENV"], "off")
        self.assertEqual(call["GOPROXY"], packaging.PUBLIC_GO_PROXY)
        self.assertFalse(Path(call["GOMODCACHE"]).exists(), "the lookup's module cache is temporary")

    def test_refuses_a_proxy_answer_without_origin_hash(self) -> None:
        commit = self.commit_unreleased_sdk_go_on_main()
        self.set_go_responses(self.pseudo_version_response(commit, None))
        with self.assertRaises(packaging.PackagingError) as raised:
            packaging.resolve_sdk_go_version()
        self.assertIn(f"Origin.Hash missing; expected Origin.Hash {commit}", str(raised.exception))

    def test_refuses_a_proxy_answer_for_another_commit(self) -> None:
        commit = self.commit_unreleased_sdk_go_on_main()
        other = "0" * 40
        self.set_go_responses(self.pseudo_version_response(commit, {"VCS": "git", "Hash": other}))
        with self.assertRaises(packaging.PackagingError) as raised:
            packaging.resolve_sdk_go_version()
        self.assertIn(f"Origin.Hash {other}; expected Origin.Hash {commit}", str(raised.exception))

    def test_refuses_an_explicit_pseudo_version_of_another_commit(self) -> None:
        commit = self.commit_unreleased_sdk_go_on_main()
        self.set_go_responses(self.pseudo_version_response(commit, {"VCS": "git", "Hash": commit}))
        with self.assertRaises(packaging.PackagingError) as raised:
            packaging.check_sdk_go_compatibility("v1.45.18-0.20261202051325-8927bd8df3bf")
        self.assertIn("is not the checked-out commit's pseudo-version", str(raised.exception))

    def test_reports_the_last_failed_proxy_attempt(self) -> None:
        commit = self.commit_unreleased_sdk_go_on_main()
        self.set_go_responses({"list -m -json": {"exit": 1, "stderr": "proxy says 404 Not Found"}})
        with self.assertRaises(packaging.PackagingError) as raised:
            packaging.resolve_sdk_go_version()
        message = str(raised.exception)
        self.assertIn(f"{packaging.SDK_GO_MODULE}@{commit} failed", message)
        self.assertIn("after 2 attempts; last attempt 2 exited with 1", message)
        self.assertIn("proxy says 404 Not Found", message)
        self.assertEqual(len(self.go_calls()), 2)

    def published_responses(self, go_mod: Path, sdk_go_version: str, sdk_go_download: dict) -> dict:
        requirements = {"Require": [{"Path": packaging.SDK_GO_MODULE, "Version": sdk_go_version}]}
        return {
            f"mod download -json {packaging.EMBEDDED_MODULE}@v1.45.21": {"stdout": json.dumps({"GoMod": str(go_mod)})},
            "mod edit -json": {"stdout": json.dumps(requirements)},
            f"mod download -json {packaging.SDK_GO_MODULE}@{sdk_go_version}": sdk_go_download,
        }

    def test_verifies_the_published_module_and_downloads_its_sdk_go(self) -> None:
        go_mod = self.directory / "published.mod"
        go_mod.write_text("module example\n")
        version = "v1.45.18-0.20261202051325-8927bd8df3bf"
        self.set_go_responses(self.published_responses(go_mod, version, {"stdout": json.dumps({"Zip": "/sdk.zip"})}))
        self.assertEqual(check_embedded_web_module.verify_published_module("1.45.21"), version)
        downloads = [call for call in self.go_calls() if call["arguments"].startswith("mod download")]
        self.assertEqual([call["GOENV"] for call in downloads], ["off", "off"])

    def test_fails_when_the_sdk_go_requirement_does_not_download(self) -> None:
        go_mod = self.directory / "published.mod"
        go_mod.write_text("module example\n")
        version = "v1.45.18-0.20261202051325-8927bd8df3bf"
        failure = {"exit": 1, "stdout": json.dumps({"Error": "unknown revision 8927bd8df3bf"})}
        self.set_go_responses(self.published_responses(go_mod, version, failure))
        with self.assertRaises(packaging.PackagingError) as raised:
            check_embedded_web_module.verify_published_module("1.45.21")
        self.assertIn("unknown revision 8927bd8df3bf", str(raised.exception))


if __name__ == "__main__":
    unittest.main()
