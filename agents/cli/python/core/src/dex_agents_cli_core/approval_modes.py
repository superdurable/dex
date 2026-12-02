# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""The CLI commands' approval modes, from the ``approval`` section and ``--approval-mode``."""

from __future__ import annotations

import os
from dataclasses import replace
from pathlib import Path

from dex_agents import (
    ALL_APPROVAL_MODE,
    ASK_APPROVAL_MODE,
    LOW_RISK_APPROVAL_MODE,
    StandardApprovalModes,
)
from dex_agents_cli_core.config import ApprovalConfig, EffectiveConfig

#: The labels the CLI shows for its approval modes, in Dex Web and in the terminal.
CLI_APPROVAL_MODE_LABELS = {
    LOW_RISK_APPROVAL_MODE: "Accept edits",
    ALL_APPROVAL_MODE: "Auto-approve all",
}

#: What each CLI approval mode approves.
CLI_APPROVAL_MODE_DESCRIPTIONS = {
    LOW_RISK_APPROVAL_MODE: "Approves file edits inside the workspace, except protected paths.",
    ALL_APPROVAL_MODE: (
        "Approves every call except tools in approval.always and writes to protected paths."
    ),
}


def cli_approval_modes(approval: ApprovalConfig) -> StandardApprovalModes | None:
    """Return the approval modes a CLI command's sessions offer.

    Example:
        >>> modes = cli_approval_modes(context.config.approval)

    Args:
        approval: The effective ``approval`` section.

    Returns:
        ``StandardApprovalModes`` with ``auto_modes``, ``default_mode``, and the
        CLI's labels, or ``None`` when ``auto_modes`` is empty, which turns
        approval modes and approval rules off.

    .. versionadded:: 0.6.20
    """
    if not approval.auto_modes:
        return None
    return StandardApprovalModes(
        list(approval.auto_modes),
        default_mode=approval.default_mode,
        labels=CLI_APPROVAL_MODE_LABELS,
        descriptions=CLI_APPROVAL_MODE_DESCRIPTIONS,
    )


def with_approval_mode_override(config: EffectiveConfig, mode: str | None) -> EffectiveConfig:
    """Apply ``--approval-mode``: start new sessions in the mode and allow it for this run.

    Args:
        config: The file's effective configuration.
        mode: ``ask``, ``low_risk``, ``all``, or ``None`` for no override.

    Returns:
        The configuration with ``approval.default_mode`` set to the mode and,
        unless it is ``ask``, the mode added to ``approval.auto_modes``.

    .. versionadded:: 0.6.20
    """
    if mode is None:
        return config
    auto_modes = config.approval.auto_modes
    if mode != ASK_APPROVAL_MODE and mode not in auto_modes:
        auto_modes = (*auto_modes, mode)
    return replace(
        config, approval=replace(config.approval, auto_modes=auto_modes, default_mode=mode)
    )


def approval_protected_paths(config_path: Path | None) -> frozenset[Path]:
    """Return the paths no approval mode or rule may write: the configuration file.

    Args:
        config_path: The command's configuration file, or ``None`` on defaults.

    Returns:
        The file's real path, or no paths.

    .. versionadded:: 0.6.20
    """
    if config_path is None:
        return frozenset()
    return frozenset({Path(os.path.realpath(config_path))})
