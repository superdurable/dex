// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

/**
 * Approval modes and approval rules: which calls a session approves without asking.
 *
 * A session asks a person to approve every call whose {@link ToolPolicy} requires it. An application that passes an
 * {@link ApprovalModeProvider} in `AgentSessionOptions.approvalModes` lets the people who operate a session pick an
 * approval mode, such as one that approves file edits, and keep approval rules, such as "don't ask again for
 * `git status` in this session". The session decides when it would raise the approval, in this order:
 *
 * 1. A call whose {@link ToolPolicy.autoApprovalTag} is {@link autoApprovalNever} waits for a person. No provider can
 *    change that.
 * 2. A session rule that matches the call, and that the provider accepts for it, approves it.
 * 3. The provider's `decide` approves it under the session's mode.
 * 4. Otherwise the call waits for a person, as without a provider.
 *
 * {@link StandardApprovalModes} implements the common case. The Python core's `dex_agents.approval_modes` module
 * makes the same decisions.
 *
 * @module
 */

import type { ToolPolicy } from "./agent-framework-runner.js";
import type {
  AgentApprovalPolicy,
  AgentApprovalRule,
  AgentAutoApproval,
  AgentToolCallRecord,
  ApprovalModeDescriptor,
} from "./agent-session-values.js";

/**
 * The mode that asks a person for every call. Every session offers it, and it is never listed in
 * {@link AgentState.approvalModes}.
 * @since 0.6.20
 */
export const askApprovalMode = "ask";

/**
 * {@link ToolPolicy.autoApprovalTag} that makes every call of a tool wait for a person, whatever the session's mode
 * and rules say.
 * @since 0.6.20
 */
export const autoApprovalNever = "never";

/**
 * {@link StandardApprovalModes} mode, and {@link ToolPolicy.autoApprovalTag}, for calls the application marks low
 * risk.
 * @since 0.6.20
 */
export const lowRiskApprovalMode = "low_risk";

/**
 * {@link StandardApprovalModes} mode that approves every call above the {@link autoApprovalNever} floor.
 * @since 0.6.20
 */
export const allApprovalMode = "all";

/**
 * {@link AgentApprovalRule.kind} that approves every call of one tool.
 * @since 0.6.20
 */
export const toolApprovalRule = "tool";

/**
 * {@link AgentApprovalRule.kind} that approves calls whose rule argument has one exact value.
 * @since 0.6.20
 */
export const exactArgumentApprovalRule = "exact_argument";

/**
 * {@link AgentAutoApproval.source} of a call that a session rule approved.
 * @since 0.6.20
 */
export const ruleAutoApprovalSource = "rule";

/**
 * {@link AgentAutoApproval.source} of a call that the session's approval mode approved.
 * @since 0.6.20
 */
export const modeAutoApprovalSource = "mode";

/**
 * The {@link AgentApprovalPolicy.version} this release reads and writes.
 * @since 0.6.20
 */
export const approvalPolicyVersion = 1;

/**
 * The most rules one session keeps; adding one more is refused.
 * @since 0.6.20
 */
export const maxApprovalRules = 100;

/**
 * The longest `exact_argument` value, in UTF-8 bytes, that a rule may hold. A longer value is refused.
 * @since 0.6.20
 */
export const maxApprovalRuleArgumentBytes = 4096;

/**
 * The longest {@link AgentAutoApproval.reason}, in Unicode code points; the session cuts longer text.
 * @since 0.6.20
 */
export const maxAutoApprovalReasonChars = 500;

const approvalModePattern = /^[a-z][a-z0-9_]{0,63}$/;
const knownApprovalRuleKinds: readonly string[] = [toolApprovalRule, exactArgumentApprovalRule];

/**
 * Approves one call without asking, as {@link ApprovalModeProvider.decide} returns it.
 * @since 0.6.20
 */
export interface AutoApprovalDecision {
  /**
   * Optional text on why the mode approves the call, stored in {@link AgentAutoApproval.reason}. The session keeps
   * the first {@link maxAutoApprovalReasonChars} code points. Empty text or `null` stores no reason.
   */
  readonly reason?: string | null;
}

