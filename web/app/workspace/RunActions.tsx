// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { ChevronDown, CircleSlash, Lock } from 'lucide-react';
import type { FlowV2Action } from '@superdurable/flow-definition-renderer';
import { v2ActionUserFields } from '../catalog/definitionContract';
import { SESSION_COPY } from '../agents/copy';
import { BlockedReason, WorkingAsSelect, type WorkingAsChoice } from '../agents/WorkingAsChoice';
import { RUN_COPY } from './runCopy';

export interface ActionState {
  kind: 'ready' | 'needs-permission' | 'unavailable';
  note: string;
}

/** Whether an Action can be taken now, and if not, why, in words a reader can act on. */
export function actionState(
  action: FlowV2Action,
  eligible: ReadonlySet<string>,
  workQueuePermissions: readonly string[],
  isActive: boolean,
): ActionState {
  if (!isActive) return { kind: 'unavailable', note: 'The run is no longer active' };
  if (!eligible.has(action.rpcName)) return { kind: 'unavailable', note: 'Not offered in the current state' };
  if (!workQueuePermissions.includes(action.requiredPermission)) {
    return { kind: 'needs-permission', note: SESSION_COPY.chooseWorkingAs(action.requiredPermission) };
  }
  return { kind: 'ready', note: `Available to ${action.requiredPermission}` };
}

/** One click's permission: set when only Working as locks the Action and exactly one offered permission runs it. */
export function oneClickPermission(
  action: FlowV2Action,
  state: ActionState,
  offered: readonly string[],
): string {
  if (state.kind !== 'needs-permission') return '';
  const candidates = offered.filter((permission) => permission === action.requiredPermission);
  return candidates.length === 1 ? candidates[0] : '';
}

/** Only one Action may be filled; a definition that marks several keeps the first. */
export function primaryActionRPCName(actions: readonly FlowV2Action[]): string {
  return actions.find((action) => action.primary === true)?.rpcName ?? '';
}

interface BlockedGroup {
  id: string;
  note: string;
  labels: string[];
}

