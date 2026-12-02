# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""Builds the self-contained github.com/superdurable/dex/web/embedded Go module from the web module.

The published module carries copies of the web packages it imports, rewritten under its internal/ directory,
plus the built SPA, and requires sdk-go without replace directives. It requires the newest sdk-go release
reachable from the web release commit when the sdk-go packages web uses are unchanged since it. Otherwise it requires the Go pseudo-version of the web
release commit, which must be on origin/main so that proxy.golang.org can serve it.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
WEB_DIRECTORY = ROOT / "web"
WEB_MODULE = "github.com/superdurable/dex/web"
EMBEDDED_MODULE = WEB_MODULE + "/embedded"
SDK_GO_MODULE = "github.com/superdurable/dex/sdk-go"
WEB_IMPORT_PATTERN = re.compile(r'"github\.com/superdurable/dex/web((?:/[A-Za-z0-9._~-]+)*)"')
STABLE_SDK_GO_TAG_PATTERN = re.compile(r"^sdk-go/v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$")
NOTICE_FILES = ("LICENSE", "LEGACY_NOTICES.md", "LICENSES")
# Go pseudo-versions end in a 14-digit UTC timestamp and a 12-character commit hash prefix.
PSEUDO_VERSION_PATTERN = re.compile(r"^v[0-9]+\.[0-9]+\.[0-9]+-(?:[0-9A-Za-z.-]*\.)?[0-9]{14}-([0-9a-f]{12})$")
PUBLIC_GO_PROXY = "https://proxy.golang.org"
MAIN_BRANCH_REF = "refs/remotes/origin/main"
PUBLIC_GO_CHECKSUM_DATABASE = "sum.golang.org"
PROXY_LOOKUP_ATTEMPTS = 3
PROXY_LOOKUP_TIMEOUT_SECONDS = 300
PROXY_LOOKUP_RETRY_DELAY_SECONDS = 30


class PackagingError(Exception):
    pass


class UnreleasedSdkGoError(PackagingError):
    """The web code needs sdk-go changes that no sdk-go release contains yet."""


def build_module(output: Path, sdk_go_version: str) -> None:
    if output.exists() and any(output.iterdir()):
        raise PackagingError(f"Output directory is not empty: {output}")
    if not (WEB_DIRECTORY / "assets/dist/index.html").is_file():
        raise PackagingError("Build the SPA first: cd web && npm ci && npm run build")
    check_sdk_go_compatibility(sdk_go_version)
    output.mkdir(parents=True, exist_ok=True)
    for package in web_packages():
        copy_package(package, output)
    shutil.copytree(WEB_DIRECTORY / "assets/dist", output / "internal/web/assets/dist")
    for name in NOTICE_FILES:
        source = WEB_DIRECTORY / name
        if source.is_dir():
            shutil.copytree(source, output / name)
        else:
            shutil.copy2(source, output / name)
    write_go_mod(output, sdk_go_version)
    go_environment = isolated_go_environment("-mod=mod")
    run(["go", "mod", "tidy"], output, go_environment)
    run(["go", "build", "./..."], output, go_environment)
    run(["go", "vet", "./..."], output, go_environment)


def newest_sdk_go_version() -> str:
    """Returns the newest stable sdk-go version whose tag the checked-out commit contains."""
    tags = run(["git", "tag", "--merged", "HEAD", "--list", "sdk-go/v*"], ROOT).split()
    versions = [tuple(int(part) for part in match.groups()) for match in map(STABLE_SDK_GO_TAG_PATTERN.match, tags) if match]
    if not versions:
        raise PackagingError("No stable sdk-go/v* tag is reachable from HEAD")
    return "v" + ".".join(str(part) for part in max(versions))


def resolve_sdk_go_version() -> str:
    """Returns the sdk-go version the published module requires.

    It is the newest sdk-go release reachable from HEAD when the sdk-go packages web uses are unchanged since
    that release. Otherwise it
    is the canonical Go pseudo-version of the checked-out commit, as proxy.golang.org reports it. Raises
    UnreleasedSdkGoError when the commit is not on origin/main, and PackagingError when the lookup fails.
    """
    released_version = newest_sdk_go_version()
    try:
        check_sdk_go_compatibility(released_version)
        return released_version
    except UnreleasedSdkGoError:
        return head_sdk_go_pseudo_version()


def head_commit() -> str:
    return run(["git", "rev-parse", "HEAD^{commit}"], ROOT).strip()


def require_head_on_main(commit: str) -> None:
    """Refuses a commit that proxy.golang.org may not serve because origin/main does not contain it."""
    run(["git", "rev-parse", "--verify", "--quiet", MAIN_BRANCH_REF], ROOT)
    result = subprocess.run(["git", "merge-base", "--is-ancestor", commit, MAIN_BRANCH_REF], cwd=ROOT)
    if result.returncode == 1:
        raise UnreleasedSdkGoError(
            f"Web uses sdk-go code that no sdk-go release contains, and {commit} is not on origin/main, so "
            "the module cannot require its sdk-go pseudo-version; release from a commit on main or release sdk-go first"
        )
    if result.returncode != 0:
        raise PackagingError(f"git merge-base --is-ancestor {commit} {MAIN_BRANCH_REF} failed")