/**
 * Decides which calls that need approval a session approves on its own.
 *
 * Pass one in `AgentSessionOptions.approvalModes`. The session calls it inside the Step that would raise a call's
 * approval, so each method must be fast and synchronous, must not do I/O, and must return the same answer for the
 * same input. A method that throws counts as "ask a person"; the session logs it with `console.warn`.
 * {@link StandardApprovalModes} implements the common case; implement this interface for anything else, such as a
 * classifier.
 *
 * @example
 * ```ts
 * const trustedMode: ApprovalModeProvider = {
 *   modes: () => [{ mode: "trusted", label: "Trusted" }],
 *   defaultMode: () => askApprovalMode,
 *   decide: (_call, mode) => (mode === "trusted" ? {} : null),
 *   acceptsRule: () => true,
 * };
 * const flow = createAgentSessionFlow(runner, "SupportAgent", { approvalModes: trustedMode });
 * ```
 * @since 0.6.20
 */
export interface ApprovalModeProvider {
  /**
   * Returns the modes the session offers besides `"ask"`, in display order.
   * @returns The offered modes. A mode whose ID is `"ask"`, is not a valid mode ID, or repeats an earlier one is
   * dropped.
   */
  modes(): readonly ApprovalModeDescriptor[];
  /**
   * Returns the mode of a session nobody has changed.
   * @returns `"ask"` or one of {@link modes}. Anything else counts as `"ask"`.
   */
  defaultMode(): string;
  /**
   * Decides whether the session's mode approves one call.
   *
   * The session never calls it for a call that needs no approval, for a call tagged {@link autoApprovalNever}, or
   * for mode `"ask"`.
   * @param call - The call's record, with its arguments, effect, `autoApprovalTag`, and `approvalRuleArgument`.
   * @param mode - The session's mode, one of {@link modes}.
   * @returns A decision to approve the call, or `null` or `undefined` to ask a person.
   */
  decide(call: AgentToolCallRecord, mode: string): AutoApprovalDecision | null | undefined;
  /**
   * Says whether a session rule may approve one call.
   *
   * The session asks before it adds a rule for the call a person approves, and again each time the rule matches a
   * later call, so a change of this answer applies to rules that sessions already keep.
   * @param rule - The rule, of a kind the session knows, that matches the call.
   * @param call - The call's record.
   * @returns `true` to let the rule approve the call; any other value refuses it.
   */
  acceptsRule(rule: AgentApprovalRule, call: AgentToolCallRecord): boolean;
}

/** Options of {@link StandardApprovalModes}. */
export interface StandardApprovalModesOptions {
  /** The mode of a new session: `"ask"`, the default, or one of the allowed modes. */
  readonly defaultMode?: string;
  /** Labels by mode, replacing `"Auto-approve low risk"` and `"Auto-approve all"`. */
  readonly labels?: Readonly<Record<string, string>>;
  /** Descriptions by mode, replacing the built-in ones. */
  readonly descriptions?: Readonly<Record<string, string>>;
}

const standardApprovalModeLabels: Readonly<Record<string, string>> = {
  [lowRiskApprovalMode]: "Auto-approve low risk",
  [allApprovalMode]: "Auto-approve all",
};
const standardApprovalModeDescriptions: Readonly<Record<string, string>> = {
  [lowRiskApprovalMode]: "Approves calls the application marks low risk.",
  [allApprovalMode]: "Approves every call except those that always need a person.",
};

/**
 * Offers the `"low_risk"` and `"all"` approval modes, as the application allows.
 *
 * `"low_risk"` approves calls whose {@link ToolPolicy.autoApprovalTag} is `"low_risk"`. `"all"` approves every call
 * above the {@link autoApprovalNever} floor. A rule for a whole tool is accepted only for calls an allowed mode would
 * approve, so a rule never goes past the application's limit. A rule for one exact argument value is accepted
 * whenever any mode is allowed.
 *
 * @example
 * ```ts
 * const flow = createAgentSessionFlow(runner, "CodingAgent", {
 *   toolPolicies: {
 *     write_file: { effect: "idempotent_write", requiresApproval: true, autoApprovalTag: lowRiskApprovalMode },
 *     shell: { effect: "non_idempotent_write", approvalRuleArgument: "command" },
 *   },
 *   approvalModes: new StandardApprovalModes([lowRiskApprovalMode], { labels: { low_risk: "Accept edits" } }),
 * });
 * ```
 * @since 0.6.20
 */
