# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""Fails a Java SDK publish whose version another commit or an earlier publish already owns.

Publish Java SDK runs it before it uploads anything. A rerun of an old release run must not publish
its old build over a version that was prepared again on a newer commit:

- the sdk-java/v<version> tag on origin names another commit: the run fails;
- Maven Central already has the version: the run fails. A published version is never uploaded again;
- origin or Maven Central gives no clear answer: the run fails.
"""

from __future__ import annotations

import argparse
import re
import subprocess
import sys
from typing import Callable, Sequence

from component_changelogs import TARGETS as COMPONENT_CHANGELOGS
from server_zd_compatibility import CompatibilityError, RegistryClient

JAVA_TARGET = COMPONENT_CHANGELOGS["java"]
# The Maven version rule of sdk-java-publish.yml.
VERSION = re.compile(r"^[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z]+)*$")
REGISTRY_ATTEMPTS = 3
REGISTRY_RETRY_DELAY_SECONDS = 10.0

GitRunner = Callable[[Sequence[str]], subprocess.CompletedProcess[str]]


class PublishVersionError(Exception):
    """The Java SDK version must not be published from this commit."""


def run_git(arguments: Sequence[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(("git", *arguments), check=False, capture_output=True, text=True)


def origin_tag_commit(tag: str, git: GitRunner) -> str | None:
    """Returns the commit that tag names on origin, peeling an annotated tag, or None when origin has no such tag.

    Raises PublishVersionError when origin cannot be queried.
    """
    result = git(("ls-remote", "--tags", "origin", f"refs/tags/{tag}", f"refs/tags/{tag}^{{}}"))
    if result.returncode != 0:
        raise PublishVersionError(f"cannot read {tag} on origin: {result.stderr.strip()}")
    refs: dict[str, str] = {}
    for line in result.stdout.splitlines():
        object_name, _, ref = line.partition("\t")
        refs[ref] = object_name
    return refs.get(f"refs/tags/{tag}^{{}}") or refs.get(f"refs/tags/{tag}")


def check_java_publish_version(version: str, commit: str, registry: RegistryClient, git: GitRunner = run_git) -> str:
    """Returns why version may be published from commit.

    Raises PublishVersionError when another commit owns the version, Maven Central has it, or a check cannot answer.
    """
    if not VERSION.fullmatch(version):
        raise PublishVersionError(f"not a Maven release version: {version!r}")
    tag = JAVA_TARGET.tag(version)
    tagged_commit = origin_tag_commit(tag, git)
    if tagged_commit is not None and tagged_commit != commit:
        raise PublishVersionError(f"{tag} names {tagged_commit}, not this run's commit {commit}; release the next version")
    try:
        is_published = registry.exists("java", "maven", version, should_wait=False)
    except CompatibilityError as error:
        raise PublishVersionError(f"cannot tell whether Maven Central has {version}: {error}") from error
    if is_published:
        raise PublishVersionError(f"Maven Central already has Java SDK {version}; it is never uploaded again")
    if tagged_commit is None:
        return f"{tag} does not exist yet and Maven Central does not have {version}"
    return f"{tag} names this commit and Maven Central does not have {version}"


def main(arguments: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--version", required=True, help="the Java SDK version to publish")
    parser.add_argument("--commit", required=True, help="the full commit SHA the publish builds")
    options = parser.parse_args(arguments)
    registry = RegistryClient(REGISTRY_ATTEMPTS, REGISTRY_RETRY_DELAY_SECONDS)
    try:
        reason = check_java_publish_version(options.version, options.commit, registry, run_git)
    except PublishVersionError as error:
        print(f"error: {error}", file=sys.stderr)
        return 1
    print(f"publishing Java SDK {options.version}: {reason}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
