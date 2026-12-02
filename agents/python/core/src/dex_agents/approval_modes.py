# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""Approval modes and approval rules: which calls a session approves without asking.

A session asks a person to approve every call whose ``ToolPolicy`` requires
it. An application that passes an ``ApprovalModeProvider`` in
``AgentSessionOptions.approval_modes`` lets the people who operate a session
pick an approval mode, such as one that approves file edits, and keep approval
rules, such as "don't ask again for ``git status`` in this session". The
session decides when it would raise the approval, in this order:

1. A call whose ``ToolPolicy.auto_approval_tag`` is ``AUTO_APPROVAL_NEVER``
   waits for a person. No provider can change that.
2. A session rule that matches the call, and that the provider accepts for
   it, approves it.
3. The provider's ``decide`` approves it under the session's mode.
4. Otherwise the call waits for a person, as without a provider.

``StandardApprovalModes`` implements the common case.

.. versionadded:: 0.6.20
"""

from __future__ import annotations

import json
import logging
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Protocol, runtime_checkable

from dex_agents.values import (
    AgentApprovalPolicy,
    AgentApprovalRule,
    AgentAutoApproval,
    AgentToolCall,
    ApprovalModeDescriptor,
)

_LOGGER = logging.getLogger(__name__)

#: The mode that asks a person for every call. Every session offers it.
ASK_APPROVAL_MODE = "ask"

#: ``ToolPolicy.auto_approval_tag`` that makes every call of a tool wait for a person.
AUTO_APPROVAL_NEVER = "never"

#: ``StandardApprovalModes`` mode, and tag, for calls the application marks low risk.
LOW_RISK_APPROVAL_MODE = "low_risk"

#: ``StandardApprovalModes`` mode that approves every call above the floor.
ALL_APPROVAL_MODE = "all"

#: ``AgentApprovalRule.kind`` that approves every call of one tool.
TOOL_APPROVAL_RULE = "tool"

#: ``AgentApprovalRule.kind`` that approves calls whose rule argument has one exact value.
EXACT_ARGUMENT_APPROVAL_RULE = "exact_argument"

#: ``AgentAutoApproval.source`` of a call that a session rule approved.
RULE_AUTO_APPROVAL_SOURCE = "rule"

#: ``AgentAutoApproval.source`` of a call that the session's approval mode approved.
MODE_AUTO_APPROVAL_SOURCE = "mode"

#: The ``AgentApprovalPolicy.version`` this release reads and writes.
APPROVAL_POLICY_VERSION = 1

#: The most rules one session keeps; adding one more is refused.
MAX_APPROVAL_RULES = 100

#: The longest ``exact_argument`` value, in UTF-8 bytes, that a rule may hold.
MAX_APPROVAL_RULE_ARGUMENT_BYTES = 4096

#: The longest ``AgentAutoApproval.reason``, in characters; the session cuts longer text.
MAX_AUTO_APPROVAL_REASON_CHARS = 500

_MODE_PATTERN = re.compile(r"[a-z][a-z0-9_]{0,63}")
_KNOWN_RULE_KINDS = (TOOL_APPROVAL_RULE, EXACT_ARGUMENT_APPROVAL_RULE)


@dataclass(frozen=True, kw_only=True)
class AutoApprovalDecision:
    """Approve one call without asking, as ``ApprovalModeProvider.decide`` returns it.

    Attributes:
        reason: Optional text on why the mode approves the call, stored in
            ``AgentAutoApproval.reason``. The session keeps the first
            ``MAX_AUTO_APPROVAL_REASON_CHARS`` characters.

    .. versionadded:: 0.6.20
    """

    reason: str | None = None


@runtime_checkable
class ApprovalModeProvider(Protocol):
    """Decide which calls that need approval a session approves on its own.

    Pass one in ``AgentSessionOptions.approval_modes``. The session calls it
    inside the Step that would raise a call's approval, so each method must be
    fast, must not do I/O, and must return the same answer for the same input.
    A method that raises counts as "ask a person"; the session logs it.
    ``StandardApprovalModes`` implements the common case; implement this
    protocol for anything else, such as a classifier.

    Example:
        >>> class ReadOnlyHours:
        ...     def modes(self):
        ...         return [ApprovalModeDescriptor(mode="trusted", label="Trusted")]
        ...     def default_mode(self):
        ...         return ASK_APPROVAL_MODE
        ...     def decide(self, call, mode):
        ...         return AutoApprovalDecision() if mode == "trusted" else None
        ...     def accepts_rule(self, rule, call):
        ...         return True

    .. versionadded:: 0.6.20
    """

    def modes(self) -> Sequence[ApprovalModeDescriptor]:
        """Return the modes the session offers besides ``"ask"``, in display order.

        Returns:
            The offered modes. A mode whose ID is ``"ask"`` or not a valid mode
            ID is dropped.
        """
        ...

    def default_mode(self) -> str:
        """Return the mode of a session nobody has changed.

        Returns:
            ``"ask"`` or one of ``modes()``. Anything else counts as ``"ask"``.
        """
        ...

    def decide(self, call: AgentToolCall, mode: str) -> AutoApprovalDecision | None:
        """Decide whether the session's mode approves one call.

        The session never calls it for a call that needs no approval, for a
        call tagged ``AUTO_APPROVAL_NEVER``, or for mode ``"ask"``.

        Args:
            call: The call's record, with its arguments, effect,
                ``auto_approval_tag``, and ``approval_rule_argument``.
            mode: The session's mode, one of ``modes()``.

        Returns:
            A decision to approve the call, or ``None`` to ask a person.
        """
        ...

    def accepts_rule(self, rule: AgentApprovalRule, call: AgentToolCall) -> bool:
        """Say whether a session rule may approve one call.

        The session asks before it adds a rule for the call a person approves,
        and again each time the rule matches a later call, so a change of this
        answer applies to rules that sessions already keep.

        Args:
            rule: The rule, of a kind the session knows, that matches the call.
            call: The call's record.

        Returns:
            ``True`` to let the rule approve the call.
        """
        ...


class StandardApprovalModes:
    """Offer ``"low_risk"`` and ``"all"`` approval modes, as the application allows.

    ``"low_risk"`` approves calls whose ``ToolPolicy.auto_approval_tag`` is
    ``"low_risk"``. ``"all"`` approves every call above the floor. A rule for a
    whole tool is accepted only for calls an allowed mode would approve, so a
    rule never goes past the application's limit. A rule for one exact argument
    value is accepted whenever any mode is allowed.

    Example:
        >>> AgentSessionOptions(
        ...     tool_policies={
        ...         "write_file": ToolPolicy(
        ...             ToolEffect.IDEMPOTENT_WRITE,
        ...             requires_approval=True,
        ...             auto_approval_tag=LOW_RISK_APPROVAL_MODE,
        ...         ),
        ...         "shell": ToolPolicy(
        ...             ToolEffect.NON_IDEMPOTENT_WRITE, approval_rule_argument="command"
        ...         ),
        ...     },
        ...     approval_modes=StandardApprovalModes(
        ...         allowed=[LOW_RISK_APPROVAL_MODE], labels={"low_risk": "Accept edits"}
        ...     ),
        ... )

    Args:
        allowed: The modes sessions may pick besides ``"ask"``, from
            ``"low_risk"`` and ``"all"``, in display order. Empty turns every
            mode and rule off.
        default_mode: The mode of a new session: ``"ask"``, the default, or
            one of ``allowed``.
        labels: Labels by mode, replacing ``"Auto-approve low risk"`` and
            ``"Auto-approve all"``.
        descriptions: Descriptions by mode, replacing the built-in ones.

    Raises:
        ValueError: If ``allowed`` holds an unknown or repeated mode, or
            ``default_mode`` is neither ``"ask"`` nor in ``allowed``.

    .. versionadded:: 0.6.20
    """

    _LABELS: Mapping[str, str] = {
        LOW_RISK_APPROVAL_MODE: "Auto-approve low risk",
        ALL_APPROVAL_MODE: "Auto-approve all",
    }
    _DESCRIPTIONS: Mapping[str, str] = {
        LOW_RISK_APPROVAL_MODE: "Approves calls the application marks low risk.",
        ALL_APPROVAL_MODE: "Approves every call except those that always need a person.",
    }

    def __init__(
        self,
        allowed: Sequence[str],
        *,
        default_mode: str = ASK_APPROVAL_MODE,
        labels: Mapping[str, str] | None = None,
        descriptions: Mapping[str, str] | None = None,
    ) -> None:
        allowed = list(allowed)
        for mode in allowed:
            if mode not in self._LABELS:
                raise ValueError(f"StandardApprovalModes has no mode {mode!r}")
        if len(set(allowed)) != len(allowed):
            raise ValueError("StandardApprovalModes allowed lists a mode twice")
        if default_mode != ASK_APPROVAL_MODE and default_mode not in allowed:
            raise ValueError(f"default_mode {default_mode!r} is not 'ask' or an allowed mode")
        self._allowed = tuple(allowed)
        self._default_mode = default_mode
        labels = labels or {}
        descriptions = descriptions or {}
        self._descriptors = tuple(
            ApprovalModeDescriptor(
                mode=mode,
                label=labels.get(mode, self._LABELS[mode]),
                description=descriptions.get(mode, self._DESCRIPTIONS[mode]),
            )
            for mode in allowed
        )

    def modes(self) -> Sequence[ApprovalModeDescriptor]:
        """Return the allowed modes with their labels.

        Returns:
            One descriptor per allowed mode, in ``allowed`` order.
        """
        return self._descriptors

    def default_mode(self) -> str:
        """Return the mode of a new session.

        Returns:
            The constructor's ``default_mode``.
        """
        return self._default_mode

    def decide(self, call: AgentToolCall, mode: str) -> AutoApprovalDecision | None:
        """Approve a call that ``mode`` covers.

        Args:
            call: The call's record.
            mode: The session's mode.

        Returns:
            A decision for ``"all"``, and for ``"low_risk"`` on a call tagged
            ``"low_risk"``; otherwise ``None``.
        """
        if mode not in self._allowed:
            return None
        return AutoApprovalDecision() if self._covers(call, mode) else None

    def accepts_rule(self, rule: AgentApprovalRule, call: AgentToolCall) -> bool:
        """Accept a rule within the allowed modes.

        Args:
            rule: The rule.
            call: The call's record.

        Returns:
            ``True`` for an ``"exact_argument"`` rule when any mode is allowed,
            and for a ``"tool"`` rule when an allowed mode would approve
            ``call``.
        """
        if not self._allowed:
            return False
        if rule.kind == EXACT_ARGUMENT_APPROVAL_RULE:
            return True
        return any(self._covers(call, mode) for mode in self._allowed)

    @staticmethod
    def _covers(call: AgentToolCall, mode: str) -> bool:
        if mode == ALL_APPROVAL_MODE:
            return True
        return mode == LOW_RISK_APPROVAL_MODE and call.auto_approval_tag == LOW_RISK_APPROVAL_MODE


def is_valid_approval_mode(mode: str) -> bool:
    """Report whether text can be an approval mode ID.

    Args:
        mode: The text.

    Returns:
        ``True`` for lowercase letters, digits, and underscores that start
        with a letter, at most 64 characters.

    .. versionadded:: 0.6.20
    """
    return _MODE_PATTERN.fullmatch(mode) is not None


def offered_approval_modes(provider: ApprovalModeProvider | None) -> list[ApprovalModeDescriptor]:
    """Return the provider's valid modes, without ``"ask"`` and without repeats.

    Args:
        provider: The provider, or ``None``.

    Returns:
        The descriptors the session writes in ``AgentState.approval_modes``.
        Empty when there is no provider or its ``modes()`` raises.

    .. versionadded:: 0.6.20
    """
    if provider is None:
        return []
    try:
        descriptors = list(provider.modes())
    except Exception:
        _LOGGER.warning("ApprovalModeProvider.modes() raised; offering no modes", exc_info=True)
        return []
    offered: list[ApprovalModeDescriptor] = []
    for descriptor in descriptors:
        if (
            descriptor.mode == ASK_APPROVAL_MODE
            or not is_valid_approval_mode(descriptor.mode)
            or any(existing.mode == descriptor.mode for existing in offered)
        ):
            continue
        offered.append(descriptor)
    return offered


def effective_approval_mode(
    provider: ApprovalModeProvider, policy: AgentApprovalPolicy | None
) -> str:
    """Return the mode the session applies now.

    Args:
        provider: The session's provider.
        policy: The ``ApprovalPolicy`` Attribute, or ``None`` when unset.

    Returns:
        The stored mode, or the provider's default when unset, when that mode
        is one the provider offers now; otherwise ``"ask"``. A layout version
        this release does not know also gives ``"ask"``.

    .. versionadded:: 0.6.20
    """
    if policy is None:
        try:
            mode = provider.default_mode()
        except Exception:
            _LOGGER.warning("ApprovalModeProvider.default_mode() raised", exc_info=True)
            return ASK_APPROVAL_MODE
    elif policy.version != APPROVAL_POLICY_VERSION:
        return ASK_APPROVAL_MODE
    else:
        mode = policy.mode
    offered = {descriptor.mode for descriptor in offered_approval_modes(provider)}
    return mode if mode in offered else ASK_APPROVAL_MODE


def initial_approval_policy(provider: ApprovalModeProvider | None) -> AgentApprovalPolicy | None:
    """Return the policy a new session stores, so readers see its starting mode.

    Args:
        provider: ``AgentSessionOptions.approval_modes``, or ``None``.

    Returns:
        A policy with the provider's default mode and no rules, or ``None``
        when there is no provider or the default mode is ``"ask"``.

    .. versionadded:: 0.6.20
    """
    if provider is None:
        return None
    mode = effective_approval_mode(provider, None)
    return None if mode == ASK_APPROVAL_MODE else AgentApprovalPolicy(mode=mode)


def decide_auto_approval(
    provider: ApprovalModeProvider | None,
    policy: AgentApprovalPolicy | None,
    call: AgentToolCall,
) -> AgentAutoApproval | None:
    """Decide whether the session approves a call that needs approval on its own.

    The session calls it when it would raise the call's approval. Applications
    and tests may call it to preview a decision.

    Args:
        provider: ``AgentSessionOptions.approval_modes``, or ``None``.
        policy: The ``ApprovalPolicy`` Attribute, or ``None`` when unset.
        call: The call's record. A call that needs no approval gives ``None``.

    Returns:
        Which rule or mode approved the call, or ``None`` to ask a person.

    .. versionadded:: 0.6.20
    """
    if (
        provider is None
        or not call.requires_approval
        or call.auto_approval_tag == AUTO_APPROVAL_NEVER
    ):
        return None
    if policy is not None and policy.version != APPROVAL_POLICY_VERSION:
        return None
    for rule in [] if policy is None else policy.rules:
        if rule_matches_call(rule, call) and _accepts_rule(provider, rule, call):
            return AgentAutoApproval(source=RULE_AUTO_APPROVAL_SOURCE, rule_id=rule.rule_id)
    mode = effective_approval_mode(provider, policy)
    if mode == ASK_APPROVAL_MODE:
        return None
    try:
        decision = provider.decide(call, mode)
    except Exception:
        _LOGGER.warning(
            "ApprovalModeProvider.decide() raised for %s; asking a person",
            call.tool_call_id,
            exc_info=True,
        )
        return None
    if decision is None:
        return None
    reason = decision.reason
    if reason is not None:
        reason = reason[:MAX_AUTO_APPROVAL_REASON_CHARS] or None
    return AgentAutoApproval(source=MODE_AUTO_APPROVAL_SOURCE, mode=mode, reason=reason)


def rule_matches_call(rule: AgentApprovalRule, call: AgentToolCall) -> bool:
    """Report whether a rule of a known kind matches a call.

    Args:
        rule: The rule.
        call: The call's record.

    Returns:
        ``True`` for a ``"tool"`` rule of the call's tool, and for an
        ``"exact_argument"`` rule whose value equals the call's rule argument.
        ``False`` for a kind this release does not know.

    .. versionadded:: 0.6.20
    """
    if rule.tool_name != call.tool_name:
        return False
    if rule.kind == TOOL_APPROVAL_RULE:
        return True
    if rule.kind == EXACT_ARGUMENT_APPROVAL_RULE:
        value = rule_argument_value(call)
        return value is not None and value == rule.argument_value
    return False


def rule_argument_value(call: AgentToolCall) -> str | None:
    """Return the string value of the call's rule argument.

    Args:
        call: The call's record.

    Returns:
        The top-level argument named by ``approval_rule_argument`` when the
        arguments are a JSON object and that argument is a string; otherwise
        ``None``.

    .. versionadded:: 0.6.20
    """
    if call.approval_rule_argument is None:
        return None
    try:
        arguments = json.loads(call.arguments)
    except ValueError:
        return None
    if not isinstance(arguments, dict):
        return None
    value = arguments.get(call.approval_rule_argument)
    return value if isinstance(value, str) else None


def new_approval_rule(
    provider: ApprovalModeProvider | None,
    policy: AgentApprovalPolicy | None,
    call: AgentToolCall,
    kind: str,
    *,
    created_by: str | None,
    created_at: str,
) -> AgentApprovalPolicy | None:
    """Return the policy with a new rule for a call a person approves, or ``None``.

    Args:
        provider: ``AgentSessionOptions.approval_modes``, or ``None``.
        policy: The ``ApprovalPolicy`` Attribute, or ``None`` when unset.
        call: The call being approved.
        kind: ``"tool"`` or ``"exact_argument"``.
        created_by: The approver's ``resolver_name``, or ``None``.
        created_at: RFC 3339 UTC time.

    Returns:
        The new policy, or ``None`` when the session has no provider, the call
        is tagged ``AUTO_APPROVAL_NEVER``, the kind is unknown, the call has
        no string rule argument for ``"exact_argument"``, the value is longer
        than ``MAX_APPROVAL_RULE_ARGUMENT_BYTES``, the session already keeps
        ``MAX_APPROVAL_RULES`` rules, the layout version is unknown, or the
        provider refuses the rule.

    .. versionadded:: 0.6.20
    """
    if provider is None or call.auto_approval_tag == AUTO_APPROVAL_NEVER:
        return None
    if kind not in _KNOWN_RULE_KINDS:
        return None
    base = policy if policy is not None else _initial_policy(provider)
    if base.version != APPROVAL_POLICY_VERSION or len(base.rules) >= MAX_APPROVAL_RULES:
        return None
    argument_value = None
    if kind == EXACT_ARGUMENT_APPROVAL_RULE:
        argument_value = rule_argument_value(call)
        if argument_value is None:
            return None
        if len(argument_value.encode("utf-8", "surrogatepass")) > MAX_APPROVAL_RULE_ARGUMENT_BYTES:
            return None
    rule = AgentApprovalRule(
        rule_id=f"rule-{base.next_rule_number}",
        kind=kind,
        tool_name=call.tool_name,
        argument_value=argument_value,
        created_by=created_by,
        created_at=created_at,
    )
    if not _accepts_rule(provider, rule, call):
        return None
    if any(
        existing.kind == rule.kind
        and existing.tool_name == rule.tool_name
        and existing.argument_value == rule.argument_value
        for existing in base.rules
    ):
        return base
    return AgentApprovalPolicy(
        version=APPROVAL_POLICY_VERSION,
        mode=base.mode,
        rules=[*base.rules, rule],
        next_rule_number=base.next_rule_number + 1,
    )


def changed_approval_policy(
    provider: ApprovalModeProvider | None,
    policy: AgentApprovalPolicy | None,
    *,
    mode: str | None,
    remove_rule_id: str | None,
) -> AgentApprovalPolicy | None:
    """Return the policy after ``set_approval_policy``, or ``None`` to refuse it.

    Args:
        provider: ``AgentSessionOptions.approval_modes``, or ``None``.
        policy: The ``ApprovalPolicy`` Attribute, or ``None`` when unset.
        mode: The new mode, or ``None`` to keep it.
        remove_rule_id: A rule to remove, or ``None``.

    Returns:
        The new policy, or ``None`` when the session has no provider, both
        arguments are ``None``, the mode is neither ``"ask"`` nor offered, the
        rule does not exist, or the layout version is unknown. Removing a rule
        of an unknown kind is allowed.

    .. versionadded:: 0.6.20
    """
    if provider is None or (mode is None and remove_rule_id is None):
        return None
    base = policy if policy is not None else _initial_policy(provider)
    if base.version != APPROVAL_POLICY_VERSION:
        return None
    new_mode = base.mode
    if mode is not None:
        offered = {descriptor.mode for descriptor in offered_approval_modes(provider)}
        if mode != ASK_APPROVAL_MODE and mode not in offered:
            return None
        new_mode = mode
    rules = base.rules
    if remove_rule_id is not None:
        rules = [rule for rule in base.rules if rule.rule_id != remove_rule_id]
        if len(rules) == len(base.rules):
            return None
    return AgentApprovalPolicy(
        version=APPROVAL_POLICY_VERSION,
        mode=new_mode,
        rules=rules,
        next_rule_number=base.next_rule_number,
    )


def _initial_policy(provider: ApprovalModeProvider) -> AgentApprovalPolicy:
    return AgentApprovalPolicy(mode=effective_approval_mode(provider, None))


def _accepts_rule(
    provider: ApprovalModeProvider, rule: AgentApprovalRule, call: AgentToolCall
) -> bool:
    try:
        return provider.accepts_rule(rule, call) is True
    except Exception:
        _LOGGER.warning("ApprovalModeProvider.accepts_rule() raised", exc_info=True)
        return False