def head_sdk_go_pseudo_version() -> str:
    """Asks proxy.golang.org for the sdk-go pseudo-version of HEAD, so Go itself picks the base and timestamp."""
    commit = head_commit()
    require_head_on_main(commit)
    with tempfile.TemporaryDirectory(prefix="dex-sdk-go-pseudo-version-") as directory:
        output = run_go_through_public_proxy(
            ["go", "list", "-m", "-json", f"{SDK_GO_MODULE}@{commit}"], Path(directory),
            PROXY_LOOKUP_ATTEMPTS, PROXY_LOOKUP_TIMEOUT_SECONDS, PROXY_LOOKUP_RETRY_DELAY_SECONDS,
        )
    try:
        module = json.loads(output)
    except json.JSONDecodeError as error:
        raise PackagingError(f"{PUBLIC_GO_PROXY} returned unreadable module information for {commit}: {error}")
    version = module.get("Version", "")
    origin_hash = (module.get("Origin") or {}).get("Hash", "")
    if origin_hash != commit:
        raise PackagingError(
            f"{PUBLIC_GO_PROXY} resolved {SDK_GO_MODULE}@{commit} to {version!r} with Origin.Hash "
            f"{origin_hash or 'missing'}; expected Origin.Hash {commit}"
        )
    match = PSEUDO_VERSION_PATTERN.match(version)
    if not match or not commit.startswith(match.group(1)):
        raise PackagingError(
            f"{PUBLIC_GO_PROXY} resolved {SDK_GO_MODULE}@{commit} to {version!r}, "
            f"which is not a pseudo-version ending in {commit[:12]}"
        )
    return version


def isolated_go_environment(
    flags: str = "", proxy: str = PUBLIC_GO_PROXY, module_cache: Path | None = None,
) -> dict[str, str]:
    """Returns a Go environment that ignores go env files, workspaces, and inherited flags and private-module settings.

    flags replaces GOFLAGS and proxy replaces GOPROXY. module_cache, when set, replaces GOMODCACHE; otherwise the
    inherited GOMODCACHE or Go's default cache applies.
    """
    environment = {
        **os.environ,
        "GOENV": "off",
        "GOWORK": "off",
        "GOFLAGS": flags,
        "GOPROXY": proxy,
        "GOSUMDB": PUBLIC_GO_CHECKSUM_DATABASE,
        "GOPRIVATE": "",
        "GONOPROXY": "",
        "GONOSUMDB": "",
        "GOINSECURE": "",
    }
    if module_cache is not None:
        environment["GOMODCACHE"] = str(module_cache)
    return environment


def temporary_module_cache_environment(directory: Path) -> dict[str, str]:
    """Returns an isolated Go environment whose writable module cache lives under directory."""
    return isolated_go_environment("-mod=mod -modcacherw", module_cache=directory / "module-cache")


def captured_text(output: str | bytes | None) -> str:
    if isinstance(output, bytes):
        return output.decode("utf-8", errors="replace")
    return output or ""


def run_go_through_public_proxy(
    command: list[str], directory: Path, attempts: int, timeout_seconds: float, retry_delay_seconds: float,
) -> str:
    """Runs a go command in directory through proxy.golang.org with a module cache under directory.

    Returns the command's standard output from the first successful attempt. Raises PackagingError with the
    last failed attempt's output when every attempt fails or times out.
    """
    # A directory with no go.mod makes module queries read only the proxy.
    environment = temporary_module_cache_environment(directory)
    last_failure = ""
    for attempt in range(1, attempts + 1):
        try:
            result = subprocess.run(
                command, cwd=directory, env=environment, text=True, capture_output=True, timeout=timeout_seconds,
            )
        except subprocess.TimeoutExpired as timeout:
            output = captured_text(timeout.stdout) + captured_text(timeout.stderr)
            last_failure = f"attempt {attempt} timed out after {timeout_seconds}s:\n{output}".strip()
        else:
            if result.returncode == 0:
                return result.stdout
            last_failure = f"attempt {attempt} exited with {result.returncode}:\n{result.stdout}{result.stderr}".strip()
        print(f"{' '.join(command)}: {last_failure}", file=sys.stderr)
        if attempt < attempts:
            time.sleep(retry_delay_seconds)
    raise PackagingError(
        f"{' '.join(command)} failed through {PUBLIC_GO_PROXY} after {attempts} attempts; last {last_failure}"
    )


