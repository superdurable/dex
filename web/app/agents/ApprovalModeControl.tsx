// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { useEffect, useId, useRef, useState } from 'react';
import { ChevronUp, ShieldCheck, X } from 'lucide-react';
import { SESSION_COPY } from './copy';
import type { SessionActionInvoker } from './InterruptControls';
import { actionBlockedReason, setApprovalPolicyInput, type SessionControlContext } from './sessionActions';
import { effectiveApprovalMode } from './sessionModel';
import {
  ALL_APPROVAL_MODE,
  ASK_APPROVAL_MODE,
  SESSION_RPC,
  type AgentApprovalPolicyRecord,
  type AgentApprovalRuleRecord,
  type AgentSessionSchema,
  type ApprovalModeDescriptor,
} from './sessionSchema';
import { BlockedReason } from './WorkingAsChoice';

/** The composer's approval mode switch, with the session's rules and their remove buttons. */
export function ApprovalModeControl({
  schema,
  modes,
  policy,
  context,
  invoke,
  onActed,
}: {
  schema: AgentSessionSchema;
  /** The modes AgentState lists; ask is always offered too. */
  modes: readonly ApprovalModeDescriptor[];
  policy: AgentApprovalPolicyRecord | null;
  context: SessionControlContext;
  invoke: SessionActionInvoker;
  onActed: () => void;
}) {
  const [isOpen, setOpen] = useState(false);
  const [modeToConfirm, setModeToConfirm] = useState<ApprovalModeDescriptor | null>(null);
  const [busyKey, setBusyKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const groupName = useId();

  useEffect(() => {
    if (!isOpen) return undefined;
    const closeOutside = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', closeOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('mousedown', closeOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [isOpen]);

  const { mode: currentMode, notOffered } = effectiveApprovalMode(policy, modes);
  const options: ApprovalModeDescriptor[] = [
    { mode: ASK_APPROVAL_MODE, label: SESSION_COPY.askEveryTime, description: SESSION_COPY.askEveryTimeDescription },
    ...modes,
  ];
  const currentLabel = options.find((option) => option.mode === currentMode)?.label ?? SESSION_COPY.askEveryTime;
  const blockedReason = actionBlockedReason(SESSION_RPC.setApprovalPolicy, schema.setApprovalPolicy, context);
  const isDisabled = blockedReason !== null || busyKey !== '';
  const rules = policy?.rules ?? [];

  const changePolicy = async (key: string, input: Record<string, unknown>) => {
    setBusyKey(key);
    setError(null);
    try {
      const outcome = await invoke(schema.setApprovalPolicy, input);
      if (outcome.kind === 'done') {
        setModeToConfirm(null);
        onActed();
        return;
      }
      setError('message' in outcome ? outcome.message : SESSION_COPY.refused(SESSION_RPC.setApprovalPolicy));
      if (outcome.kind === 'unconfirmed') onActed();
    } finally {
      setBusyKey('');
    }
  };
  const chooseMode = (option: ApprovalModeDescriptor) => {
    if (option.mode === currentMode) return;
    if (option.mode === ALL_APPROVAL_MODE) {
      setModeToConfirm(option);
      return;
    }
    setModeToConfirm(null);
    void changePolicy(option.mode, setApprovalPolicyInput({ mode: option.mode }));
  };

  return (
    <div className="ses-approval" ref={rootRef}>
      <button
        aria-expanded={isOpen}
        aria-haspopup="dialog"
        className="ses-approval-toggle"
        data-mode={currentMode}
        onClick={() => setOpen(!isOpen)}
        title={SESSION_COPY.approvalModeTitle}
        type="button"
      >
        <ShieldCheck aria-hidden="true" size={13} strokeWidth={2.2} />
        {SESSION_COPY.approvalModeButton(currentLabel)}
        <ChevronUp aria-hidden="true" className="ses-approval-chevron" size={13} strokeWidth={2.2} />
      </button>
      {isOpen && (
        <div
          aria-label={SESSION_COPY.approvalModeTitle}
          className="ses-approval-pop"
          role="dialog"
          onKeyDown={(event) => {
            // Enter on a radio would submit the composer's message form.
            if (event.key === 'Enter' && event.target instanceof HTMLInputElement) event.preventDefault();
          }}
        >
          <div className="ses-approval-head">
            <b>{SESSION_COPY.approvalModeTitle}</b>
            <button aria-label={SESSION_COPY.close} className="ses-approval-close" onClick={() => setOpen(false)} type="button">
              <X aria-hidden="true" size={14} strokeWidth={2.2} />
            </button>
          </div>
          <fieldset className="ses-approval-modes" disabled={isDisabled}>
            <legend className="sr-only">{SESSION_COPY.approvalModeTitle}</legend>
            {options.map((option) => (
              <label
                className="ses-approval-option"
                data-selected={option.mode === currentMode ? 'true' : undefined}
                key={option.mode}
              >
                <input
                  checked={option.mode === currentMode}
                  disabled={isDisabled}
                  name={groupName}
                  onChange={() => chooseMode(option)}
                  type="radio"
                  value={option.mode}
                />
                <span className="ses-approval-words">
                  <span className="ses-approval-label">
                    {busyKey === option.mode ? SESSION_COPY.approvalModeChanging : option.label}
                  </span>
                  {option.description && <small>{option.description}</small>}
                </span>
              </label>
            ))}
          </fieldset>
          {notOffered !== null && <p className="agc-note">{SESSION_COPY.approvalModeNotOffered(notOffered)}</p>}
          {modeToConfirm && (
            <div className="ses-approval-confirm" role="alert">
              <p>{SESSION_COPY.approvalModeAllWarning}</p>
              <div className="agc-buttons">
                <button
                  className="agc-danger"
                  disabled={isDisabled}
                  onClick={() => void changePolicy(modeToConfirm.mode, setApprovalPolicyInput({ mode: modeToConfirm.mode }))}
                  type="button"
                >
                  {busyKey === modeToConfirm.mode
                    ? SESSION_COPY.approvalModeChanging
                    : SESSION_COPY.approvalModeConfirm(modeToConfirm.label)}
                </button>
                <button className="agc-secondary" onClick={() => setModeToConfirm(null)} type="button">
                  {SESSION_COPY.cancel}
                </button>
              </div>
            </div>
          )}
          {blockedReason && <BlockedReason reason={blockedReason} />}
          <section className="ses-approval-rules" aria-label={SESSION_COPY.approvalRulesHeading}>
            <b className="ses-approval-subhead">{SESSION_COPY.approvalRulesHeading}</b>
            {rules.length === 0
              ? <p className="agc-note">{SESSION_COPY.approvalRulesEmpty}</p>
              : (
                <ul>
                  {rules.map((rule) => (
                    <ApprovalRuleRow
                      isDisabled={isDisabled}
                      isRemoving={busyKey === rule.ruleId}
                      key={rule.ruleId}
                      rule={rule}
                      onRemove={() => void changePolicy(rule.ruleId, setApprovalPolicyInput({ removeRuleId: rule.ruleId }))}
                    />
                  ))}
                </ul>
              )}
          </section>
          {error && <p className="agc-error" role="status">{error}</p>}
        </div>
      )}
    </div>
  );
}

function ApprovalRuleRow({
  rule,
  isDisabled,
  isRemoving,
  onRemove,
}: {
  rule: AgentApprovalRuleRecord;
  isDisabled: boolean;
  isRemoving: boolean;
  onRemove: () => void;
}) {
  const isKnownKind = rule.kind === 'tool' || (rule.kind === 'exact_argument' && rule.argumentValue !== null);
  const name = isKnownKind ? rule.argumentValue ?? rule.toolName : rule.ruleId;
  return (
    <li className="ses-approval-rule" data-kind={rule.kind}>
      <span className="ses-approval-words">
        {isKnownKind ? (
          <span className="ses-approval-label">
            {rule.toolName}{' '}
            {rule.kind === 'exact_argument'
              ? <code className="ses-code">{rule.argumentValue}</code>
              : <span className="ses-approval-every">{SESSION_COPY.approvalRuleEveryCall}</span>}
          </span>
        ) : (
          <>
            <span className="ses-approval-label">{SESSION_COPY.approvalRuleUnknownKind}</span>
            <code className="ses-code ses-approval-raw">{rule.rawText}</code>
          </>
        )}
        {rule.createdBy && <small>{SESSION_COPY.approvalRuleCreatedBy(rule.createdBy)}</small>}
      </span>
      <button
        aria-label={SESSION_COPY.removeApprovalRuleLabel(name)}
        className="agc-danger ses-approval-remove"
        disabled={isDisabled}
        onClick={onRemove}
        type="button"
      >
        {isRemoving ? SESSION_COPY.working : SESSION_COPY.removeApprovalRule}
      </button>
    </li>
  );
}
