// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { isAbsolute, relative, resolve, sep } from "node:path";

import {
  autoApprovalNever,
  lowRiskApprovalMode,
  type AgentTurnContext,
  type ResolvedToolPolicy,
  type ToolEffect,
} from "@superdurable/dex-agents";

import type { TurnConfig } from "./cli-config.js";

/** Effects from the least to the most conservative. */
const effectsBySafety: readonly ToolEffect[] = ["read", "idempotent_write", "non_idempotent_write", "unclassified"];

/**
 * Returns a tool call's policy from the tool's own effect and approval, an explicit session policy, and the
 * turn's `approval.always`.
 *
 * The tool's effect is a floor: an explicit `ToolPolicy` for the tool may raise it but never lowers it, so
 * the call gets the more conservative effect, ranked `read`, `idempotent_write`, `non_idempotent_write`, then
 * `unclassified`, as `McpToolSource` does for declared effects. Approval is a floor too: the call waits when the
 * tool asks for approval, when the explicit policy sets `requiresApproval: true`, when the policy leaves
 * `requiresApproval` out and the combined effect needs approval by default (`non_idempotent_write` or
 * `unclassified`), or when the turn's `approval.always` lists the tool. An explicit `requiresApproval: false`
 * cannot turn a tool's own approval off.
 *
 * The call's approval mode tag is `autoApprovalTag`, but a tool in the turn's `approval.always`, or a tool whose
 * explicit session policy is tagged `"never"`, is tagged `"never"`: no approval mode or approval rule approves it.
 *
 * A harness that replaces local tool groups uses it for its own tools, with the local tool's effect and
 * approval, so its policy matches the CLI core's local tools.
 *
 * @example
 * ```ts
 * const turn = context.currentTurn();
 * const policy = resolveTurnToolPolicy(turnContext, "Bash", "non_idempotent_write",
 *   isShellCommandApprovalRequired(turn, command), turn);
 * ```
 * @param turn - The `RunModel` context.
 * @param toolName - The tool name as the agent sees it.
 * @param effect - The tool's effect.
 * @param requiresApproval - Whether the tool itself asks for approval.
 * @param turnConfig - The turn's configuration.
 * @param options - The call's approval mode tag, such as `"low_risk"` from {@link workspaceFileWriteTag}, and the
 * argument an exact-argument approval rule matches, such as `"command"` for a shell tool. Both default to none.
 * Since 0.6.20.
 * @returns The policy for `DeferredToolCall.policy`.
 *
 * Changed in 0.6.20: takes `autoApprovalTag` and `approvalRuleArgument`.
 *
 * @since 0.5.0
 */
export function resolveTurnToolPolicy(
  turn: AgentTurnContext,
  toolName: string,
  effect: ToolEffect,
  requiresApproval: boolean,
  turnConfig: TurnConfig,
  options: { readonly autoApprovalTag?: string; readonly approvalRuleArgument?: string } = {},
): ResolvedToolPolicy {
  const explicit =
    turn.toolPolicies !== undefined && Object.hasOwn(turn.toolPolicies, toolName) ? turn.toolPolicies[toolName] : undefined;
  const isAlwaysApproved = turnConfig.approval.always.includes(toolName);
  const autoApprovalTag =
    isAlwaysApproved || explicit?.autoApprovalTag === autoApprovalNever ? autoApprovalNever : options.autoApprovalTag;
  const approvalFields = {
    ...(autoApprovalTag === undefined ? {} : { autoApprovalTag }),
    ...(options.approvalRuleArgument === undefined ? {} : { approvalRuleArgument: options.approvalRuleArgument }),
  };
  if (explicit === undefined) {
    return { effect, requiresApproval: requiresApproval || isAlwaysApproved, ...approvalFields };
  }
  const combinedEffect =
    effectsBySafety.indexOf(explicit.effect) > effectsBySafety.indexOf(effect) ? explicit.effect : effect;
  const isApprovalRequiredByEffect =
    (explicit.requiresApproval === undefined || explicit.requiresApproval === null) &&
    (combinedEffect === "non_idempotent_write" || combinedEffect === "unclassified");
  const isApprovalRequired = requiresApproval || explicit.requiresApproval === true || isApprovalRequiredByEffect;
  return {
    effect: combinedEffect,
    requiresApproval: isApprovalRequired || isAlwaysApproved,
    ...approvalFields,
  };
}

/**
 * Path names that no approval mode or approval rule may write, inside any workspace.
 *
 * @since 0.6.20
 */
export const protectedWorkspaceNames: ReadonlySet<string> = new Set([".git", ".dex"]);

/**
 * Returns the approval mode tag of a file write inside the workspace.
 *
 * A path outside the workspace, a write into a `.git` or `.dex` directory, and a protected path such as the
 * command's configuration file are `"never"`, so an agent cannot raise its own limits. Every other write is
 * `"low_risk"`. The path is compared as written; the file tool itself refuses links that leave the workspace.
 *
 * @example
 * ```ts
 * const tag = workspaceFileWriteTag(workspace, "src/app.ts", context.protectedPaths);
 * ```
 * @param workspace - The absolute workspace directory.
 * @param path - The tool's path, relative to the workspace or absolute.
 * @param protectedPaths - Absolute paths no mode or rule may write. Defaults to none.
 * @returns `"never"` or `"low_risk"`.
 * @since 0.6.20
 */
export function workspaceFileWriteTag(
  workspace: string,
  path: string,
  protectedPaths: ReadonlySet<string> = new Set(),
): string {
  const absolute = resolve(workspace, path);
  const inside = relative(resolve(workspace), absolute);
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    return autoApprovalNever;
  }
  if (inside.split(sep).some((part) => protectedWorkspaceNames.has(part))) {
    return autoApprovalNever;
  }
  if ([...protectedPaths].some((protectedPath) => resolve(protectedPath) === absolute)) {
    return autoApprovalNever;
  }
  return lowRiskApprovalMode;
}
