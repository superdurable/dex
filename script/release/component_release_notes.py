# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""Builds a one-line GitHub release body linking to a component's docs change log."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from component_changelogs import (
    DOCS_STYLE,
    RELEASED_MENTION,
    TARGETS as CHANGELOG_TARGETS,
    ChangelogError,
    ChangelogTarget,
    entry_key,
    parse_entry,
    parse_release_sections,
    release_key,
    split_entries,
    version_anchor,
)

DEFAULT_REPOSITORY = "superdurable/dex"
COMPONENT_CHANGELOG_TARGETS = {
    name: target for name, target in CHANGELOG_TARGETS.items() if target.style == DOCS_STYLE
}
DOCS_SITE_URL = "https://docs.superdurable.io"


class ReleaseNotesError(Exception):
    pass


def build_component_release_notes(component: str, changelog_text: str, version: str) -> str:
    """Returns the docs change-log link after verifying the version is recorded."""
    target = COMPONENT_CHANGELOG_TARGETS[component]
    try:
        validate_recorded_release(target, changelog_text, version)
    except ChangelogError as error:
        raise ReleaseNotesError(str(error)) from error
    return f"Change log: {DOCS_SITE_URL}/reference/{target.name}/changelog#{version_anchor(version)}\n"


def validate_recorded_release(target: ChangelogTarget, changelog_text: str, version: str) -> None:
    key = release_key(target, version)
    _, blocks = split_entries(changelog_text)
    block = next((block for block in blocks if entry_key(target, block.splitlines()[0]) == key), None)
    if block is None:
        raise ReleaseNotesError(f"{target.output} has no {key} entry")

    entry = parse_entry(block)
    released_lines = [line for line in entry.preamble if line.startswith("Released ")]
    if target.uses_release_sections and not released_lines:
        if any(release.version == version for release in parse_release_sections(target, block)):
            return
    else:
        if len(released_lines) != 1:
            raise ReleaseNotesError(f"{target.output}: the {key} entry needs exactly one Released line")
        if any(mention.group("tag") == target.tag(version) for mention in RELEASED_MENTION.finditer(released_lines[0])):
            return
    raise ReleaseNotesError(
        f"{target.output} does not record {target.tag(version)} yet. Merge its release-prep pull request first: "
        f"python3 script/release/changelog_fragments.py prepare {target.name} --version {version} --date <YYYY-MM-DD>"
    )


def component_changelog_path(component: str) -> str:
    return COMPONENT_CHANGELOG_TARGETS[component].output


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("component", choices=sorted(COMPONENT_CHANGELOG_TARGETS))
    parser.add_argument("version", help="Component version, such as 1.45.2 or 0.6.0")
    parser.add_argument("--changelog", type=Path, help="Change log to read; defaults to the component's docs change log")
    parser.add_argument("--repository", default=DEFAULT_REPOSITORY, help="GitHub owner/name (accepted for compatibility)")
    parser.add_argument("--output", type=Path, help="Write the release body here instead of stdout")
    arguments = parser.parse_args()

    changelog = arguments.changelog or Path(component_changelog_path(arguments.component))
    try:
        notes = build_component_release_notes(arguments.component, changelog.read_text(encoding="utf-8"), arguments.version)
        if arguments.output:
            arguments.output.write_text(notes, encoding="utf-8")
        else:
            sys.stdout.write(notes)
    except (OSError, ReleaseNotesError) as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
