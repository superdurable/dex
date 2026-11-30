# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

from __future__ import annotations

import sys
import unittest
from pathlib import Path
from typing import Sequence

sys.path.insert(0, str(Path(__file__).parent))

from component_release_notes import ReleaseNotesError  # noqa: E402
from update_release_notes import component_release, update_release_notes  # noqa: E402

REPOSITORY_ROOT = Path(__file__).parents[2]
REPOSITORY = "superdurable/dex"


class FakeGitHub:
    """Answers GitHub release commands and records each edit."""

    def __init__(self, body: str) -> None:
        self.body = body
        self.edited_notes: list[str] = []

    def run(self, command: Sequence[str]) -> str:
        if tuple(command[:3]) == ("gh", "release", "view"):
            return self.body + "\n"
        if tuple(command[:3]) == ("gh", "release", "edit"):
            self.edited_notes.append(Path(command[command.index("--notes-file") + 1]).read_text(encoding="utf-8"))
            return ""
        raise AssertionError(f"unexpected command {command}")


class UpdateReleaseNotesTest(unittest.TestCase):
    def test_tags_map_to_their_component(self) -> None:
        self.assertEqual(component_release("server-zd/v0.1.32"), ("server", "0.1.32"))
        self.assertEqual(component_release("sdk-go/v1.45.3"), ("go", "1.45.3"))
        self.assertEqual(component_release("sdk-typescript/v1.45.4"), ("typescript", "1.45.4"))
        self.assertEqual(component_release("web/v1.45.5"), ("web", "1.45.5"))
        self.assertEqual(component_release("cli-v1.47.7"), ("cli", "1.47.7"))
        self.assertEqual(component_release("agents/v0.6.11"), ("agents", "0.6.11"))
        self.assertIsNone(component_release("s3local/v0.1.0"))
        self.assertIsNone(component_release("blob-cache-go/v0.1.0"))

    def test_generated_notes_are_replaced(self) -> None:
        github = FakeGitHub("## What's Changed\n* web: a change by @someone")
        message = update_release_notes("server-zd/v0.1.32", REPOSITORY, REPOSITORY_ROOT, github.run)
        self.assertIn("replaced", message)
        self.assertEqual(
            github.edited_notes, ["Change log: https://docs.superdurable.io/reference/server/changelog#v0-1-32\n"]
        )

    def test_matching_notes_are_left_alone(self) -> None:
        github = FakeGitHub("Change log: https://docs.superdurable.io/reference/server/changelog#v0-1-32\r\n")
        message = update_release_notes("server-zd/v0.1.32", REPOSITORY, REPOSITORY_ROOT, github.run)
        self.assertIn("already has", message)
        self.assertEqual(github.edited_notes, [])

    def test_web_notes_use_the_exact_dated_release(self) -> None:
        github = FakeGitHub("")
        update_release_notes("web/v1.45.18", REPOSITORY, REPOSITORY_ROOT, github.run)
        self.assertEqual(
            github.edited_notes, ["Change log: https://docs.superdurable.io/reference/web/changelog#v1-45-18\n"]
        )

    def test_agents_notes_link_the_docs_changelog(self) -> None:
        github = FakeGitHub("")
        update_release_notes("agents/v0.6.18", REPOSITORY, REPOSITORY_ROOT, github.run)
        self.assertEqual(
            github.edited_notes, ["Change log: https://docs.superdurable.io/reference/agents/changelog#v0-6-18\n"]
        )

    def test_other_and_prerelease_tags_are_left_alone(self) -> None:
        github = FakeGitHub("anything")
        self.assertIn("not a release of a component", update_release_notes("s3local/v0.1.0", REPOSITORY, REPOSITORY_ROOT, github.run))
        self.assertIn("not a stable release", update_release_notes("sdk-go/v1.46.0-rc.1", REPOSITORY, REPOSITORY_ROOT, github.run))
        self.assertEqual(github.edited_notes, [])

    def test_unrecorded_version_fails_without_editing(self) -> None:
        github = FakeGitHub("anything")
        with self.assertRaisesRegex(ReleaseNotesError, "has no 0.9.0 entry"):
            update_release_notes("server-zd/v0.9.0", REPOSITORY, REPOSITORY_ROOT, github.run)
        self.assertEqual(github.edited_notes, [])


if __name__ == "__main__":
    unittest.main()
