# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""Sets the body of a published component release to its docs change-log link."""

from __future__ import annotations

import argparse
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Callable, Sequence

from component_release_notes import (
    COMPONENT_CHANGELOG_TARGETS,
    DEFAULT_REPOSITORY,
    ReleaseNotesError,
    build_component_release_notes,
    component_changelog_path,
)

STABLE_VERSION = re.compile(r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$")
CommandRunner = Callable[[Sequence[str]], str]


def component_release(tag: str) -> tuple[str, str] | None:
    """Returns the component and version that tag releases, or None for a tag of no change-log component."""
    for component, target in COMPONENT_CHANGELOG_TARGETS.items():
        prefix = target.tag_prefix
        if tag.startswith(prefix):
            return component, tag.removeprefix(prefix)
    return None


def is_same_body(current: str, notes: str) -> bool:
    """Returns whether the bodies match, ignoring the line endings and trailing blanks GitHub may change."""
    return current.replace("\r\n", "\n").strip() == notes.strip()


def update_release_notes(tag: str, repository: str, checkout: Path, run_command: CommandRunner) -> str:
    """Returns what happened to the release body of tag; raises ReleaseNotesError when notes cannot be built."""
    release = component_release(tag)
    if release is None:
        return f"{tag} is not a release of a component with a change log; left unchanged"
    component, version = release
    if not STABLE_VERSION.fullmatch(version):
        return f"{tag} is not a stable release; left unchanged"
    changelog = (checkout / component_changelog_path(component)).read_text(encoding="utf-8")
    notes = build_component_release_notes(component, changelog, version)
    current = run_command(("gh", "release", "view", tag, "--repo", repository, "--json", "body", "--jq", ".body"))
    if is_same_body(current, notes):
        return f"{tag} already has the change-log link"
    with tempfile.TemporaryDirectory() as directory:
        notes_path = Path(directory) / "notes.md"
        notes_path.write_text(notes, encoding="utf-8")
        run_command(("gh", "release", "edit", tag, "--repo", repository, "--notes-file", str(notes_path)))
    return f"{tag}: replaced the release body with the change-log link"


def run_command_output(command: Sequence[str]) -> str:
    result = subprocess.run(command, check=False, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if result.returncode != 0:
        raise ReleaseNotesError(f"{' '.join(command[:3])} failed: {result.stderr.strip()}")
    return result.stdout


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("tag", help="Release tag, such as server-zd/v0.1.33 or sdk-go/v1.45.4")
    parser.add_argument("--repository", default=DEFAULT_REPOSITORY, help="GitHub owner/name")
    arguments = parser.parse_args()
    try:
        print(update_release_notes(arguments.tag, arguments.repository, Path.cwd(), run_command_output))
    except (OSError, ReleaseNotesError) as error:
        print(f"::warning::Release notes of {arguments.tag} were not updated: {error}")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