def check_sdk_go_compatibility(sdk_go_version: str) -> None:
    """Fails when the web code would compile against sdk-go packages that the required version lacks.

    A pseudo-version must be the one proxy.golang.org reports for HEAD, which holds the sdk-go code web uses.
    """
    if PSEUDO_VERSION_PATTERN.match(sdk_go_version):
        head_pseudo_version = head_sdk_go_pseudo_version()
        if sdk_go_version != head_pseudo_version:
            raise PackagingError(
                f"sdk-go {sdk_go_version} is not the checked-out commit's pseudo-version {head_pseudo_version}"
            )
        return
    tag = "sdk-go/" + sdk_go_version
    run(["git", "rev-parse", "--verify", "--quiet", tag + "^{commit}"], ROOT)
    sdk_go_directories = sorted({
        "sdk-go/" + package.removeprefix(SDK_GO_MODULE + "/")
        for package in go_list_dependencies() if package.startswith(SDK_GO_MODULE + "/")
    })
    changed = run(["git", "diff", "--name-only", tag, "--", *sdk_go_directories], ROOT).strip()
    if changed:
        raise UnreleasedSdkGoError(f"Web uses sdk-go code that {tag} does not contain; release sdk-go first:\n{changed}")


def web_packages() -> list[dict]:
    packages = []
    for package in go_list_dependencies():
        if package == WEB_MODULE or package.startswith(WEB_MODULE + "/"):
            listed = json.loads(run(["go", "list", "-json", package], WEB_DIRECTORY, isolated_go_environment()))
            packages.append(listed)
    return packages


def go_list_dependencies() -> list[str]:
    output = run(
        ["go", "list", "-deps", "-f", "{{if not .Standard}}{{.ImportPath}}{{end}}", "./embedded"],
        WEB_DIRECTORY,
        isolated_go_environment(),
    )
    return [line for line in output.splitlines() if line]


def published_directory(import_path: str) -> str:
    if import_path == EMBEDDED_MODULE:
        return "."
    return "internal/web" + import_path.removeprefix(WEB_MODULE)


def published_import_path(match: re.Match[str]) -> str:
    import_path = WEB_MODULE + match.group(1)
    if import_path == EMBEDDED_MODULE:
        return f'"{EMBEDDED_MODULE}"'
    return f'"{EMBEDDED_MODULE}/{published_directory(import_path)}"'


def copy_package(package: dict, output: Path) -> None:
    source = Path(package["Dir"])
    destination = output / published_directory(package["ImportPath"])
    destination.mkdir(parents=True, exist_ok=True)
    # Every non-test Go file keeps files for other operating systems and build tags.
    for file in sorted(source.glob("*.go")):
        if file.name.endswith("_test.go"):
            continue
        text = WEB_IMPORT_PATTERN.sub(published_import_path, file.read_text())
        (destination / file.name).write_text(text)


def write_go_mod(output: Path, sdk_go_version: str) -> None:
    web_go_mod = json.loads(run(["go", "mod", "edit", "-json"], WEB_DIRECTORY, isolated_go_environment()))
    lines = [f"module {EMBEDDED_MODULE}", "", f"go {web_go_mod['Go']}", "", "require ("]
    for requirement in web_go_mod.get("Require") or []:
        version = sdk_go_version if requirement["Path"] == SDK_GO_MODULE else requirement["Version"]
        lines.append(f"\t{requirement['Path']} {version}")
    lines.append(")")
    (output / "go.mod").write_text("\n".join(lines) + "\n")


def run(
    command: list[str], directory: Path, environment: dict[str, str] | None = None,
    timeout_seconds: float | None = None,
) -> str:
    try:
        result = subprocess.run(
            command, cwd=directory, env=environment, text=True, capture_output=True, timeout=timeout_seconds,
        )
    except subprocess.TimeoutExpired as timeout:
        output = captured_text(timeout.stdout) + captured_text(timeout.stderr)
        raise PackagingError(f"{' '.join(command)} timed out after {timeout_seconds}s in {directory}:\n{output}")
    if result.returncode != 0:
        raise PackagingError(f"{' '.join(command)} failed in {directory}:\n{result.stdout}{result.stderr}")
    return result.stdout


def main() -> int:
    parser = argparse.ArgumentParser(description="Build the github.com/superdurable/dex/web/embedded Go module")
    parser.add_argument("--output", type=Path, help="empty directory that receives the module")
    parser.add_argument(
        "--sdk-go-version",
        default="",
        help="sdk-go version to require, such as v1.43.0 or HEAD's pseudo-version; default newest release",
    )
    parser.add_argument(
        "--resolve-sdk-go-version",
        action="store_true",
        help="print the newest reachable sdk-go release when web's sdk-go packages are unchanged since it, "
        "else HEAD's pseudo-version",
    )
    arguments = parser.parse_args()
    if arguments.resolve_sdk_go_version:
        try:
            print(resolve_sdk_go_version())
        except PackagingError as error:
            print(error, file=sys.stderr)
            return 1
        return 0
    if arguments.output is None:
        parser.error("--output is required")
    try:
        sdk_go_version = arguments.sdk_go_version or newest_sdk_go_version()
        build_module(arguments.output.resolve(), sdk_go_version)
    except PackagingError as error:
        print(error, file=sys.stderr)
        return 1
    print(json.dumps({"module": EMBEDDED_MODULE, "sdkGoVersion": sdk_go_version, "directory": str(arguments.output)}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
