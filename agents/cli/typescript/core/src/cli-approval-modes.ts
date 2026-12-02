// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// The CLI commands' approval modes, from the `approval` section and `--approval-mode`.

import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import {
  StandardApprovalModes,
  allApprovalMode,
  askApprovalMode,
  lowRiskApprovalMode,
} from "@superdurable/dex-agents";

import {
  defaultApprovalAutoModes,
  defaultApprovalMode,
  type ApprovalConfig,
  type CliApprovalMode,
  type EffectiveConfig,
} from "./cli-config.js";

/**
 * The labels the CLI shows for its approval modes, in Dex Web and in the terminal.
 *
 * @since 0.6.20
 */
export const cliApprovalModeLabels: Readonly<Record<string, string>> = Object.freeze({
  [lowRiskApprovalMode]: "Accept edits",
  [allApprovalMode]: "Auto-approve all",
});

/** What each CLI approval mode approves. */
const cliApprovalModeDescriptions: Readonly<Record<string, string>> = Object.freeze({
  [lowRiskApprovalMode]: "Approves file edits inside the workspace, except protected paths.",
  [allApprovalMode]: "Approves every call except tools in approval.always and writes to protected paths.",
});

/**
 * Returns the approval modes a CLI command's sessions offer.
 *
 * @example
 * ```ts
 * const modes = cliApprovalModes(context.config.approval);
 * ```
 * @param approval - The effective `approval` section.
 * @returns `StandardApprovalModes` with `auto_modes`, `default_mode`, and the CLI's labels, or `undefined` when
 * `auto_modes` is empty, which turns approval modes and approval rules off.
 * @since 0.6.20
 */
export function cliApprovalModes(approval: ApprovalConfig): StandardApprovalModes | undefined {
  const autoModes = approval.auto_modes ?? defaultApprovalAutoModes;
  if (autoModes.length === 0) {
    return undefined;
  }
  return new StandardApprovalModes([...autoModes], {
    defaultMode: approval.default_mode ?? defaultApprovalMode,
    labels: cliApprovalModeLabels,
    descriptions: cliApprovalModeDescriptions,
  });
}

/**
 * Applies `--approval-mode`: new sessions start in the mode, and the mode is allowed for this run.
 *
 * @example
 * ```ts
 * const config = withApprovalModeOverride(loaded.config, "low_risk");
 * ```
 * @param config - The file's effective configuration.
 * @param mode - `ask`, `low_risk`, `all`, or `undefined` for no override.
 * @returns The configuration with `approval.default_mode` set to the mode and, unless it is `ask`, the mode added to
 * `approval.auto_modes`.
 * @since 0.6.20
 */
export function withApprovalModeOverride(config: EffectiveConfig, mode: CliApprovalMode | undefined): EffectiveConfig {
  if (mode === undefined) {
    return config;
  }
  let autoModes = [...(config.approval.auto_modes ?? defaultApprovalAutoModes)];
  if (mode !== askApprovalMode && !autoModes.includes(mode)) {
    autoModes = [...autoModes, mode];
  }
  return { ...config, approval: { ...config.approval, auto_modes: autoModes, default_mode: mode } };
}

/**
 * Returns the paths no approval mode or approval rule may write: the configuration file.
 *
 * @example
 * ```ts
 * const protectedPaths = approvalProtectedPaths(loaded.path);
 * ```
 * @param configPath - The command's configuration file, or `null` on defaults.
 * @returns The file's real path, or no paths.
 * @since 0.6.20
 */
export function approvalProtectedPaths(configPath: string | null | undefined): ReadonlySet<string> {
  if (configPath === null || configPath === undefined) {
    return new Set();
  }
  try {
    return new Set([realpathSync(configPath)]);
  } catch {
    // A missing file still resolves its directory's links, as Python's os.path.realpath does.
    const absolute = resolve(configPath);
    try {
      return new Set([join(realpathSync(dirname(absolute)), basename(absolute))]);
    } catch {
      return new Set([absolute]);
    }
  }
}