export class StandardApprovalModes implements ApprovalModeProvider {
  private readonly allowed: readonly string[];
  private readonly initialMode: string;
  private readonly descriptors: readonly ApprovalModeDescriptor[];

  /**
   * Creates the provider.
   * @param allowed - The modes sessions may pick besides `"ask"`, from `"low_risk"` and `"all"`, in display order.
   * Empty turns every mode and rule off.
   * @param options - The default mode, labels, and descriptions. Defaults to mode `"ask"` and the built-in texts.
   * @throws {TypeError} When `allowed` holds an unknown or repeated mode, or `defaultMode` is neither `"ask"` nor
   * an allowed mode.
   */
  public constructor(allowed: readonly string[], options: StandardApprovalModesOptions = {}) {
    for (const mode of allowed) {
      if (!Object.hasOwn(standardApprovalModeLabels, mode)) {
        throw new TypeError(`StandardApprovalModes has no mode ${JSON.stringify(mode)}`);
      }
    }
    if (new Set(allowed).size !== allowed.length) {
      throw new TypeError("StandardApprovalModes allowed lists a mode twice");
    }
    const defaultMode = options.defaultMode ?? askApprovalMode;
    if (defaultMode !== askApprovalMode && !allowed.includes(defaultMode)) {
      throw new TypeError(`defaultMode ${JSON.stringify(defaultMode)} is not "ask" or an allowed mode`);
    }
    this.allowed = Object.freeze([...allowed]);
    this.initialMode = defaultMode;
    this.descriptors = Object.freeze(
      allowed.map((mode) =>
        Object.freeze({
          mode,
          label: ownValue(options.labels, mode) ?? standardApprovalModeLabels[mode] ?? mode,
          description: ownValue(options.descriptions, mode) ?? standardApprovalModeDescriptions[mode] ?? "",
        }),
      ),
    );
  }

  /**
   * Returns the allowed modes with their labels.
   * @returns One descriptor per allowed mode, in `allowed` order.
   */
  public modes(): readonly ApprovalModeDescriptor[] {
    return this.descriptors;
  }

  /**
   * Returns the mode of a new session.
   * @returns The constructor's `defaultMode`.
   */
  public defaultMode(): string {
    return this.initialMode;
  }

  /**
   * Approves a call that `mode` covers.
   * @param call - The call's record.
   * @param mode - The session's mode.
   * @returns A decision for `"all"`, and for `"low_risk"` on a call tagged `"low_risk"`; otherwise `null`.
   */
  public decide(call: AgentToolCallRecord, mode: string): AutoApprovalDecision | null {
    if (!this.allowed.includes(mode)) {
      return null;
    }
    return isCoveredByStandardMode(call, mode) ? {} : null;
  }

  /**
   * Accepts a rule within the allowed modes.
   * @param rule - The rule.
   * @param call - The call's record.
   * @returns `true` for an `"exact_argument"` rule when any mode is allowed, and for a `"tool"` rule when an
   * allowed mode would approve `call`.
   */
  public acceptsRule(rule: AgentApprovalRule, call: AgentToolCallRecord): boolean {
    if (this.allowed.length === 0) {
      return false;
    }
    if (rule.kind === exactArgumentApprovalRule) {
      return true;
    }
    return this.allowed.some((mode) => isCoveredByStandardMode(call, mode));
  }
}

function isCoveredByStandardMode(call: AgentToolCallRecord, mode: string): boolean {
  if (mode === allApprovalMode) {
    return true;
  }
  return mode === lowRiskApprovalMode && call.autoApprovalTag === lowRiskApprovalMode;
}

