# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""Rolls back the sdk-java/v<version> release of a failed Java SDK publish, so the next release reuses the version.

Release changed components runs it only after the Java publish job fails:

- Maven Central has the version: nothing changes. The version is published and is never reused;
- Maven Central still answers that it does not have the version after a 20-minute wait for a late
  publication: the GitHub Release and its tag are deleted.
  The change-log section stays on main, and the next release-prep of the same version merges into it;
- Maven Central gives no clear answer: the run fails and keeps the tag, for a release cutter to decide.
"""

from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
import urllib.parse
from pathlib import Path
from typing import Callable, Sequence

from component_changelogs import TARGETS as COMPONENT_CHANGELOGS
from server_zd_compatibility import CompatibilityError, RegistryClient

JAVA_TARGET = COMPONENT_CHANGELOGS["java"]
VERSION = re.compile(r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$")
# The same 20-minute window that verify-compatibility-registries waits for Maven Central.
REGISTRY_ATTEMPTS = 20
REGISTRY_RETRY_DELAY_SECONDS = 60.0

GhRunner = Callable[[Sequence[str]], subprocess.CompletedProcess[str]]


class RollbackError(Exception):
    """The release cannot be rolled back safely."""


def run_gh(arguments: Sequence[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(("gh", *arguments), check=False, capture_output=True, text=True)


def rollback_failed_java_release(
    version: str, repository: str, registry: RegistryClient, gh: GhRunner = run_gh
) -> list[str]:
    """Deletes the release and tag of version unless Maven Central has it.

    Returns the step-summary lines that describe the outcome.
    Raises RollbackError when Maven Central gives no clear answer or a deletion fails; the tag is then kept.
    """
    if not VERSION.fullmatch(version):
        raise RollbackError(f"not a X.Y.Z Java SDK version: {version!r}")
    tag = JAVA_TARGET.tag(version)
    try:
        # A failure after Sonatype accepted the release shows on repo1 only minutes later.
        is_published = registry.exists("java", "maven", version, should_wait=True)
    except CompatibilityError as error:
        raise RollbackError(f"cannot tell whether Maven Central has {version}, so {tag} is kept: {error}") from error
    if is_published:
        return [
            f"Maven Central already has Java SDK {version}, so `{tag}` and its GitHub Release stay.",
            "The version is consumed. Release the next patch version.",
        ]

    release = gh(("api", f"repos/{repository}/releases/tags/{urllib.parse.quote(tag, safe='')}"))
    if release.returncode == 0:
        deleted = gh(("release", "delete", tag, "--repo", repository, "--cleanup-tag", "--yes"))
    elif "HTTP 404" in release.stderr:
        deleted = gh(("api", "--method", "DELETE", f"repos/{repository}/git/refs/tags/{tag}"))
    else:
        raise RollbackError(f"cannot read the GitHub Release of {tag}, so it is kept: {release.stderr.strip()}")
    if deleted.returncode != 0:
        raise RollbackError(f"cannot delete {tag}: {deleted.stderr.strip()}")
    return [
        f"Maven Central does not have Java SDK {version}, so `{tag}` and its GitHub Release were deleted.",
        f"The next release reuses {version}: prepare java --version {version} merges new fragments into its section.",
    ]


def append_summary(lines: Sequence[str]) -> None:
    summary_path = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary_path:
        with Path(summary_path).open("a", encoding="utf-8") as summary:
            summary.write("\n".join(["### Java SDK release rollback", "", *lines]) + "\n")


def main(arguments: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--version", required=True, help="the Java SDK version whose publish failed")
    parser.add_argument("--repository", required=True, help="owner/name of the GitHub repository")
    options = parser.parse_args(arguments)
    registry = RegistryClient(REGISTRY_ATTEMPTS, REGISTRY_RETRY_DELAY_SECONDS)
    try:
        lines = rollback_failed_java_release(options.version, options.repository, registry, run_gh)
    except RollbackError as error:
        append_summary([f"Rollback failed: {error}"])
        print(f"error: {error}", file=sys.stderr)
        return 1
    append_summary(lines)
    print("\n".join(lines))
    return 0


if __name__ == "__main__":
    sys.exit(main())
