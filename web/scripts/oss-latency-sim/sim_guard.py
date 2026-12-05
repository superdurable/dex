#!/usr/bin/env python3

# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""Rejects a SIM working directory inside the repository unless Git ignores it.

Usage: sim_guard.py ; checks $SIM (default /tmp/dex-oss-sim) and exits 1 with a message when it is rejected.
Every entry point runs it before its first write. Paths are compared after resolving symbolic links.
"""
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_SIM = "/tmp/dex-oss-sim"


def sim_directory():
    return os.environ.get("SIM", DEFAULT_SIM)


def rejection_reason(sim):
    """Returns why sim is rejected, or None when it is outside the repository or ignored by Git."""
    top = subprocess.run(["git", "-C", HERE, "rev-parse", "--show-toplevel"],
                         capture_output=True, text=True, check=True).stdout.strip()
    repository = os.path.realpath(top)
    resolved = os.path.realpath(sim)
    if resolved != repository and not resolved.startswith(repository + os.sep):
        return None
    ignored = subprocess.run(["git", "-C", repository, "check-ignore", "-q", resolved]).returncode == 0
    if ignored:
        return None
    return ("SIM=%s resolves to %s, inside the repository and not ignored by Git; "
            "use a path outside it, such as %s" % (sim, resolved, DEFAULT_SIM))


def main():
    reason = rejection_reason(sim_directory())
    if reason:
        print(reason, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
