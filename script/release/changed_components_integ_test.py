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

sys.path.insert(0, str(Path(__file__).parent))
from changed_components import COMPONENTS  # noqa: E402
from changelog_fragments import FRAGMENT_SOURCE_PATHS  # noqa: E402
from component_changelogs import PACKAGES_STYLE, TARGETS, assemble_release  # noqa: E402


SCRIPT = Path(__file__).with_name("changed_components.py")
WEB_RELEASE_WORKFLOW = SCRIPT.parents[2] / ".github/workflows/docker-image-web-release.yml"
WEB_EMBEDDED_RELEASE_WORKFLOW = SCRIPT.parents[2] / ".github/workflows/web-embedded-module-release.yml"
CLI_RELEASE_WORKFLOW = SCRIPT.parents[2] / ".github/workflows/cli-release.yml"
RELEASE_NOTES_WORKFLOW = SCRIPT.parents[2] / ".github/workflows/release-notes.yml"
CHANGED_COMPONENTS_WORKFLOW = SCRIPT.parents[2] / ".github/workflows/release-changed-components.yml"
COMPONENT_KEYS = ("go", "rust", "java", "python", "typescript", "web", "cli", "agents")
BASELINE_TAGS = (
    "sdk-go/v0.1.0",
    "sdk-rust/v0.1.0",
    "sdk-java/v0.1.0",
    "sdk-python/v0.1.0",
    "sdk-typescript/v0.1.0",
    "cli-v0.1.0",
    "web/v0.1.0",
    "agents/v0.1.0",
)
INITIAL_FILES = (
    "sdk-go/client.go",
    "sdk-rust/Cargo.toml",
    "sdk-rust/Cargo.lock",
    "sdk-rust/crates/dex-blob-cache/src/lib.rs",
    "sdk-rust/crates/dex-blob-cache-jni/src/lib.rs",
    "sdk-rust/crates/dex-blob-cache-python/src/lib.rs",
    "sdk-rust/crates/dex-blob-cache-node/src/lib.rs",
    "sdk-java/build.gradle",
    "sdk-python/pyproject.toml",
    "sdk-typescript/package.json",
    "protos/api.proto",
    "cli/main.go",
    "web/package.json",
    "web/flow-definition-renderer/src/index.ts",
    "go.work",
    "agents/python/core/pyproject.toml",
)


class ChangedComponentsIntegrationTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.repository = Path(self.temporary_directory.name)
        self.git("init", "-b", "main")
        self.git("config", "user.name", "Release Test")
        self.git("config", "user.email", "release-test@example.com")
        for relative_path in INITIAL_FILES:
            path = self.repository / relative_path
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("initial\n", encoding="utf-8")
        (self.repository / "agents/CHANGELOG.md").write_text(
            "# Changelog\n\n## 0.2.0 (2026-11-05)\n\n- Two.\n\n## 0.1.0 (2026-11-01)\n\n- One.\n",
            encoding="utf-8",
        )
        self.commit("initial")
        for tag in BASELINE_TAGS:
            self.git("tag", tag)

    def tearDown(self) -> None:
        self.temporary_directory.cleanup()

    def git(self, *arguments: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ("git", *arguments),
            cwd=self.repository,
            check=True,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )

    def commit(self, message: str) -> None:
        self.git("add", ".")
        self.git("commit", "-m", message)

    def change(self, relative_path: str) -> None:
        path = self.repository / relative_path
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("a", encoding="utf-8") as changed_file:
            changed_file.write("changed\n")
        self.commit(f"change {relative_path}")

    def plan(
        self, *extra_arguments: str, is_changelog_ready: bool = True
    ) -> tuple[subprocess.CompletedProcess[str], dict[str, str]]:
        versions = {
            component: extra_arguments[extra_arguments.index(f"--{component}-version") + 1]
            for component in COMPONENT_KEYS
            if f"--{component}-version" in extra_arguments
        }
        if is_changelog_ready:
            self.write_ready_changelogs(versions)
        output = self.repository / "release-output"
        output.unlink(missing_ok=True)
        result = subprocess.run(
            ("python3", str(SCRIPT), "--output", str(output), *extra_arguments),
            cwd=self.repository,
            check=False,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        values: dict[str, str] = {}
        if output.exists():
            values = dict(line.split("=", 1) for line in output.read_text().splitlines())
        return result, values

    def write_ready_changelogs(self, versions: dict[str, str]) -> None:
        """Writes change logs whose newest entries record the release, as a merged release-prep would."""
        for target in TARGETS.values():
            target_version = versions.get("agents" if target.tag_prefix == "agents/v" else target.name)
            if target_version is None:
                continue
            if target.style == PACKAGES_STYLE:
                text = f"# Changelog\n\n## {target_version} (2026-11-12)\n\n- Notes.\n"
            else:
                text = assemble_release(target, "# Change log\n\n", [], target_version, "2026-11-12", is_empty_allowed=True)
            path = self.repository / target.output
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding="utf-8")

    def assert_selected(self, values: dict[str, str], *selected: str) -> None:
        selected_keys = set(selected)
        for key in COMPONENT_KEYS:
            self.assertEqual(values[key], "true" if key in selected_keys else "false", key)

    def test_empty_dispatch_fails(self) -> None:
        result, values = self.plan()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Select at least one component version", result.stderr)
        self.assertEqual(values, {})

    def test_sdk_and_web_versions_do_not_select_cli(self) -> None:
        self.change("sdk-go/client.go")
        self.change("sdk-python/pyproject.toml")
        self.change("sdk-typescript/package.json")
        self.change("web/package.json")
        result, values = self.plan(
            "--go-version", "1.2.3", "--python-version", "1.2.3",
            "--typescript-version", "1.2.3", "--web-version", "1.2.3",
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_selected(values, "go", "python", "typescript", "web")
        self.assertEqual(values["cli_tag"], "")

    def test_cli_version_alone_selects_cli(self) -> None:
        self.change("sdk-go/client.go")
        result, values = self.plan("--cli-version", "1.4.5")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_selected(values, "cli")
        self.assertEqual(values["cli_tag"], "cli-v1.4.5")

    def test_different_component_versions(self) -> None:
        self.change("sdk-go/client.go")
        self.change("cli/main.go")
        result, values = self.plan("--go-version", "1.45.17", "--cli-version", "1.47.21")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_selected(values, "go", "cli")
        self.assertEqual(values["go_tag"], "sdk-go/v1.45.17")
        self.assertEqual(values["cli_tag"], "cli-v1.47.21")

    def test_missing_web_baseline_selects_first_release(self) -> None:
        self.git("tag", "-d", "web/v0.1.0")
        result, values = self.plan("--web-version", "1.2.3")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_selected(values, "web")
        self.assertEqual(values["web_baseline"], "")

    def test_missing_baseline_selects_first_release(self) -> None:
        self.git("tag", "-d", "sdk-go/v0.1.0")
        result, values = self.plan("--go-version", "1.2.3")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_selected(values, "go")
        self.assertEqual(values["go_baseline"], "")

    def test_existing_target_tag_fails_preflight(self) -> None:
        self.git("tag", "sdk-go/v1.2.3")
        self.change("sdk-go/client.go")
        result, _ = self.plan("--go-version", "1.2.3")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("sdk-go/v1.2.3", result.stderr)

    def test_agents_change_without_agents_version_is_skipped(self) -> None:
        self.change("agents/python/core/pyproject.toml")
        self.change("sdk-go/client.go")
        result, values = self.plan("--go-version", "1.2.3")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_selected(values, "go")
        self.assertEqual(values["agents_tag"], "")
        self.assertEqual(values["agents_version"], "")

    def test_agents_change_releases_with_its_own_version(self) -> None:
        self.change("agents/typescript/core/package.json")
        self.change("sdk-go/client.go")
        result, values = self.plan("--go-version", "1.2.3", "--agents-version", "0.2.0")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_selected(values, "go", "agents")
        self.assertEqual(values["agents_tag"], "agents/v0.2.0")
        self.assertEqual(values["agents_baseline"], "agents/v0.1.0")
        self.assertEqual(values["agents_version"], "0.2.0")
        self.assertEqual(values["go_tag"], "sdk-go/v1.2.3")

    def test_agents_baseline_ignores_newer_tags_of_other_components(self) -> None:
        self.change("server-zd/Cargo.toml")
        self.git("tag", "server-zd/v0.1.20")
        self.change("agents/python/core/pyproject.toml")
        self.git("tag", "sdk-go/v1.2.2")
        result, values = self.plan("--agents-version", "0.2.0")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(values["agents_baseline"], "agents/v0.1.0")

    def test_unchanged_component_requires_override(self) -> None:
        result, values = self.plan("--go-version", "1.2.3")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Go SDK has no changes since sdk-go/v0.1.0", result.stderr)
        self.assertEqual(values, {})
        result, values = self.plan("--go-version", "1.2.3", "--allow-unchanged")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_selected(values, "go")

    def test_agents_publish_workflow_change_selects_agents(self) -> None:
        self.change(".github/workflows/agents-python-publish.yml")
        result, values = self.plan("--agents-version", "0.2.0")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_selected(values, "agents")

    def test_missing_agents_baseline_selects_first_agents_release(self) -> None:
        self.git("tag", "-d", "agents/v0.1.0")
        result, values = self.plan("--agents-version", "0.1.0")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_selected(values, "agents")
        self.assertEqual(values["agents_tag"], "agents/v0.1.0")
        self.assertEqual(values["agents_baseline"], "")

    def test_existing_agents_tag_fails_preflight(self) -> None:
        self.git("tag", "agents/v0.2.0")
        self.change("agents/python/core/pyproject.toml")
        result, _ = self.plan("--agents-version", "0.2.0")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("agents/v0.2.0", result.stderr)

    def write_agents_go_modules(self, core_version: str) -> None:
        core = "github.com/superdurable/dex/agents/go/core"
        go_mods = {
            "agents/go/core/go.mod": f"module {core}\n\ngo 1.26.0\n\nrequire github.com/superdurable/dex/sdk-go v1.45.6\n",
            "agents/go/eino/go.mod": (
                "module github.com/superdurable/dex/agents/go/eino\n\ngo 1.26.0\n\n"
                f"require {core} {core_version}\n\nreplace {core} => ../core\n"
            ),
        }
        for relative_path, text in go_mods.items():
            path = self.repository / relative_path
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding="utf-8")
        self.commit(f"agents Go modules at {core_version}")

    def test_agents_release_tags_each_go_module_on_the_same_commit(self) -> None:
        self.write_agents_go_modules("v0.2.0")
        result, values = self.plan("--agents-version", "0.2.0")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(values["agents_tag"], "agents/v0.2.0")
        self.assertEqual(values["agents_go_tags"], "agents/go/core/v0.2.0 agents/go/eino/v0.2.0")

    def test_agents_release_without_go_modules_pushes_no_go_tag(self) -> None:
        self.change("agents/python/core/pyproject.toml")
        result, values = self.plan("--agents-version", "0.2.0")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(values["agents_go_tags"], "")
        result, values = self.plan("--go-version", "1.2.3", "--allow-unchanged")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(values["agents_go_tags"], "")

    def test_go_module_at_another_agents_version_fails_preflight(self) -> None:
        self.write_agents_go_modules("v0.1.0")
        result, values = self.plan("--agents-version", "0.2.0")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(
            "Agents Go modules: agents/go/eino/go.mod: requires github.com/superdurable/dex/agents/go/core v0.1.0, "
            "not the release version v0.2.0",
            result.stderr,
        )
        self.assertIn("stamp_agents_release_version.py 0.2.0 --go", result.stderr)
        self.assertEqual(values, {})

    def test_existing_agents_go_tag_fails_preflight(self) -> None:
        self.write_agents_go_modules("v0.2.0")
        self.git("tag", "agents/go/eino/v0.2.0")
        result, values = self.plan("--agents-version", "0.2.0")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("- agents/go/eino/v0.2.0", result.stderr)
        self.assertEqual(values, {})

    def test_missing_agents_changelog_section_fails_preflight(self) -> None:
        self.change("agents/python/core/pyproject.toml")
        self.write_ready_changelogs({"agents": "0.2.0"})
        result, values = self.plan("--agents-version", "0.3.0", is_changelog_ready=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("docs/reference/agents/changelog.mdx has no 0.3 entry", result.stderr)
        self.assertEqual(values, {})

    def test_pending_fragments_fail_preflight_with_the_prepare_command(self) -> None:
        self.change("sdk-go/client.go")
        fragment = self.repository / "changelog.d/go/late-fix-abc123.md"
        fragment.parent.mkdir(parents=True, exist_ok=True)
        fragment.write_text("---\nsection: Fixed\n---\n- A late fix.\n", encoding="utf-8")
        result, values = self.plan("--go-version", "1.2.3")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("go: 1 fragments are not in docs/reference/go/changelog.mdx yet", result.stderr)
        self.assertIn("prepare go --version 1.2.3 --date <YYYY-MM-DD>", result.stderr)
        self.assertEqual(values, {})

    def test_missing_release_entry_fails_preflight(self) -> None:
        self.change("web/package.json")
        result, values = self.plan("--web-version", "1.2.3", is_changelog_ready=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("docs/reference/web/changelog.mdx is missing", result.stderr)
        self.write_ready_changelogs({"web": "1.1.0"})
        result, values = self.plan("--web-version", "1.2.3", is_changelog_ready=False)
        self.assertIn("docs/reference/web/changelog.mdx: the newest entry is not 1.2", result.stderr)
        self.write_ready_changelogs({"web": "1.2.2"})
        result, values = self.plan("--web-version", "1.2.3", is_changelog_ready=False)
        self.assertIn("the 1.2 entry does not record web/v1.2.3", result.stderr)
        self.assertIn("prepare web --version 1.2.3", result.stderr)
        self.assertEqual(values, {})

    def test_invalid_agents_version_fails(self) -> None:
        result, _ = self.plan("--agents-version", "v0.2", is_changelog_ready=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Invalid semantic version", result.stderr)

    def test_coordinated_release_dispatches_agents_publishers(self) -> None:
        coordinated_workflow = CHANGED_COMPONENTS_WORKFLOW.read_text(encoding="utf-8")
        self.assertIn('--agents-version "${AGENTS_VERSION}"', coordinated_workflow)
        for workflow in ("agents-python-publish.yml", "agents-typescript-publish.yml"):
            self.assertIn(f"workflow: {workflow}", coordinated_workflow)
        self.assertIn('gh workflow run "${PUBLISHER_WORKFLOW}"', coordinated_workflow)
        self.assertIn('-f "publish=true"', coordinated_workflow)

    def test_coordinated_release_pushes_agents_go_tags_in_their_own_job(self) -> None:
        workflow = CHANGED_COMPONENTS_WORKFLOW.read_text(encoding="utf-8")
        self.assertIn("agents_go_tags: ${{ steps.plan.outputs.agents_go_tags }}", workflow)
        # A failed push inside create-releases would skip every publisher, and its rerun stops at the first Release.
        create_releases = workflow.split("\n  create-releases:\n", 1)[1].split("\n  snapshot-references:\n", 1)[0]
        self.assertNotIn("git push", create_releases)
        self.assertNotIn("agents_go_tags", create_releases)
        go_tags_job = workflow.split("\n  publish-agents-go-tags:\n", 1)[1].split("\n\n  ", 1)[0]
        self.assertIn("needs: [plan, create-releases]", go_tags_job)
        self.assertEqual(
            workflow_job_if(workflow, "publish-agents-go-tags"),
            workflow_job_if(workflow, "publish-agents"),
        )
        self.assertIn("permissions:\n      contents: write\n", go_tags_job)
        self.assertIn("shell: bash\n", go_tags_job)
        self.assertIn("AGENTS_GO_TAGS: ${{ needs.plan.outputs.agents_go_tags }}", go_tags_job)
        self.assertIn(
            'python3 script/release/push_agents_go_tags.py --commit "${GITHUB_SHA}" "${agents_go_tags[@]}"', go_tags_job
        )
        for block in workflow_run_blocks(go_tags_job):
            self.assertNotIn("${{", block)
        complete = workflow.split("\n  complete:\n", 1)[1]
        self.assertIn("      - publish-agents-go-tags\n", complete)
        self.assertIn("AGENTS_GO_TAGS_RESULT: ${{ needs.publish-agents-go-tags.result }}", complete)
        self.assertIn('"Agents Go module tags:${AGENTS_SELECTED}:${AGENTS_GO_TAGS_RESULT}"', complete)
        self.assertIn('"${AGENTS_SELECTED}:${AGENTS_GO_TAGS_RESULT}"', complete)

    def test_coordinated_release_uses_each_component_version(self) -> None:
        workflow = CHANGED_COMPONENTS_WORKFLOW.read_text(encoding="utf-8")
        self.assertNotIn("needs.plan.outputs.version", workflow)
        for component in COMPONENT_KEYS:
            self.assertIn(f"{component}_version: ${{{{ steps.plan.outputs.{component}_version }}}}", workflow)
        for component in ("java", "python", "rust", "web", "cli"):
            self.assertIn(f"version: ${{{{ needs.plan.outputs.{component}_version }}}}", workflow)
        self.assertIn("RELEASE_VERSION: ${{ needs.plan.outputs.typescript_version }}", workflow)
        self.assertIn('version_name="${component^^}_VERSION"', workflow)
        self.assertIn('node docs/scripts/snapshot-reference.mjs "${component}" "${!version_name}"', workflow)

    def test_agents_publishers_never_run_on_release_events(self) -> None:
        for workflow in ("agents-python-publish.yml", "agents-typescript-publish.yml"):
            publisher = (CHANGED_COMPONENTS_WORKFLOW.parent / workflow).read_text(encoding="utf-8")
            self.assertEqual(workflow_trigger_events(publisher), ["workflow_dispatch"], workflow)
            self.assertNotIn("github.event.release", publisher, workflow)

    def test_workflow_trigger_events_reads_every_on_spelling(self) -> None:
        cases = {
            "on: release\n": ["release"],
            "'on': [release, workflow_dispatch]\n": ["release", "workflow_dispatch"],
            'on: {release: {types: [published]}, push: {}}\n': ["release", "push"],
            "on:\n  - release\n  - push\n": ["release", "push"],
            '"on":\n  release:\n    types: [published]\n  # note\n  workflow_dispatch:\njobs: {}\n': [
                "release",
                "workflow_dispatch",
            ],
        }
        for text, events in cases.items():
            self.assertEqual(workflow_trigger_events(text), events, text)

    def test_docker_web_release_uses_web_path_tag(self) -> None:
        workflow = WEB_RELEASE_WORKFLOW.read_text(encoding="utf-8")
        self.assertIn("startsWith(github.event.release.tag_name, 'web/v')", workflow)
        self.assertIn('image_tag="${RELEASE_TAG#web/}"', workflow)
        self.assertNotIn("server/v", workflow)

    def test_embedded_web_module_publishes_for_each_stable_web_release(self) -> None:
        workflow = WEB_EMBEDDED_RELEASE_WORKFLOW.read_text(encoding="utf-8")
        self.assertEqual(workflow_trigger_events(workflow), ["release", "workflow_call", "workflow_dispatch"])
        # released also fires when a prerelease becomes stable; published would miss that.
        self.assertIn("types: [released]", workflow)
        self.assertNotIn("published]", workflow)
        self.assertNotIn("prerelease)", workflow)
        verify_if = workflow_job_if(workflow, "verify-source")
        self.assertIn("github.event_name != 'release'", verify_if)
        self.assertIn("startsWith(github.event.release.tag_name, 'web/v')", verify_if)
        publish_if = workflow_job_if(workflow, "publish")
        self.assertIn("needs.verify-source.result == 'success'", publish_if)
        self.assertIn("RELEASE_TAG: ${{ github.event.release.tag_name }}", workflow)
        self.assertIn('web_version="${RELEASE_TAG#web/v}"', workflow)
        self.assertIn("ref: refs/tags/web/v${{ steps.version.outputs.web_version }}", workflow)
        self.assertIn("\npermissions:\n  contents: read\n", workflow)
        self.assertIn('git push origin "refs/tags/web/embedded/v${WEB_VERSION}"', workflow)

    def test_embedded_web_module_runs_never_interpolate_untrusted_values(self) -> None:
        workflow = WEB_EMBEDDED_RELEASE_WORKFLOW.read_text(encoding="utf-8")
        run_blocks = workflow_run_blocks(workflow)
        self.assertGreater(len(run_blocks), 0)
        for block in run_blocks:
            self.assertNotIn("${{ github.event.release", block)
            self.assertNotIn("${{ inputs.", block)

    def test_workflow_run_blocks_reads_single_and_multi_line_runs(self) -> None:
        text = "steps:\n  - run: echo ${{ inputs.a }}\n  - name: b\n    run: |\n      echo one\n      echo two\n    env: {}\n"
        self.assertEqual(workflow_run_blocks(text), ["echo ${{ inputs.a }}", "|\n      echo one\n      echo two"])

    def test_embedded_web_module_serializes_runs_of_one_version(self) -> None:
        workflow = WEB_EMBEDDED_RELEASE_WORKFLOW.read_text(encoding="utf-8")
        publish_job = workflow.split("\n  publish:\n", 1)[1]
        self.assertIn("concurrency:", publish_job)
        self.assertIn("web-embedded-module-${{ inputs.version && format('web/v{0}', inputs.version)", publish_job)
        self.assertIn("|| github.event.release.tag_name }}", publish_job)
        self.assertIn("cancel-in-progress: false", publish_job)

    def test_embedded_web_module_skips_an_existing_tag(self) -> None:
        workflow = WEB_EMBEDDED_RELEASE_WORKFLOW.read_text(encoding="utf-8")
        self.assertIn('git ls-remote --exit-code --tags origin "refs/tags/${module_tag}"', workflow)
        self.assertIn("is_published=true", workflow)
        self.assertIn('if [[ "${status}" -ne 2 ]]; then', workflow)
        for step in ("Build Dex Web assets", "Check a host module builds", "Create the module release commit"):
            step_text = workflow.split(f"- name: {step}", 1)[1].split("\n      - ", 1)[0]
            self.assertIn("if: steps.existing.outputs.is_published == 'false'", step_text, step)
        self.assertIn("if: steps.existing.outputs.is_published == 'false' && !inputs.dry_run", workflow)

    def test_embedded_web_module_requires_one_resolved_sdk_go_version_and_fails_loudly(self) -> None:
        workflow = WEB_EMBEDDED_RELEASE_WORKFLOW.read_text(encoding="utf-8")
        check_step = workflow.split("- name: Check a host module builds against the package", 1)[1]
        check_step = check_step.split("\n      - ", 1)[0]
        self.assertIn("package_embedded_web_module.py --resolve-sdk-go-version", check_step)
        self.assertIn('check_embedded_web_module.py --sdk-go-version "${sdk_go_version}"', check_step)
        self.assertNotIn("--skip-if-sdk-go-unreleased", check_step)
        self.assertIn("::error title=Embedded Dex Web module not published::", check_step)
        self.assertIn("exit 1", check_step)
        self.assertIn('echo "sdk_go_version=${sdk_go_version}" >> "${GITHUB_OUTPUT}"', check_step)
        package_step = workflow.split("- name: Create the module release commit and tag", 1)[1].split("\n      - ", 1)[0]
        self.assertIn("SDK_GO_VERSION: ${{ steps.check.outputs.sdk_go_version }}", package_step)
        self.assertIn('--sdk-go-version "${SDK_GO_VERSION}"', package_step)

    def test_embedded_web_module_uses_this_workflows_scripts_without_committing_them(self) -> None:
        workflow = WEB_EMBEDDED_RELEASE_WORKFLOW.read_text(encoding="utf-8")
        overlay_step = workflow.split("- name: Use this workflow's release scripts", 1)[1].split("\n      - ", 1)[0]
        self.assertIn("WORKFLOW_SHA: ${{ github.sha }}", overlay_step)
        # The published-module check also runs these scripts for an existing tag.
        self.assertIn("if: steps.existing.outputs.is_published == 'false' || !inputs.dry_run", overlay_step)
        # --worktree leaves the index alone, so the release commit stages only web/embedded.
        self.assertIn('git restore --source "${WORKFLOW_SHA}" --worktree', overlay_step)
        self.assertLess(workflow.index("Use this workflow's release scripts"), workflow.index("Check a host module builds"))

    def test_embedded_web_module_checks_the_published_module_resolves(self) -> None:
        workflow = WEB_EMBEDDED_RELEASE_WORKFLOW.read_text(encoding="utf-8")
        verify_step = workflow.split("- name: Check the published module and its sdk-go requirement resolve", 1)[1]
        self.assertIn("if: ${{ !inputs.dry_run }}", verify_step)
        self.assertIn('check_embedded_web_module.py --verify-published-version "${WEB_VERSION}"', verify_step)
        setup_go = workflow.split("- uses: actions/setup-go@", 1)[1].split("\n      - ", 1)[0]
        self.assertIn("if: steps.existing.outputs.is_published == 'false' || !inputs.dry_run", setup_go)

    def test_embedded_web_module_publishes_only_commits_on_main(self) -> None:
        workflow = WEB_EMBEDDED_RELEASE_WORKFLOW.read_text(encoding="utf-8")
        guard_step = workflow.split("- name: Verify main branch", 1)[1].split("\n      - ", 1)[0]
        self.assertNotIn("if:", guard_step.split("run:", 1)[0])
        self.assertIn('"${EVENT_NAME}" != "release" && "${WORKFLOW_REF}" != "refs/heads/main"', guard_step)
        self.assertIn("git fetch --quiet origin +refs/heads/main:refs/remotes/origin/main", guard_step)
        self.assertIn('for commit in "${WORKFLOW_SHA}" "${web_commit}"; do', guard_step)
        self.assertIn('git merge-base --is-ancestor "${commit}" refs/remotes/origin/main', guard_step)
        # The guard job runs no repository code; tests and publish run only after it succeeds.
        verify_job = workflow.split("\n  verify-source:\n", 1)[1].split("\n  tests:\n", 1)[0]
        self.assertIn("permissions:\n      contents: read", verify_job)
        self.assertNotIn("python3", verify_job)
        self.assertNotIn("npm", verify_job)
        self.assertIn("web_commit=${web_commit}", verify_job)
        tests_job = workflow.split("\n  tests:\n", 1)[1].split("\n  publish:\n", 1)[0]
        self.assertIn("needs: verify-source", tests_job)
        publish_job = workflow.split("\n  publish:\n", 1)[1]
        self.assertIn("needs: [verify-source, tests]", publish_job)
        self.assertIn("ref: ${{ needs.verify-source.outputs.web_commit }}", publish_job)

    def test_coordinated_release_publishes_the_embedded_web_module_once(self) -> None:
        # Releases created with GITHUB_TOKEN start no release-event runs, so only the call publishes.
        coordinated_workflow = CHANGED_COMPONENTS_WORKFLOW.read_text(encoding="utf-8")
        self.assertIn("uses: ./.github/workflows/web-embedded-module-release.yml", coordinated_workflow)
        create_releases = coordinated_workflow.split("\n  create-releases:\n", 1)[1].split("\n  snapshot-references:\n", 1)[0]
        self.assertIn("GH_TOKEN: ${{ github.token }}", create_releases)
        self.assertIn('gh release create "${tag}"', create_releases)
        self.assertNotIn("secrets.", create_releases)

    def test_release_workflows_build_notes_from_component_changelogs(self) -> None:
        coordinated_workflow = CHANGED_COMPONENTS_WORKFLOW.read_text(encoding="utf-8")
        self.assertNotIn("generate-notes", coordinated_workflow)
        self.assertNotIn("None.", coordinated_workflow)
        self.assertNotIn("--previous-tag", coordinated_workflow)
        self.assertIn('script/release/component_release_notes.py "${component}" "${version}"', coordinated_workflow)
        self.assertIn("--notes-file", coordinated_workflow)

        cli_workflow = CLI_RELEASE_WORKFLOW.read_text(encoding="utf-8")
        self.assertNotIn("None.", cli_workflow)
        self.assertNotIn("gh release edit", cli_workflow)

    def test_every_published_release_gets_its_change_log_notes(self) -> None:
        workflow = RELEASE_NOTES_WORKFLOW.read_text(encoding="utf-8")
        self.assertEqual(workflow_trigger_events(workflow), ["release"])
        self.assertIn("types: [published]", workflow)
        self.assertNotIn("edited", workflow)
        self.assertIn("!github.event.release.prerelease", workflow)
        self.assertIn('script/release/update_release_notes.py "${RELEASE_TAG}"', workflow)
        self.assertIn("contents: write", workflow)


class FragmentSourcePathsTest(unittest.TestCase):
    # Paths of another component that a release embeds or builds against; its own fragment lists those changes.
    EMBEDDED_PATHS = {
        "web": {"sdk-go", "protos", ".dockerignore"},
        "cli": {"web", "packages/flow-definition-renderer", "sdk-go", "protos", "go.work"},
    }

    def test_fragment_sources_cover_each_component_release_path(self) -> None:
        for component in COMPONENTS:
            prefixes = FRAGMENT_SOURCE_PATHS[component.key]
            for path in component.paths:
                if path in self.EMBEDDED_PATHS.get(component.key, set()):
                    continue
                with self.subTest(component=component.key, path=path):
                    self.assertTrue(any(f"{path}/".startswith(prefix) or path == prefix for prefix in prefixes))

    def test_embedded_component_paths_are_not_fragment_sources(self) -> None:
        for prefix in FRAGMENT_SOURCE_PATHS["cli"]:
            self.assertFalse(prefix.startswith(("web/", "server-zd/", "sdk-go/")), prefix)


def workflow_job_if(workflow_text: str, job: str) -> str:
    """Returns the job's if: expression, joining a folded block scalar's lines."""
    job_text = workflow_text.split(f"\n  {job}:\n", 1)[1]
    lines = job_text.splitlines()
    start = next(index for index, line in enumerate(lines) if line.startswith("    if:"))
    expression = [lines[start].removeprefix("    if:").strip()]
    for line in lines[start + 1 :]:
        if not line.startswith("      "):
            break
        expression.append(line.strip())
    return " ".join(expression)


def workflow_run_blocks(workflow_text: str) -> list[str]:
    """Returns each run: value, with a block scalar's more-indented lines."""
    blocks: list[str] = []
    lines = workflow_text.splitlines()
    for index, line in enumerate(lines):
        match = re.match(r"^(\s*)(?:- )?run:\s*(.*)$", line)
        if not match:
            continue
        key_indent = len(match.group(1)) + (2 if line.lstrip().startswith("- ") else 0)
        block = [match.group(2)]
        for following in lines[index + 1 :]:
            if following.strip() and len(following) - len(following.lstrip()) <= key_indent:
                break
            block.append(following)
        blocks.append("\n".join(block).rstrip())
    return blocks


# The release tooling uses only the standard library, which has no YAML parser.
def workflow_trigger_events(workflow_text: str) -> list[str]:
    """Returns the event names under the top-level on key, in order, for every YAML spelling."""
    lines = workflow_text.splitlines()
    on_key = re.compile(r"""^(?:on|'on'|"on")\s*:(.*)$""")
    start = next((index for index, line in enumerate(lines) if on_key.match(line)), None)
    if start is None:
        raise AssertionError("workflow has no top-level on key")
    inline_value = on_key.match(lines[start]).group(1).split(" #")[0].strip()
    if inline_value:
        if inline_value[0] in "[{":
            return [flow_item_name(item) for item in split_flow_items(inline_value[1:-1])]
        return [inline_value.strip("'\"")]
    events: list[str] = []
    child_indent: int | None = None
    for line in lines[start + 1 :]:
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        indent = len(line) - len(line.lstrip())
        if indent == 0:
            break
        child_indent = indent if child_indent is None else child_indent
        if indent == child_indent:
            item = stripped[2:] if stripped.startswith("- ") else stripped
            events.append(item.split(":")[0].strip().strip("'\""))
    return events


def split_flow_items(flow_text: str) -> list[str]:
    """Returns the top-level comma-separated items of a YAML flow collection body."""
    items: list[str] = []
    depth = 0
    current = ""
    for character in flow_text:
        if character in "[{":
            depth += 1
        elif character in "]}":
            depth -= 1
        if character == "," and depth == 0:
            items.append(current)
            current = ""
        else:
            current += character
    if current.strip():
        items.append(current)
    return items


def flow_item_name(item: str) -> str:
    """Returns the event name of one flow item: a bare name or a key before its colon."""
    return item.split(":")[0].strip().strip("'\"")


if __name__ == "__main__":
    unittest.main()