function ownValue(record: Readonly<Record<string, string>> | undefined, key: string): string | undefined {
  return record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined;
}

/**
 * Reports whether text can be an approval mode ID.
 * @param mode - The text.
 * @returns `true` for lowercase ASCII letters, digits, and underscores that start with a letter, at most 64
 * characters.
 * @since 0.6.20
 */
export function isValidApprovalMode(mode: string): boolean {
  return typeof mode === "string" && approvalModePattern.test(mode);
}

/**
 * Returns the provider's valid modes, without `"ask"` and without repeats.
 * @param provider - The provider, or `undefined`.
 * @returns The descriptors the session writes in {@link AgentState.approvalModes}. Empty when there is no provider
 * or its `modes()` throws.
 * @since 0.6.20
 */
export function offeredApprovalModes(provider: ApprovalModeProvider | undefined): ApprovalModeDescriptor[] {
  if (provider === undefined) {
    return [];
  }
  let descriptors: readonly ApprovalModeDescriptor[];
  try {
    descriptors = [...provider.modes()];
  } catch (error: unknown) {
    console.warn("dex-agents: ApprovalModeProvider.modes() threw; offering no modes:", error);
    return [];
  }
  const offered: ApprovalModeDescriptor[] = [];
  for (const descriptor of descriptors) {
    if (
      descriptor.mode === askApprovalMode ||
      !isValidApprovalMode(descriptor.mode) ||
      offered.some((existing) => existing.mode === descriptor.mode)
    ) {
      continue;
    }
    offered.push({ mode: descriptor.mode, label: descriptor.label, description: descriptor.description ?? "" });
  }
  return offered;
}

/**
 * Returns the policy a new session stores, so readers see its starting mode.
 * @param provider - `AgentSessionOptions.approvalModes`, or `undefined`.
 * @returns A policy with the provider's default mode and no rules, or `null` when there is no provider or the
 * default mode is `"ask"`.
 * @since 0.6.20
 */
export function initialApprovalPolicy(provider: ApprovalModeProvider | undefined): AgentApprovalPolicy | null {
  if (provider === undefined) {
    return null;
  }
  const mode = effectiveApprovalMode(provider, null);
  return mode === askApprovalMode ? null : { version: approvalPolicyVersion, mode, rules: [], nextRuleNumber: 1 };
}

/**
 * Returns the mode the session applies now.
 * @param provider - The session's provider.
 * @param policy - The `ApprovalPolicy` Attribute, or `null` when unset.
 * @returns The stored mode, or the provider's default when unset, when that mode is one the provider offers now;
 * otherwise `"ask"`. A layout version this release does not know also gives `"ask"`.
 * @since 0.6.20
 */
export function effectiveApprovalMode(provider: ApprovalModeProvider, policy: AgentApprovalPolicy | null): string {
  let mode: string;
  if (policy === null) {
    try {
      mode = provider.defaultMode();
    } catch (error: unknown) {
      console.warn("dex-agents: ApprovalModeProvider.defaultMode() threw:", error);
      return askApprovalMode;
    }
  } else if (policy.version !== approvalPolicyVersion) {
    return askApprovalMode;
  } else {
    mode = policy.mode;
  }
  return offeredApprovalModes(provider).some((descriptor) => descriptor.mode === mode) ? mode : askApprovalMode;
}

/**
 * Decides whether the session approves a call that needs approval on its own.
 *
 * The session calls it when it would raise the call's approval. Applications and tests may call it to preview a
 * decision.
 * @param provider - `AgentSessionOptions.approvalModes`, or `undefined`.
 * @param policy - The `ApprovalPolicy` Attribute, or `null` when unset.
 * @param call - The call's record. A call that needs no approval gives `null`.
 * @returns Which rule or mode approved the call, or `null` to ask a person.
 * @since 0.6.20
 */
