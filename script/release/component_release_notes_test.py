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

sys.path.insert(0, str(Path(__file__).parent))

from component_release_notes import ReleaseNotesError, build_component_release_notes  # noqa: E402

SCRIPT = Path(__file__).resolve().with_name("component_release_notes.py")
REPOSITORY_ROOT = SCRIPT.parents[2]


class ComponentReleaseNotesTest(unittest.TestCase):
    def test_builds_one_line_link_to_the_exact_version(self) -> None:
        for component, version, anchor in (
            ("go", "1.45.17", "v1-45-17"),
            ("server", "0.1.38", "v0-1-38"),
            ("agents", "0.6.18", "v0-6-18"),
        ):
            with self.subTest(component=component):
                changelog = (REPOSITORY_ROOT / f"docs/reference/{component}/changelog.mdx").read_text(encoding="utf-8")
                self.assertEqual(
                    build_component_release_notes(component, changelog, version),
                    f"Change log: https://docs.superdurable.io/reference/{component}/changelog#{anchor}\n",
                )

    def test_missing_versions_fail(self) -> None:
        for component, version, error in (
            ("go", "1.45.999", r"does not record sdk-go/v1\.45\.999 yet"),
            ("server", "0.9.0", r"has no 0\.9\.0 entry"),
            ("agents", "0.6.999", r"does not record agents/v0\.6\.999 yet"),
        ):
            with self.subTest(component=component):
                changelog = (REPOSITORY_ROOT / f"docs/reference/{component}/changelog.mdx").read_text(encoding="utf-8")
                with self.assertRaisesRegex(ReleaseNotesError, error):
                    build_component_release_notes(component, changelog, version)

    def test_legacy_docs_entries_validate_the_released_line(self) -> None:
        changelog = (
            "## 1.2 {#v1-2}\n\n"
            "Released 2026-10-01 as [sdk-go/v1.2.0](https://example.com/releases/1.2.0); "
            "1.2.1 released 2026-10-02 as [sdk-go/v1.2.1](https://example.com/releases/1.2.1).\n"
        )
        self.assertEqual(
            build_component_release_notes("go", changelog, "1.2.1"),
            "Change log: https://docs.superdurable.io/reference/go/changelog#v1-2-1\n",
        )
        with self.assertRaisesRegex(ReleaseNotesError, r"does not record sdk-go/v1\.2\.2 yet"):
            build_component_release_notes("go", changelog, "1.2.2")


class ComponentReleaseNotesCommandTest(unittest.TestCase):
    def test_agents_command_uses_the_docs_changelog_and_writes_the_file(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "release-notes.md"
            result = self.run_command("agents", "0.6.18", "--repository", "example/dex", "--output", str(output))
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout, "")
            self.assertEqual(
                output.read_text(encoding="utf-8"),
                "Change log: https://docs.superdurable.io/reference/agents/changelog#v0-6-18\n",
            )

    def test_server_command_writes_to_stdout(self) -> None:
        result = self.run_command("server", "0.1.38")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, "Change log: https://docs.superdurable.io/reference/server/changelog#v0-1-38\n")

    def test_command_reports_missing_docs_version(self) -> None:
        result = self.run_command("agents", "0.6.999")
        self.assertEqual(result.returncode, 1)
        self.assertIn("docs/reference/agents/changelog.mdx does not record agents/v0.6.999 yet", result.stderr)
        self.assertEqual(result.stdout, "")

    def run_command(self, *arguments: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            (sys.executable, str(SCRIPT), *arguments),
            cwd=REPOSITORY_ROOT,
            check=False,
            capture_output=True,
            text=True,
        )


if __name__ == "__main__":
    unittest.main()
