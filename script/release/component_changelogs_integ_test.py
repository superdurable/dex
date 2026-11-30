# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

from __future__ import annotations

import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


SCRIPT = Path(__file__).with_name("changelog_fragments.py")
DEX_ROOT = SCRIPT.parents[2]
GO_CHANGELOG = "docs/reference/go/changelog.mdx"
JAVA_CHANGELOG = "docs/reference/java/changelog.mdx"
SERVER_CHANGELOG = "docs/reference/server/changelog.mdx"
AGENTS_CHANGELOG = "docs/reference/agents/changelog.mdx"
AGENTS_PACKAGES_CHANGELOG = "agents/CHANGELOG.md"
DOCS_INTRO = "---\nid: changelog\ntitle: Change log\n---\n\n# Change log\n\nUser-visible changes, newest first.\n\n"
INDEX_HEADER = "| Version | Released | Changes | Release |\n| --- | --- | --- | --- |\n"
GO_RELEASED_1_44 = (
    "## 1.44 {#v1-44}\n\n"
    + INDEX_HEADER
    + "| [1.44.0](#v1-44-0) | 2026-11-10 | 1 added | [sdk-go/v1.44.0](https://github.com/superdurable/dex/releases/tag/sdk-go%2Fv1.44.0) |\n\n"
    "### 1.44.0 (2026-11-10) {#v1-44-0}\n\n"
    "**Added**\n\n- **Join** synchronizes branches.\n"
)
GO_LEGACY_1_45 = (
    "## 1.45 {#v1-45}\n\n"
    "Not released yet. The next release, sdk-go/v1.45.0, ships these changes.\n\n"
    "### Fixed\n\n- A legacy fix.\n\n"
)
SERVER_RELEASED_0_1_25 = (
    "## 0.1.25 {#v0-1-25}\n\n"
    "Released 2026-11-09 as [server-zd/v0.1.25](https://github.com/superdurable/dex/releases/tag/server-zd%2Fv0.1.25).\n\n"
    "### Fixed\n\n- A server fix.\n"
)
AGENTS_DOCS = (
    DOCS_INTRO
    + "## Unreleased {#unreleased}\n\nNot released yet. The next agents release ships these changes.\n\n"
    "### Added\n\n- **McpToolSource** follows the conventions.\n\n"
    "## 0.4 {#v0-4}\n\n"
    + INDEX_HEADER
    + "| [0.4.0](#v0-4-0) | 2026-11-10 | 1 added | [agents/v0.4.0](https://github.com/superdurable/dex/releases/tag/agents%2Fv0.4.0) |\n\n"
    "### 0.4.0 (2026-11-10) {#v0-4-0}\n\n"
    "**Added**\n\n- Connector tools.\n"
)
AGENTS_PACKAGES = (
    "# Changelog\n\nAll agents packages share this changelog.\n\n"
    "## Unreleased\n\n### Added\n\n- `McpToolSource` follows the conventions.\n\n### Images\n\n- A media store.\n\n"
    "## 0.4.0 (2026-11-10)\n\n### Connector tools\n\n- Tools.\n"
)
LEGACY_PR_NUMBER = "1500"
NEW_PR_NUMBER = "9000"


def next_release(changelog: str) -> str:
    """Returns the version the newest entry of a real change log releases next: its own key, or the next minor."""
    heading = re.search(r"^## (\d+)\.(\d+)(?:\.(\d+))? \{#v[0-9-]+\}\n\n", changelog, re.M)
    unreleased = re.search(r"^## Unreleased", changelog, re.M)
    if unreleased and (heading is None or unreleased.start() < heading.start()):
        major, minor, _ = (int(part) for part in re.search(r"agents%2Fv(\d+)\.(\d+)\.(\d+)", changelog).groups())
        return f"{major}.{minor + 1}.0"
    major, minor, patch = (int(part) if part else 0 for part in heading.group(1, 2, 3))
    if changelog[heading.end() :].startswith("Not released"):
        return f"{major}.{minor}.{patch}"
    return f"{major}.{minor}.{patch + 1}" if heading.group(3) else f"{major}.{minor + 1}.0"


class ComponentChangelogsIntegrationTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.repository = Path(self.temporary_directory.name) / "dex"
        self.repository.mkdir()
        self.git("init", "-b", "main")
        self.git("config", "user.name", "Release Test")
        self.git("config", "user.email", "release-test@example.com")
        self.write(GO_CHANGELOG, DOCS_INTRO + GO_LEGACY_1_45 + GO_RELEASED_1_44)
        self.write("docs/reference/java/changelog.mdx", DOCS_INTRO + GO_RELEASED_1_44.replace("sdk-go", "sdk-java"))
        self.write(SERVER_CHANGELOG, DOCS_INTRO + SERVER_RELEASED_0_1_25)
        self.write(AGENTS_CHANGELOG, AGENTS_DOCS)
        self.write(AGENTS_PACKAGES_CHANGELOG, AGENTS_PACKAGES)
        self.write("changelog.d/go/.gitkeep", "")
        self.commit("initial")
        # prepare asks origin whether an existing Java section's version is tagged.
        self.origin = Path(self.temporary_directory.name) / "origin.git"
        subprocess.run(("git", "init", "-q", "--bare", str(self.origin)), check=True)
        self.git("remote", "add", "origin", str(self.origin))
        self.body_file = Path(self.temporary_directory.name) / "body.txt"
        self.set_body("## Summary\n")

    def tearDown(self) -> None:
        self.temporary_directory.cleanup()

    def test_new_writes_a_section_skeleton(self) -> None:
        path = self.run_script("new", "go", "--section", "Fixed", "--slug", "join-fix").stdout.strip()
        self.assertRegex(path, r"^changelog\.d/go/join-fix-[0-9a-f]{6}\.md$")
        self.assertEqual(self.read(path), "---\nsection: Fixed\n---\n- \n")
        self.assertIn("takes --section", self.run_script("new", "go", "--bump", "patch", check=False).stderr)

    def test_lint_applies_the_docs_prose_rules_to_docs_targets_only(self) -> None:
        cases = {
            "changelog.d/go/backticks-aaaaaa.md": ("---\nsection: Fixed\n---\n- Fix `Join`.\n", "not inline backticks"),
            "changelog.d/go/braces-aaaaaa.md": ("---\nsection: Fixed\n---\n- Fix {x}.\n", "braces"),
            "changelog.d/go/section-aaaaaa.md": ("---\nsection: Removed\n---\n- Fix.\n", "section must be one of"),
            "changelog.d/go/bump-aaaaaa.md": ("---\nbump: patch\n---\n- Fix.\n", "exactly the front matter key 'section'"),
        }
        for path, (text, message) in cases.items():
            with self.subTest(path=path):
                self.write(path, text)
                result = self.run_script("lint", path, check=False)
                self.assertEqual(result.returncode, 1)
                self.assertIn(message, result.stderr)
        topic = "changelog.d/agents-packages/images-aaaaaa.md"
        self.write(topic, "---\nsection: Images\n---\n- `MediaStore` keeps images.\n")
        self.assertEqual(self.run_script("lint", topic).returncode, 0)

    def test_new_fragment_length_limits_do_not_apply_to_landed_fragments(self) -> None:
        path = "changelog.d/go/long-aaaaaa.md"
        for section, limit in (("Fixed", 300), ("Breaking", 500)):
            with self.subTest(section=section):
                wrapped_bullet = f"---\nsection: {section}\n---\n- {'a' * (limit - 2)}\n  b"
                self.write(path, wrapped_bullet + "\n")
                self.assertEqual(self.run_script("lint", path).returncode, 0)
                self.write(path, wrapped_bullet + "c\n")
                self.assertIn(f"bullet 1 has {limit + 1} characters; limit {limit}", self.run_script("lint", path, check=False).stderr)
        self.commit("land existing long fragment")
        self.assertEqual(self.run_script("lint", path).returncode, 0)
        self.run_script("prepare", "go", "--version", "1.45.0", "--date", "2026-11-12")

    def test_prepare_absorbs_the_legacy_entry_and_keeps_older_entries(self) -> None:
        self.write("changelog.d/go/b-fix-000002.md", "---\nsection: Fixed\n---\n- A fragment fix.\n")
        self.write("changelog.d/go/a-api-000001.md", "---\nsection: Added\n---\n- **Join.Reset** resets a round.\n")

        self.run_script("prepare", "go", "--version", "1.45.0", "--date", "2026-11-12")

        self.assertEqual(
            self.read(GO_CHANGELOG),
            DOCS_INTRO
            + "## 1.45 {#v1-45}\n\n"
            + INDEX_HEADER
            + "| [1.45.0](#v1-45-0) | 2026-11-12 | 1 added, 2 fixed | [sdk-go/v1.45.0](https://github.com/superdurable/dex/releases/tag/sdk-go%2Fv1.45.0) |\n\n"
            "### 1.45.0 (2026-11-12) {#v1-45-0}\n\n"
            "**Added**\n\n- **Join.Reset** resets a round.\n\n"
            "**Fixed**\n\n- A legacy fix.\n- A fragment fix.\n\n"
            + GO_RELEASED_1_44,
        )
        self.assertEqual(sorted(path.name for path in (self.repository / "changelog.d/go").iterdir()), [".gitkeep"])

    def test_prepare_adds_a_patch_section_and_a_repeated_prepare_updates_it(self) -> None:
        self.run_script("prepare", "go", "--version", "1.45.0", "--date", "2026-11-12")
        self.commit("1.45.0")
        self.write("changelog.d/go/patch-000001.md", "---\nsection: Fixed\n---\n- A patch fix.\n")
        self.run_script("prepare", "go", "--version", "1.45.1", "--date", "2026-11-13")
        self.commit("1.45.1")
        self.write("changelog.d/go/late-000002.md", "---\nsection: Changed\n---\n- A late change.\n")
        self.run_script("prepare", "go", "--version", "1.45.1", "--date", "2026-11-13")

        changelog = self.read(GO_CHANGELOG)
        self.assertIn(
            "| [1.45.1](#v1-45-1) | 2026-11-13 | 1 changed, 1 fixed | [sdk-go/v1.45.1](https://github.com/superdurable/dex/releases/tag/sdk-go%2Fv1.45.1) |\n"
            "| [1.45.0](#v1-45-0) | 2026-11-12 | 1 fixed | [sdk-go/v1.45.0](https://github.com/superdurable/dex/releases/tag/sdk-go%2Fv1.45.0) |\n",
            changelog,
        )
        self.assertEqual(changelog.count("### 1.45.1 "), 1)
        self.assertIn(
            "### 1.45.1 (2026-11-13) {#v1-45-1}\n\n**Changed**\n\n- A late change.\n\n**Fixed**\n\n- A patch fix.\n\n"
            "### 1.45.0 (2026-11-12) {#v1-45-0}\n\n**Fixed**\n\n- A legacy fix.\n",
            changelog,
        )
        self.assertEqual(changelog.count("## 1.45 "), 1)
        self.assertTrue(changelog.endswith(GO_RELEASED_1_44))

    def prepare_a_released_section_and_land_a_fragment(self, component: str, *, is_tagged_on_origin: bool) -> None:
        """Prepares component 1.45.0 on 2026-11-12, lands one more fragment, and branches for a release-prep."""
        self.land(f"changelog.d/{component}/fix-000001.md", "---\nsection: Fixed\n---\n- A first fix.\n")
        self.run_script("prepare", component, "--version", "1.45.0", "--date", "2026-11-12")
        self.commit("release-prep 1.45.0")
        # Only origin's tags count; a stale local tag must not block the reuse.
        self.git("tag", f"sdk-{component}/v1.45.0")
        if is_tagged_on_origin:
            self.git("push", "-q", "origin", f"refs/tags/sdk-{component}/v1.45.0")
        self.land(f"changelog.d/{component}/api-000002.md", "---\nsection: Added\n---\n- **Join.Reset** resets a round.\n")
        self.git("switch", "-c", "release-prep/reuse-1.45.0")

    def test_prepare_reuses_an_unpublished_java_version_and_moves_its_date(self) -> None:
        self.prepare_a_released_section_and_land_a_fragment("java", is_tagged_on_origin=False)
        self.run_script("prepare", "java", "--version", "1.45.0", "--date", "2026-12-01")
        self.commit("release-prep reuse 1.45.0")

        changelog = self.read(JAVA_CHANGELOG)
        self.assertEqual(changelog.count("## 1.45 "), 1)
        self.assertEqual(changelog.count("### 1.45.0 "), 1)
        self.assertIn(
            "## 1.45 {#v1-45}\n\n"
            + INDEX_HEADER
            + "| [1.45.0](#v1-45-0) | 2026-12-01 | 1 added, 1 fixed | [sdk-java/v1.45.0](https://github.com/superdurable/dex/releases/tag/sdk-java%2Fv1.45.0) |\n\n"
            "### 1.45.0 (2026-12-01) {#v1-45-0}\n\n"
            "**Added**\n\n- **Join.Reset** resets a round.\n\n"
            "**Fixed**\n\n- A first fix.\n\n",
            changelog,
        )
        self.assertNotIn("2026-11-12", changelog)
        self.assertTrue(changelog.endswith(GO_RELEASED_1_44.replace("sdk-go", "sdk-java")))
        self.assertEqual(sorted(path.name for path in (self.repository / "changelog.d/java").iterdir()), [])
        self.assertEqual(self.run_script("check-ready", "java", "1.45.0").returncode, 0)
        result = self.check_pr(labels="release-prep")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_prepare_and_the_gate_keep_the_date_of_a_tagged_java_version(self) -> None:
        self.prepare_a_released_section_and_land_a_fragment("java", is_tagged_on_origin=True)
        self.run_script("prepare", "java", "--version", "1.45.0", "--date", "2026-12-01")

        changelog = self.read(JAVA_CHANGELOG)
        self.assertIn("### 1.45.0 (2026-11-12) {#v1-45-0}\n\n**Added**\n\n- **Join.Reset** resets a round.\n", changelog)
        self.assertNotIn("2026-12-01", changelog)

        self.write(JAVA_CHANGELOG, changelog.replace("2026-11-12", "2026-12-01"))
        self.commit("hand-moved date")
        result = self.check_pr(labels="release-prep")
        self.assertEqual(result.returncode, 1)
        self.assertIn(f"{JAVA_CHANGELOG} differs from the prepare output", result.stderr)

    def test_prepare_keeps_the_date_of_an_untagged_section_of_another_component(self) -> None:
        self.prepare_a_released_section_and_land_a_fragment("go", is_tagged_on_origin=False)
        self.run_script("prepare", "go", "--version", "1.45.0", "--date", "2026-12-01")

        changelog = self.read(GO_CHANGELOG)
        self.assertIn("### 1.45.0 (2026-11-12) {#v1-45-0}\n\n**Added**\n\n- **Join.Reset** resets a round.\n", changelog)
        self.assertNotIn("2026-12-01", changelog)

    def test_prepare_fails_when_origin_cannot_tell_whether_java_is_tagged(self) -> None:
        self.prepare_a_released_section_and_land_a_fragment("java", is_tagged_on_origin=False)
        self.git("remote", "set-url", "origin", str(Path(self.temporary_directory.name) / "missing.git"))
        before = self.read(JAVA_CHANGELOG)

        result = self.run_script("prepare", "java", "--version", "1.45.0", "--date", "2026-12-01", check=False)

        self.assertEqual(result.returncode, 1)
        self.assertIn("cannot tell whether origin has sdk-java/v1.45.0, which decides whether 1.45.0 is reused", result.stderr)
        self.assertEqual(self.read(JAVA_CHANGELOG), before)

    def test_prepare_preserves_wrapped_and_single_line_patch_bullets(self) -> None:
        self.run_script("prepare", "go", "--version", "1.45.0", "--date", "2026-11-12")
        self.commit("1.45.0")
        self.write(
            "changelog.d/go/wrapped-000001.md",
            "---\nsection: Changed\n---\n- A wrapped change\n  that spans\n  three lines.\n",
        )
        self.write("changelog.d/go/single-000002.md", "---\nsection: Fixed\n---\n- A single fix.\n")
        self.run_script("prepare", "go", "--version", "1.45.1", "--date", "2026-11-13")
        self.commit("1.45.1")
        self.write(
            "changelog.d/go/late-000003.md",
            "---\nsection: Changed\n---\n- A late wrapped\n  change.\n- A late single change.\n",
        )
        self.run_script("prepare", "go", "--version", "1.45.1", "--date", "2026-11-13")

        changelog = self.read(GO_CHANGELOG)
        self.assertIn(
            "**Changed**\n\n"
            "- A wrapped change\n  that spans\n  three lines.\n"
            "- A late wrapped\n  change.\n"
            "- A late single change.\n\n"
            "**Fixed**\n\n- A single fix.\n",
            changelog,
        )
        self.assertIn("| 3 changed, 1 fixed |", changelog)
        self.assertTrue(changelog.endswith(GO_RELEASED_1_44))

    def test_prepare_preserves_sub_bullets_and_fences_and_counts_top_level_bullets(self) -> None:
        self.run_script("prepare", "go", "--version", "1.45.0", "--date", "2026-11-12")
        self.commit("1.45.0")
        self.write(
            "changelog.d/go/nested-000001.md",
            "---\nsection: Changed\n---\n- A parent change\n  over two lines:\n  - child one.\n  - child two.\n",
        )
        self.write(
            "changelog.d/go/fence-000002.md",
            "---\nsection: Changed\n---\n- Use this:\n  ```go\n  x := 1\n  ```\n",
        )
        self.run_script("prepare", "go", "--version", "1.45.1", "--date", "2026-11-13")

        changelog = self.read(GO_CHANGELOG)
        self.assertIn(
            "**Changed**\n\n"
            "- Use this:\n  ```go\n  x := 1\n  ```\n"
            "- A parent change\n  over two lines:\n  - child one.\n  - child two.\n\n",
            changelog,
        )
        self.assertIn("| 2 changed |", changelog)

    def test_prepare_writes_a_new_entry_and_needs_allow_empty_without_changes(self) -> None:
        java = "docs/reference/java/changelog.mdx"
        before = self.read(java)
        result = self.run_script("prepare", "java", "--version", "1.45.0", "--date", "2026-11-12", check=False)
        self.assertEqual(result.returncode, 1)
        self.assertIn("--allow-empty", result.stderr)

        self.run_script("prepare", "java", "--version", "1.45.0", "--date", "2026-11-12", "--allow-empty")

        self.assertEqual(
            self.read(java),
            DOCS_INTRO
            + "## 1.45 {#v1-45}\n\n"
            + INDEX_HEADER
            + "| [1.45.0](#v1-45-0) | 2026-11-12 | no user-visible changes | [sdk-java/v1.45.0](https://github.com/superdurable/dex/releases/tag/sdk-java%2Fv1.45.0) |\n\n"
            "### 1.45.0 (2026-11-12) {#v1-45-0}\n\n"
            "No user-visible changes.\n\n"
            + before[len(DOCS_INTRO) :],
        )

    def test_prepare_rejects_an_older_version_and_a_mismatched_legacy_entry(self) -> None:
        message = "the newest entry is unreleased 1.45, so main ships it as 1.45.0, not 1.44.1. Release 1.45.0 instead"
        result = self.run_script("prepare", "go", "--version", "1.44.1", "--date", "2026-11-12", check=False)
        self.assertEqual(result.returncode, 1)
        self.assertIn(message, result.stderr)
        self.assertIn(message, self.run_script("check-ready", "go", "1.44.1", check=False).stderr)
        self.write("changelog.d/java/fix-000001.md", "---\nsection: Fixed\n---\n- Fix.\n")
        result = self.run_script("prepare", "java", "--version", "1.43.0", "--date", "2026-11-12", check=False)
        self.assertIn("release 1.43.0 is older than the newest entry 1.44", result.stderr)

    def test_a_later_prepare_with_items_drops_the_no_changes_placeholder(self) -> None:
        java = "docs/reference/java/changelog.mdx"
        self.run_script("prepare", "java", "--version", "1.45.0", "--date", "2026-11-12", "--allow-empty")
        self.assertIn("No user-visible changes.", self.read(java))
        self.write("changelog.d/java/late-000001.md", "---\nsection: Fixed\n---\n- A late fix.\n")

        self.run_script("prepare", "java", "--version", "1.45.0", "--date", "2026-11-12")

        self.assertNotIn("No user-visible changes.", self.read(java))
        self.assertIn(
            "### 1.45.0 (2026-11-12) {#v1-45-0}\n\n"
            "**Fixed**\n\n- A late fix.\n\n## 1.44 ",
            self.read(java),
        )

    def test_check_ready_validates_the_index_and_release_section(self) -> None:
        self.run_script("prepare", "go", "--version", "1.45.0", "--date", "2026-11-12")
        prepared = self.read(GO_CHANGELOG)
        url = "https://github.com/superdurable/dex/releases/tag/sdk-go%2Fv1.45.0"
        cases = {
            "unencoded URL": (url, url.replace("%2F", "/"), "release index does not match"),
            "impossible date": ("(2026-11-12)", "(2026-02-30)", "invalid release heading"),
            "wrong tag": ("[sdk-go/v1.45.0]", "[sdk-go-v1.45.0]", "release index does not match"),
            "wrong section anchor": ("{#v1-45-0}", "{#v1-45-2}", "invalid release heading"),
            "wrong count": ("| 1 fixed |", "| 2 fixed |", "release index does not match"),
            "missing heading": ("### 1.45.0 ", "## 1.45.0 ", "needs a dated release section"),
        }
        for name, (old, new, message) in cases.items():
            with self.subTest(name=name):
                self.write(GO_CHANGELOG, prepared.replace(old, new, 1))
                result = self.run_script("check-ready", "go", "1.45.0", check=False)
                self.assertEqual(result.returncode, 1)
                self.assertIn(message, result.stderr)
        self.write(GO_CHANGELOG, prepared)
        self.assertEqual(self.run_script("check-ready", "go", "1.45.0").returncode, 0)

    def test_check_ready_accepts_a_patch_and_rejects_a_bad_release_link(self) -> None:
        self.run_script("prepare", "go", "--version", "1.45.0", "--date", "2026-11-12")
        self.write("changelog.d/go/patch-000001.md", "---\nsection: Fixed\n---\n- A patch fix.\n")
        self.run_script("prepare", "go", "--version", "1.45.1", "--date", "2026-11-13")
        self.assertEqual(self.run_script("check-ready", "go", "1.45.1").returncode, 0)
        self.write(GO_CHANGELOG, self.read(GO_CHANGELOG).replace("sdk-go%2Fv1.45.1", "sdk-go%2Fv1.45.9"))
        self.assertIn("release index does not match", self.run_script("check-ready", "go", "1.45.1", check=False).stderr)

    def test_server_release_workflows_fail_before_building_without_the_entry(self) -> None:
        workflows = {
            "server-zd-binary-release.yml": ("build", ("build", "checksums", "publish", "snapshot-reference")),
            "server-zd-image-release.yml": ("smoke", ("smoke", "manifest")),
        }
        for name, (first_job, later_jobs) in workflows.items():
            with self.subTest(workflow=name):
                workflow = (DEX_ROOT / ".github/workflows" / name).read_text(encoding="utf-8")
                metadata = workflow[workflow.index("  metadata:") : workflow.index(f"\n  {first_job}:")]
                self.assertIn('python3 script/release/changelog_fragments.py check-ready server "${VERSION}"', metadata)
                self.assertIn("must be merged to main before the tag", metadata)
                self.assertIn("exit 1", metadata)
                self.assertNotIn("::warning::", metadata)
                for job in later_jobs:
                    self.assertRegex(workflow, rf"\n  {job}:\n(?:    .*\n)*?    needs: (?:metadata|\[metadata)")
        result = self.run_script("check-ready", "server", "0.1.26", check=False)
        self.assertEqual(result.returncode, 1)
        self.assertIn("prepare server --version 0.1.26", result.stderr)

    def test_server_gets_an_entry_per_release(self) -> None:
        self.write("changelog.d/server/fix-000001.md", "---\nsection: Fixed\n---\n- A new fix.\n")
        self.run_script("prepare", "server", "--version", "0.1.26", "--date", "2026-11-12")
        self.assertEqual(
            self.read(SERVER_CHANGELOG),
            DOCS_INTRO
            + "## 0.1.26 {#v0-1-26}\n\n"
            "Released 2026-11-12 as [server-zd/v0.1.26](https://github.com/superdurable/dex/releases/tag/server-zd%2Fv0.1.26).\n\n"
            "### Fixed\n\n- A new fix.\n\n"
            + SERVER_RELEASED_0_1_25,
        )

    def test_agents_prepares_both_change_logs(self) -> None:
        self.write("changelog.d/agents/fix-000001.md", "---\nsection: Fixed\n---\n- **Session** fix.\n")
        self.write("changelog.d/agents-packages/mcp-000001.md", "---\nsection: Dex MCP conventions\n---\n- `_meta` keys.\n")
        self.write("changelog.d/agents-packages/break-000002.md", "---\nsection: Breaking\n---\n- Renamed `x`.\n")

        self.run_script("prepare", "agents", "--version", "0.5.0", "--date", "2026-11-12")

        docs = self.read(AGENTS_CHANGELOG)
        self.assertIn(
            "## 0.5 {#v0-5}\n\n"
            + INDEX_HEADER
            + "| [0.5.0](#v0-5-0) | 2026-11-12 | 1 added, 1 fixed | [agents/v0.5.0](https://github.com/superdurable/dex/releases/tag/agents%2Fv0.5.0) |\n\n"
            "### 0.5.0 (2026-11-12) {#v0-5-0}\n\n"
            "**Added**\n\n- **McpToolSource** follows the conventions.\n\n**Fixed**\n\n- **Session** fix.\n\n## 0.4 {#v0-4}",
            docs,
        )
        self.assertNotIn("Unreleased", docs)
        self.assertEqual(
            self.read(AGENTS_PACKAGES_CHANGELOG),
            "# Changelog\n\nAll agents packages share this changelog.\n\n"
            "## 0.5.0 (2026-11-12)\n\n### Breaking\n\n- Renamed `x`.\n\n### Dex MCP conventions\n\n- `_meta` keys.\n\n"
            "### Added\n\n- `McpToolSource` follows the conventions.\n\n### Images\n\n- A media store.\n\n"
            "## 0.4.0 (2026-11-10)\n\n### Connector tools\n\n- Tools.\n",
        )

    def test_agents_packages_absorb_a_versioned_unreleased_entry(self) -> None:
        self.write(AGENTS_PACKAGES_CHANGELOG, AGENTS_PACKAGES.replace("## Unreleased\n", "## 0.5.0 (not released yet)\n"))
        result = self.run_script("prepare", "agents", "--version", "0.6.0", "--date", "2026-11-12", check=False)
        self.assertIn("the newest entry is unreleased 0.5.0, so main ships it as 0.5.0, not 0.6.0", result.stderr)

        self.run_script("prepare", "agents", "--version", "0.5.0", "--date", "2026-11-12")

        packages = self.read(AGENTS_PACKAGES_CHANGELOG)
        self.assertIn("## 0.5.0 (2026-11-12)\n\n### Added\n\n- `McpToolSource` follows the conventions.\n", packages)
        self.assertNotIn("not released yet", packages)
        self.assertEqual(self.run_script("check-ready", "agents", "0.5.0").returncode, 0)

    def test_check_ready_needs_a_merged_prepare(self) -> None:
        result = self.run_script("check-ready", "go", "1.45.0", check=False)
        self.assertEqual(result.returncode, 1)
        self.assertIn("the newest entry is still unreleased", result.stderr)
        self.assertIn("prepare go --version 1.45.0 --date <YYYY-MM-DD>", result.stderr)

        self.run_script("prepare", "go", "--version", "1.45.0", "--date", "2026-11-12")
        self.assertEqual(self.run_script("check-ready", "go", "1.45.0").returncode, 0)
        self.write("changelog.d/go/late-000001.md", "---\nsection: Fixed\n---\n- Late.\n")
        self.assertIn("1 fragments are not in", self.run_script("check-ready", "go", "1.45.0", check=False).stderr)
        self.assertIn(
            f"{AGENTS_PACKAGES_CHANGELOG}: the newest entry is still unreleased",
            self.run_script("check-ready", "agents", "0.5.0", check=False).stderr,
        )

    def test_verify_accepts_a_multi_component_prep_including_absorption_and_empty_releases(self) -> None:
        self.land("changelog.d/server/fix-000001.md", "---\nsection: Fixed\n---\n- A new fix.\n")
        self.git("switch", "-c", "release-prep/1.45.0")
        self.run_script("prepare", "go,java", "--version", "1.45.0", "--date", "2026-11-12", "--allow-empty")
        self.run_script("prepare", "server", "--version", "0.1.26", "--date", "2026-11-12")
        self.commit("prepare")

        result = self.check_pr(labels="release-prep")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_verify_rejects_a_tampered_entry_and_a_base_that_gained_a_fragment(self) -> None:
        self.git("switch", "-c", "release-prep/1.45.0")
        self.run_script("prepare", "go", "--version", "1.45.0", "--date", "2026-11-12")
        self.write(GO_CHANGELOG, self.read(GO_CHANGELOG).replace("A legacy fix.", "A reworded fix."))
        self.commit("tampered prepare")
        result = self.check_pr(labels="release-prep")
        self.assertEqual(result.returncode, 1)
        self.assertIn(f"{GO_CHANGELOG} differs from the prepare output", result.stderr)

        self.git("reset", "-q", "--hard", "HEAD~1")
        self.run_script("prepare", "go", "--version", "1.45.0", "--date", "2026-11-12")
        self.commit("prepare")
        self.git("switch", "main")
        self.land("changelog.d/go/late-000001.md", "---\nsection: Fixed\n---\n- Late.\n")
        self.git("switch", "-c", "merge-ref")
        self.git("merge", "--no-ff", "--no-edit", "release-prep/1.45.0")
        result = self.check_pr(base_ref="HEAD^1", labels="release-prep")
        self.assertEqual(result.returncode, 1)
        self.assertIn("go fragments this release does not consume: changelog.d/go/late-000001.md", result.stderr)
        self.assertIn("prepare go --version 1.45.0 --date 2026-11-12", result.stderr)

    def test_component_change_log_edits_need_release_prep_or_a_correction_line(self) -> None:
        self.git("switch", "-c", "edit")
        self.write(GO_CHANGELOG, self.read(GO_CHANGELOG).replace("Old", "Older").replace("synchronizes", "joins"))
        self.commit("edit")
        result = self.check_pr()
        self.assertEqual(result.returncode, 1)
        self.assertIn(f"only a release-prep pull request changes {GO_CHANGELOG}", result.stderr)
        self.assertIn("new go --section <section>", result.stderr)
        self.set_body("changelog: correction: reference snapshot\n")
        self.assertEqual(self.check_pr().returncode, 0)

    def test_grace_allows_only_edits_of_the_unreleased_entry(self) -> None:
        self.git("switch", "-c", "legacy-edit")
        self.write(GO_CHANGELOG, self.read(GO_CHANGELOG).replace("- A legacy fix.\n", "- A legacy fix.\n- Another fix.\n"))
        self.commit("legacy edit")
        self.assertEqual(self.check_pr(pr_number=LEGACY_PR_NUMBER).returncode, 0)
        self.assertEqual(self.check_pr(pr_number="1615").returncode, 0)
        self.assertEqual(self.check_pr(pr_number="1616").returncode, 1)
        self.assertEqual(self.check_pr().returncode, 1)
        self.write("changelog.d/go/pending-000001.md", "---\nsection: Fixed\n---\n- Pending.\n")
        self.commit("pending fragment")
        self.assertIn("only while the target has no fragments", self.check_pr(pr_number=LEGACY_PR_NUMBER).stderr)
        self.git("rm", "-q", "changelog.d/go/pending-000001.md")
        self.commit("drop pending fragment")

        self.write(GO_CHANGELOG, self.read(GO_CHANGELOG).replace("- **Join** synchronizes", "- New.\n- **Join** synchronizes"))
        self.commit("released edit")
        result = self.check_pr(pr_number=LEGACY_PR_NUMBER)
        self.assertEqual(result.returncode, 1)
        self.assertIn("may edit only the newest unreleased entry", result.stderr)

    def test_grace_may_open_an_unreleased_entry_but_not_reopen_a_released_one(self) -> None:
        java = "docs/reference/java/changelog.mdx"
        released = self.read(java)
        self.git("switch", "-c", "open-entry")
        legacy = GO_LEGACY_1_45.replace("sdk-go", "sdk-java")
        self.write(java, DOCS_INTRO + legacy + released[len(DOCS_INTRO) :])
        self.commit("open 1.45")
        self.assertEqual(self.check_pr(pr_number=LEGACY_PR_NUMBER).returncode, 0)

        reopened = legacy.replace("## 1.45 {#v1-45}", "## 1.44 {#v1-44}")
        self.write(java, DOCS_INTRO + reopened + released[len(DOCS_INTRO) :])
        self.commit("reopen 1.44")
        self.assertEqual(self.check_pr(pr_number=LEGACY_PR_NUMBER).returncode, 1)

    def test_grace_never_moves_the_unreleased_key_back(self) -> None:
        self.git("switch", "-c", "move-key")
        legacy = self.read(GO_CHANGELOG)
        cases = {"released": ("1.44", "1-44", 1), "older": ("1.43", "1-43", 1), "newer": ("1.46", "1-46", 0)}
        for name, (key, anchor, returncode) in cases.items():
            with self.subTest(name=name):
                self.write(GO_CHANGELOG, legacy.replace("## 1.45 {#v1-45}", f"## {key} {{#v{anchor}}}", 1))
                self.commit(name)
                self.assertEqual(self.check_pr(pr_number=LEGACY_PR_NUMBER).returncode, returncode)

        self.git("switch", "main")
        self.write(GO_CHANGELOG, legacy.replace("## 1.45 {#v1-45}", "## 1.47 {#v1-47}", 1))
        self.commit("base opens 1.47")
        self.git("switch", "-c", "regress")
        self.write(GO_CHANGELOG, legacy)
        self.commit("back to 1.45")
        self.assertEqual(self.check_pr(pr_number=LEGACY_PR_NUMBER).returncode, 1)

    def test_prepare_accepts_every_current_change_log(self) -> None:
        for component in ("go", "java", "python", "rust", "typescript", "web", "cli", "server", "agents"):
            with self.subTest(component=component):
                output = AGENTS_CHANGELOG if component == "agents" else f"docs/reference/{component}/changelog.mdx"
                outputs = [output, AGENTS_PACKAGES_CHANGELOG] if component == "agents" else [output]
                for path in outputs:
                    self.write(path, (DEX_ROOT / path).read_text(encoding="utf-8"))
                version = next_release(self.read(output))
                before = self.read(output)
                self.run_script("prepare", component, "--version", version, "--date", "2026-11-12", "--allow-empty")
                self.assertEqual(self.run_script("check-ready", component, version).returncode, 0)
                older = before[re.search(r"^## \d", before, re.M).start() :]
                self.assertTrue(self.read(output).endswith(older), output)

    def land(self, path: str, text: str) -> None:
        self.write(path, text)
        self.commit(f"land {path}")

    def check_pr(
        self, base_ref: str = "main", labels: str = "", pr_number: str = NEW_PR_NUMBER
    ) -> subprocess.CompletedProcess[str]:
        return self.run_script(
            "check-pr", "--base-ref", base_ref, "--pr-body-file", str(self.body_file), "--pr-number", pr_number,
            "--labels", labels, check=False,
        )

    def run_script(self, *arguments: str, check: bool = True) -> subprocess.CompletedProcess[str]:
        result = subprocess.run(
            (sys.executable, str(SCRIPT), *arguments),
            cwd=self.repository, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        if check:
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return result

    def set_body(self, body: str) -> None:
        self.body_file.write_text(body, encoding="utf-8")

    def read(self, relative_path: str) -> str:
        return (self.repository / relative_path).read_text(encoding="utf-8")

    def write(self, relative_path: str, content: str) -> None:
        path = self.repository / relative_path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")

    def commit(self, message: str) -> None:
        self.git("add", "-A")
        self.git("commit", "-q", "--allow-empty", "-m", message)

    def git(self, *arguments: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ("git", *arguments), cwd=self.repository, check=True, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE
        )


if __name__ == "__main__":
    unittest.main()