export function decideAutoApproval(
  provider: ApprovalModeProvider | undefined,
  policy: AgentApprovalPolicy | null,
  call: AgentToolCallRecord,
): AgentAutoApproval | null {
  if (provider === undefined || !call.requiresApproval || call.autoApprovalTag === autoApprovalNever) {
    return null;
  }
  if (policy !== null && policy.version !== approvalPolicyVersion) {
    return null;
  }
  for (const rule of policy?.rules ?? []) {
    if (ruleMatchesCall(rule, call) && isRuleAccepted(provider, rule, call)) {
      return { source: ruleAutoApprovalSource, ruleId: rule.ruleId };
    }
  }
  const mode = effectiveApprovalMode(provider, policy);
  if (mode === askApprovalMode) {
    return null;
  }
  let decision: AutoApprovalDecision | null | undefined;
  try {
    decision = provider.decide(call, mode);
  } catch (error: unknown) {
    console.warn(`dex-agents: ApprovalModeProvider.decide() threw for ${call.toolCallId}; asking a person:`, error);
    return null;
  }
  if (decision === null || decision === undefined) {
    return null;
  }
  const reason =
    typeof decision.reason === "string"
      ? Array.from(decision.reason).slice(0, maxAutoApprovalReasonChars).join("")
      : "";
  return { source: modeAutoApprovalSource, mode, ...(reason === "" ? {} : { reason }) };
}

/**
 * Reports whether a rule of a known kind matches a call.
 * @param rule - The rule.
 * @param call - The call's record.
 * @returns `true` for a `"tool"` rule of the call's tool, and for an `"exact_argument"` rule whose value equals the
 * call's rule argument. `false` for a kind this release does not know.
 * @since 0.6.20
 */
export function ruleMatchesCall(rule: AgentApprovalRule, call: AgentToolCallRecord): boolean {
  if (rule.toolName !== call.toolName) {
    return false;
  }
  if (rule.kind === toolApprovalRule) {
    return true;
  }
  if (rule.kind === exactArgumentApprovalRule) {
    const value = ruleArgumentValue(call);
    return value !== null && value === rule.argumentValue;
  }
  return false;
}

/**
 * Returns the string value of the call's rule argument.
 * @param call - The call's record.
 * @returns The top-level argument named by `approvalRuleArgument` when the arguments are a JSON object and that
 * argument is a string; otherwise `null`.
 * @since 0.6.20
 */
export function ruleArgumentValue(call: AgentToolCallRecord): string | null {
  const argumentName = call.approvalRuleArgument;
  if (argumentName === undefined) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(call.arguments);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || !Object.hasOwn(parsed, argumentName)) {
    return null;
  }
  const value = (parsed as Record<string, unknown>)[argumentName];
  return typeof value === "string" ? value : null;
}

/** Who added a rule and when, for {@link newApprovalRule}. */
export interface NewApprovalRuleOptions {
  /** The approver's {@link ResolveInterruptInput.resolverName}, or absent. */
  readonly createdBy?: string;
  /** RFC 3339 UTC time. */
  readonly createdAt: string;
}

/**
 * Returns the policy with a new rule for a call a person approves, or `null`.
 * @param provider - `AgentSessionOptions.approvalModes`, or `undefined`.
 * @param policy - The `ApprovalPolicy` Attribute, or `null` when unset.
 * @param call - The call being approved.
 * @param kind - `"tool"` or `"exact_argument"`.
 * @param options - Who added the rule and when.
 * @returns The new policy; the unchanged policy when an equal rule already exists; or `null` when the session has no
 * provider, the call is tagged {@link autoApprovalNever}, the kind is unknown, the call has no string rule argument
 * for `"exact_argument"`, the value is longer than {@link maxApprovalRuleArgumentBytes}, the session already keeps
 * {@link maxApprovalRules} rules, the layout version is unknown, or the provider refuses the rule.
 * @since 0.6.20
 */