/** One row of Action buttons; at most one Action's form or confirm panel is open below it. */
export function RunActions({
  actions, stateOf, busyRPCName, renderFields, onInvoke, workingAs = null, isWaitingForDefinition = false,
}: {
  actions: readonly FlowV2Action[];
  stateOf: (action: FlowV2Action) => ActionState;
  /** The host's Working as; without one, a locked Action only says why. */
  workingAs?: WorkingAsChoice | null;
  busyRPCName: string;
  /** True while the Flow type's newer definition loads; every Action waits for it, and its form keeps its input. */
  isWaitingForDefinition?: boolean;
  /** The inputs of one Action's form; values live with the caller so they survive folding. */
  renderFields: (action: FlowV2Action) => ReactNode;
  /** Resolves true when the Action ran; asPermission is the Working as just chosen by the click. */
  onInvoke: (action: FlowV2Action, asPermission?: string) => Promise<boolean>;
}) {
  const baseId = useId();
  const [openRPCName, setOpenRPCName] = useState('');
  const [changingRPCName, setChangingRPCName] = useState('');
  const triggers = useRef(new Map<string, HTMLButtonElement>());
  const panelRef = useRef<HTMLDivElement | null>(null);
  const primaryRPCName = primaryActionRPCName(actions);
  const isActionBusy = (rpcName: string) => isWaitingForDefinition || busyRPCName === rpcName;

  const entries = actions.map((action, index) => {
    const state = stateOf(action);
    return {
      action,
      index,
      state,
      asPermission: workingAs ? oneClickPermission(action, state, workingAs.options) : '',
      userFields: v2ActionUserFields(action),
    };
  });
  const opened = entries.find((entry) => entry.action.rpcName === openRPCName && entry.state.kind === 'ready');
  const openedRPCName = opened?.action.rpcName ?? '';

  // A refresh that takes the open Action away also folds its panel.
  useEffect(() => {
    if (openRPCName !== '' && openedRPCName === '') setOpenRPCName('');
  }, [openRPCName, openedRPCName]);

  useEffect(() => {
    if (openedRPCName === '') return;
    const target = panelRef.current?.querySelector<HTMLElement>('[data-autofocus], input, select, textarea, button');
    target?.focus();
  }, [openedRPCName]);

  const blockedGroups: BlockedGroup[] = [];
  const blockedGroupIdByNote = new Map<string, string>();
  for (const entry of entries) {
    if (entry.state.kind === 'ready' || entry.asPermission !== '') continue;
    let group = blockedGroups.find((candidate) => candidate.note === entry.state.note);
    if (!group) {
      group = { id: `${baseId}-why-${blockedGroups.length}`, note: entry.state.note, labels: [] };
      blockedGroups.push(group);
      blockedGroupIdByNote.set(group.note, group.id);
    }
    group.labels.push(entry.action.label);
  }

  function close(rpcName: string) {
    setOpenRPCName('');
    triggers.current.get(rpcName)?.focus();
  }

  async function run(action: FlowV2Action) {
    if (await onInvoke(action)) close(action.rpcName);
  }

  function closeOnEscape(event: KeyboardEvent) {
    if (event.key !== 'Escape' || openedRPCName === '') return;
    event.stopPropagation();
    close(openedRPCName);
  }

  const panelId = (index: number) => `${baseId}-panel-${index}`;
  const headingId = (index: number) => `${baseId}-heading-${index}`;
  const asLineId = (index: number) => `${baseId}-as-${index}`;

  return (
    <div className="sc-action-area" onKeyDown={closeOnEscape}>
      <div className="sc-action-row">
        {entries.map(({ action, index, state, asPermission, userFields }) => {
          const opensPanel = userFields.length > 0 || action.confirm === true;
          const isBusy = isActionBusy(action.rpcName);
          const isOpen = openedRPCName === action.rpcName;
          const isOneClick = asPermission !== '';
          const isReady = state.kind === 'ready' || isOneClick;
          const BlockedIcon = state.kind === 'needs-permission' ? Lock : CircleSlash;
          const button = (
            <button
              aria-controls={isReady && opensPanel && isOpen ? panelId(index) : undefined}
              aria-describedby={isOneClick
                ? asLineId(index)
                : isReady ? undefined : blockedGroupIdByNote.get(state.note)}
              aria-disabled={isReady ? undefined : true}
              aria-expanded={isReady && opensPanel ? isOpen : undefined}
              className="sc-action-button"
              data-primary={action.rpcName === primaryRPCName ? 'true' : undefined}
              data-state={isReady ? 'ready' : state.kind}
              disabled={isReady && !opensPanel && isBusy}
              onClick={() => {
                if (!isReady) return;
                if (isOneClick) {
                  // Working as is a hint the click makes for the person; the server still decides.
                  workingAs?.choose(asPermission);
                  setChangingRPCName('');
                  setOpenRPCName(opensPanel ? action.rpcName : '');
                  if (!opensPanel) void onInvoke(action, asPermission);
                  return;
                }
                if (opensPanel) {
                  setOpenRPCName(isOpen ? '' : action.rpcName);
                  return;
                }
                setOpenRPCName('');
                void onInvoke(action);
              }}
              ref={(element) => {
                if (element) triggers.current.set(action.rpcName, element);
                else triggers.current.delete(action.rpcName);
              }}
              title={isReady ? undefined : state.note}
              type="button"
            >
              {!isReady && <BlockedIcon aria-hidden="true" size={14} strokeWidth={2.2} />}
              <span>{isBusy && !opensPanel ? RUN_COPY.working : action.label}</span>
              {isReady && opensPanel && (
                <ChevronDown aria-hidden="true" className="sc-action-chevron" size={15} strokeWidth={2.2} />
              )}
            </button>
          );
          // One wrapper for every Action, so the button keeps its focus when the line goes.
          return (
            <span className="sc-action-slot" key={action.rpcName}>
              {button}
              {isOneClick && workingAs && <span className="sc-action-as" id={asLineId(index)}>
                {changingRPCName === action.rpcName ? (
                  <WorkingAsSelect choice={workingAs} onDone={() => setChangingRPCName('')} />
                ) : (
                  <>
                    <span>{RUN_COPY.asPermission(asPermission)}</span>
                    <span aria-hidden="true"> · </span>
                    <button
                      aria-label={RUN_COPY.changeWorkingAsFor(action.label)}
                      className="sc-action-as-change"
                      onClick={() => setChangingRPCName(action.rpcName)}
                      type="button"
                    >
                      {RUN_COPY.changeWorkingAs}
                    </button>
                  </>
                )}
              </span>}
            </span>
          );
        })}
      </div>

      {opened && (
        <div
          aria-labelledby={headingId(opened.index)}
          className="sc-action-panel"
          id={panelId(opened.index)}
          ref={panelRef}
          role="region"
        >
          {opened.userFields.length > 0 ? (
            <form
              className="sc-action-form"
              onSubmit={(event) => {
                event.preventDefault();
                void run(opened.action);
              }}
            >
              <h5 className="sc-action-panel-title" id={headingId(opened.index)}>{opened.action.label}</h5>
              {renderFields(opened.action)}
              <div className="sc-action-panel-buttons">
                <button className="sc-action-secondary" onClick={() => close(opened.action.rpcName)} type="button">
                  {RUN_COPY.closeAction}
                </button>
                <button
                  className="sc-action-submit"
                  disabled={isActionBusy(opened.action.rpcName)}
                  type="submit"
                >
                  {isActionBusy(opened.action.rpcName) ? RUN_COPY.working : opened.action.label}
                </button>
              </div>
            </form>
          ) : (
            <div className="sc-action-confirm">
              <p className="sc-action-panel-title" id={headingId(opened.index)}>
                {RUN_COPY.confirmAction(opened.action.label)}
              </p>
              <div className="sc-action-panel-buttons">
                <button
                  className="sc-action-secondary"
                  data-autofocus="true"
                  onClick={() => close(opened.action.rpcName)}
                  type="button"
                >
                  {RUN_COPY.keepAction}
                </button>
                <button
                  className="sc-action-submit"
                  disabled={isActionBusy(opened.action.rpcName)}
                  onClick={() => void run(opened.action)}
                  type="button"
                >
                  {isActionBusy(opened.action.rpcName) ? RUN_COPY.working : opened.action.label}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {blockedGroups.length > 0 && (
        <div className="sc-action-why">
          {blockedGroups.map((group) => (
            <div id={group.id} key={group.id}>
              <BlockedReason label={group.labels.join(', ')} reason={group.note} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