export function newApprovalRule(
  provider: ApprovalModeProvider | undefined,
  policy: AgentApprovalPolicy | null,
  call: AgentToolCallRecord,
  kind: string,
  options: NewApprovalRuleOptions,
): AgentApprovalPolicy | null {
  if (provider === undefined || call.autoApprovalTag === autoApprovalNever || !knownApprovalRuleKinds.includes(kind)) {
    return null;
  }
  const base = policy ?? basePolicy(provider);
  if (base.version !== approvalPolicyVersion || base.rules.length >= maxApprovalRules) {
    return null;
  }
  let argumentValue: string | null = null;
  if (kind === exactArgumentApprovalRule) {
    argumentValue = ruleArgumentValue(call);
    if (argumentValue === null || Buffer.byteLength(argumentValue, "utf8") > maxApprovalRuleArgumentBytes) {
      return null;
    }
  }
  const rule: AgentApprovalRule = {
    ruleId: `rule-${base.nextRuleNumber}`,
    kind,
    toolName: call.toolName,
    ...(argumentValue === null ? {} : { argumentValue }),
    ...(options.createdBy === undefined ? {} : { createdBy: options.createdBy }),
    createdAt: options.createdAt,
  };
  if (!isRuleAccepted(provider, rule, call)) {
    return null;
  }
  if (
    base.rules.some(
      (existing) =>
        existing.kind === rule.kind &&
        existing.toolName === rule.toolName &&
        (existing.argumentValue ?? null) === argumentValue,
    )
  ) {
    return base;
  }
  return {
    version: approvalPolicyVersion,
    mode: base.mode,
    rules: [...base.rules, rule],
    nextRuleNumber: base.nextRuleNumber + 1,
  };
}

/** The change `set_approval_policy` asks for, for {@link changedApprovalPolicy}. */
export interface ApprovalPolicyChange {
  /** The new mode, or `null` or absent to keep it. */
  readonly mode?: string | null;
  /** A rule to remove, or `null` or absent for none. */
  readonly removeRuleId?: string | null;
}

/**
 * Returns the policy after `set_approval_policy`, or `null` to refuse it.
 * @param provider - `AgentSessionOptions.approvalModes`, or `undefined`.
 * @param policy - The `ApprovalPolicy` Attribute, or `null` when unset.
 * @param change - The new mode, the rule to remove, or both.
 * @returns The new policy, or `null` when the session has no provider, both fields are `null`, the mode is neither
 * `"ask"` nor offered, the rule does not exist, or the layout version is unknown. Removing a rule of an unknown kind
 * is allowed.
 * @since 0.6.20
 */
export function changedApprovalPolicy(
  provider: ApprovalModeProvider | undefined,
  policy: AgentApprovalPolicy | null,
  change: ApprovalPolicyChange,
): AgentApprovalPolicy | null {
  const mode = change.mode ?? null;
  const removeRuleId = change.removeRuleId ?? null;
  if (provider === undefined || (mode === null && removeRuleId === null)) {
    return null;
  }
  const base = policy ?? basePolicy(provider);
  if (base.version !== approvalPolicyVersion) {
    return null;
  }
  let newMode = base.mode;
  if (mode !== null) {
    if (mode !== askApprovalMode && !offeredApprovalModes(provider).some((descriptor) => descriptor.mode === mode)) {
      return null;
    }
    newMode = mode;
  }
  let rules = base.rules;
  if (removeRuleId !== null) {
    rules = base.rules.filter((rule) => rule.ruleId !== removeRuleId);
    if (rules.length === base.rules.length) {
      return null;
    }
  }
  return { version: approvalPolicyVersion, mode: newMode, rules, nextRuleNumber: base.nextRuleNumber };
}

function basePolicy(provider: ApprovalModeProvider): AgentApprovalPolicy {
  return {
    version: approvalPolicyVersion,
    mode: effectiveApprovalMode(provider, null),
    rules: [],
    nextRuleNumber: 1,
  };
}

function isRuleAccepted(provider: ApprovalModeProvider, rule: AgentApprovalRule, call: AgentToolCallRecord): boolean {
  try {
    return provider.acceptsRule(rule, call) === true;
  } catch (error: unknown) {
    console.warn("dex-agents: ApprovalModeProvider.acceptsRule() threw:", error);
    return false;
  }
}
