// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Pencil } from 'lucide-react';
import { Link } from 'react-router-dom';
import type {
  FlowV2Action,
  FlowV2ActionInputField,
  FlowV2Definition,
  V2ValueType,
} from '@superdurable/flow-definition-renderer';
import { displayValue } from '@/lib/format';
import { definitionRevisionHeaders, DexAPIError, readResponseJSON } from '@/lib/http';
import { readableErrorMessage } from '@/lib/payloadCodec';
import { usePayloadCodec } from '../payloadCodecContext';
import type { V2Display } from '@/lib/types';
import {
  DEFINITION_CHANGED_RECONFIRM_OPERATION,
  DEFINITION_CHANGED_REVIEW_FORM,
  isSameContractPart,
  parseTypedValue,
  typedValueError,
  v2ActionUserFields,
  v2ActionUserInput,
  visibleV2Actions,
} from '../catalog/definitionContract';
import { sessionActionsForGenericList } from '../agents/sessionSchema';
import { ActingAsLine, useWorkingAsChoice, type WorkingAsChoice } from '../agents/WorkingAsChoice';
import { WORK_QUEUE_COPY } from '../work-queue/copy';
import { absorb, classifyReadFailure, nothingHeld, readFailureReason } from '../work-queue/liveness';
import { RUN_COPY } from './runCopy';
import { statusTone } from './statusTone';
import { leadFields } from './uiSlots';
import { useWebCatalog, type RenderedV2CatalogEntry } from '../catalog/WebCatalogProvider';
import { QRCodeScannerDialog } from './QRCodeScannerDialog';
import { actionState, RunActions } from './RunActions';
import { webURL } from '@/lib/basePath';
import { sessionRunPath } from '../routes';

/** A Display answer with the run and definition revision it was read for. */
interface DisplayRead {
  key: string;
  display: V2Display;
}

/** An open scanner, with the run and the Action definition it was opened for. */
interface ActiveQRScanner {
  flowId: string;
  flowType: string;
  action: FlowV2Action;
  actionRPCName: string;
  fieldName: string;
  fieldDescription: string;
}

export function SelectedRunPanel({
  entry,
  flowId,
  flowStatusCode,
  footer,
  reloadKey = 0,
  order,
  showHeading = true,
  onActed,
  onStranded,
  workQueuePermissions = [],
  workingAs,
  isAgentSession = false,
}: {
  /** The contract the panel renders; every request names its definition revision, so input matches it. */
  entry: Pick<
    RenderedV2CatalogEntry, 'flowType' | 'definition' | 'definitionRevision' | 'definitionLoadError' | 'isDefinitionLoading'
  >;
  flowId: string;
  /** From the search row, so a dead worker can be told apart from a closed run. */
  flowStatusCode?: number;
  footer?: ReactNode;
  /** Bumped by the view's shared clock, so the fields and the canvas move together. */
  reloadKey?: number | bigint;
  /**
   * Admin already knows the case, so Run puts the decision first. A participant needs the
   * evidence before the decision, so the Queue reads the other way.
   */
  order: 'actions-first' | 'evidence-first';
  /** False when the host already names the run, so it is not named twice. */
  showHeading?: boolean;
  /** An Action succeeded, so whatever the run was waiting for has moved on. */
  onActed?: () => void;
  /** Reported up so the list can mark the row; a search cannot discover this. */
  onStranded?: (flowID: string) => void;
  workQueuePermissions?: readonly string[];
  /** Working as, for a host that shows it outside a WorkingAsChoiceProvider. */
  workingAs?: WorkingAsChoice;
  /** A Dex Agents session Flow, whose Session tab owns some of its Actions. */
  isAgentSession?: boolean;
}) {
  const { flowType, definition } = entry;
  const definitionRevision = entry.definitionRevision ?? '';
  const { handleDefinitionError } = useWebCatalog();
  const { codec } = usePayloadCodec();
  const workingAsChoice = useWorkingAsChoice() ?? workingAs ?? null;
  const displayKey = JSON.stringify([flowId, flowType, definitionRevision]);
  const currentDisplayKey = useRef(displayKey);
  currentDisplayKey.current = displayKey;
  const [held, setHeld] = useState(() => nothingHeld<DisplayRead>());
  /** A write that failed is not a stale read, so it does not touch held. */
  const [actionError, setActionError] = useState('');
  const [busyKey, setBusyKey] = useState('');
  const [editingKey, setEditingKey] = useState('');
  const [editValue, setEditValue] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [actionValues, setActionValues] = useState<Record<string, Record<string, string>>>({});
  const [activeQRScanner, setActiveQRScanner] = useState<ActiveQRScanner | null>(null);
  // The definition the drafts were made for, and why they were reset when it changed.
  const [draftedFor, setDraftedFor] = useState({ revision: definitionRevision, definition });
  const [definitionNotice, setDefinitionNotice] = useState('');

  // Reconciled before render: a draft stays only while the Action or field schema it was made for is the same.
  let currentActionValues = actionValues;
  let currentEditingKey = editingKey;
  let currentQRScanner = activeQRScanner;
  // A scanner belongs to the run it was opened on.
  if (currentQRScanner && (currentQRScanner.flowId !== flowId || currentQRScanner.flowType !== flowType)) {
    currentQRScanner = null;
    setActiveQRScanner(null);
  }
  if (draftedFor.revision !== definitionRevision) {
    const actionOf = (contract: FlowV2Definition, rpcName: string) => contract.actions
      .find((action) => action.rpcName === rpcName);
    const fieldOf = (contract: FlowV2Definition, attributeKey: string) => contract.display.fields
      .find((field) => field.attributeKey === attributeKey);
    currentActionValues = Object.fromEntries(Object.entries(actionValues).filter(([rpcName]) => isSameContractPart(
      actionOf(draftedFor.definition, rpcName), actionOf(definition, rpcName),
    )));
    if (editingKey !== '' && !isSameContractPart(
      fieldOf(draftedFor.definition, editingKey), fieldOf(definition, editingKey),
    )) currentEditingKey = '';
    // An open scanner stays only while the Action it fills is the same.
    if (currentQRScanner && !isSameContractPart(
      currentQRScanner.action, actionOf(definition, currentQRScanner.actionRPCName),
    )) currentQRScanner = null;
    const isDraftReset = currentEditingKey !== editingKey || currentQRScanner !== activeQRScanner
      || Object.keys(currentActionValues).length !== Object.keys(actionValues).length;
    setDraftedFor({ revision: definitionRevision, definition });
    setActionValues(currentActionValues);
    setEditingKey(currentEditingKey);
    setActiveQRScanner(currentQRScanner);
    setDefinitionNotice(isDraftReset ? DEFINITION_CHANGED_REVIEW_FORM : '');
  }
  const openQRScanner = useRef(currentQRScanner);
  openQRScanner.current = currentQRScanner;

  const loadDisplay = useCallback(async () => {
    const requestedKey = displayKey;
    try {
      const query = new URLSearchParams({ flowType, flowId });
      const response = await fetch(webURL(`/api/v2/display?${query}`), {
        headers: definitionRevisionHeaders(definitionRevision),
      });
      const display = await readResponseJSON<V2Display>(response);
      // A late answer for another run or revision never replaces the current one.
      if (currentDisplayKey.current !== requestedKey) return;
      setHeld((prior) => absorb(prior, { state: 'ok', value: { key: requestedKey, display } }));
    } catch (loadError) {
      // The panel keeps what it shows, and its open form, until the newer definition reads the run again.
      if (handleDefinitionError(loadError, [flowType])) return;
      if (currentDisplayKey.current !== requestedKey) return;
      // Only knowable once somebody opens the run: a search says nothing about its worker.
      const outcome = classifyReadFailure<DisplayRead>(loadError, flowStatusCode);
      if (outcome.state === 'stranded') onStranded?.(flowId);
      setHeld((prior) => absorb(prior, outcome));
    }
  }, [definitionRevision, displayKey, flowId, flowStatusCode, flowType, handleDefinitionError, onStranded]);

  // A new run must not inherit the previous run's values while its own read is in flight.
  useEffect(() => {
    setHeld(nothingHeld<DisplayRead>());
    setActionError('');
    setActionValues({});
    setActiveQRScanner(null);
    setEditingKey('');
    setDefinitionNotice('');
  }, [flowId, flowType]);

  // A new definition revision reads the run again; drafts that still fit stay for the reader to check.
  useEffect(() => { void loadDisplay(); }, [loadDisplay, reloadKey]);

  const result = held.value?.display ?? null;
  // Actions use the Display's eligibility and Attribute snapshot, so they wait for the Display of this revision.
  // A definition whose newest read failed sends nothing until it loads again.
  const isDisplayCurrent = held.value?.key === displayKey && !entry.definitionLoadError && !entry.isDefinitionLoading;
  const isStranded = held.liveness === 'stranded';

  async function saveField(attributeKey: string, valueType: V2ValueType) {
    const invalid = typedValueError(editValue, valueType);
    setFieldErrors((current) => ({ ...current, [attributeKey]: invalid }));
    if (invalid !== '') return;
    setBusyKey(attributeKey);
    setActionError('');
    try {
      const response = await fetch(webURL('/api/v2/display'), {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          ...definitionRevisionHeaders(definitionRevision),
        },
        body: JSON.stringify({
          flowType, flowId, attributeKey,
          value: parseTypedValue(editValue, valueType),
        }),
      });
      await readResponseJSON(response);
      setEditingKey('');
      await loadDisplay();
    } catch (saveError) {
      if (handleDefinitionError(saveError, [flowType])) {
        setActionError(DEFINITION_CHANGED_RECONFIRM_OPERATION);
        return;
      }
      setFieldErrors((current) => ({
        ...current,
        [attributeKey]: saveError instanceof Error ? saveError.message : 'Edit failed',
      }));
    } finally {
      setBusyKey('');
    }
  }

  async function invokeAction(action: FlowV2Action, asPermission = ''): Promise<boolean> {
    if (!isDisplayCurrent) return false;
    const values = actionValues[action.rpcName] ?? {};
    const invalid = v2ActionUserFields(action)
      .map((field) => typedValueError(values[field.fieldName] ?? '', field.valueType, !field.required))
      .find((message) => message !== '');
    if (invalid) {
      setActionError(invalid);
      return false;
    }
    setBusyKey(action.rpcName);
    setActionError('');
    try {
      const input = v2ActionUserInput(action, values);
      const response = await fetch(webURL('/api/v2/actions'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...definitionRevisionHeaders(definitionRevision),
        },
        body: JSON.stringify({
          flowType, flowId, rpcName: action.rpcName,
          workQueuePermissions: asPermission === '' ? workQueuePermissions : [asPermission],
          input, attributeSnapshot: result?.attributeSnapshot ?? {},
        }),
      });
      await readResponseJSON(response);
      setActionValues(({ [action.rpcName]: _sent, ...kept }) => kept);
      await loadDisplay();
      onActed?.();
      return true;
    } catch (actionError) {
      if (handleDefinitionError(actionError, [flowType])) {
        setActionError(DEFINITION_CHANGED_RECONFIRM_OPERATION);
        return false;
      }
      const encrypted = actionError instanceof DexAPIError && actionError.encodedMessage;
      setActionError(encrypted
        ? await readableErrorMessage(actionError, codec, { flowId, flowType }, readFailureReason(actionError))
        : readFailureReason(actionError));
      return false;
    } finally {
      setBusyKey('');
    }
  }

  return (
    <div className="v2-case sc">
      {(showHeading || footer || held.liveness === 'stale') && (
        <div className="sc-head">
          {showHeading && <span className="sc-title">{flowId}</span>}
          {showHeading && result && <span className="sc-status">{result.flowStatus}</span>}
          {held.liveness === 'stale' && <span className="sc-stale">{WORK_QUEUE_COPY.staleShort}</span>}
          {footer}
        </div>
      )}
      {isStranded && <p className="sc-state" data-liveness="stranded">{WORK_QUEUE_COPY.stranded}</p>}
      {held.liveness === 'unreachable' && <p className="v2-error">{held.reason}</p>}
      {held.liveness === 'stale' && <p className="sc-why">{held.reason}</p>}
      {held.liveness === 'loading' && <p className="sc-state">{WORK_QUEUE_COPY.loading}</p>}
      {actionError && <p className="v2-error">{actionError}</p>}
      {definitionNotice && <p className="sc-state" role="status">{definitionNotice}</p>}
      {result && !isStranded && (() => {
        const fieldFact = (field: FlowV2Definition['display']['fields'][number]) => {
          const isEditing = currentEditingKey === field.attributeKey && field.editable;
          const value = result.display[field.attributeKey];
          const text = displayValue(value);
          const kind = isStatusField(field) ? 'status' : text.length > 60 ? 'long' : 'short';
          return (
            <div className="sc-fact" data-kind={kind} key={field.attributeKey}>
              <dt className="sc-fname">{field.description}</dt>
              <dd className="sc-fvalue">
                {isEditing ? (
                  <>
                    <TypedInput field={field} value={editValue} onChange={setEditValue} />
                    <button
                      className="v2-primary"
                      disabled={busyKey === field.attributeKey || !isDisplayCurrent}
                      onClick={() => void saveField(field.attributeKey, field.valueType)}
                      type="button"
                    >
                      Save
                    </button>
                    <button className="v2-ghost" onClick={() => setEditingKey('')} type="button">Cancel</button>
                    {fieldErrors[field.attributeKey] && (
                      <small className="v2-error">{fieldErrors[field.attributeKey]}</small>
                    )}
                  </>
                ) : (
                  <>
                    {kind === 'status'
                      ? <span className="sc-chip" data-tone={statusTone(text)}>{text}</span>
                      : <span className="sc-ftext">{text}</span>}
                    {field.editable && result.isActive && isDisplayCurrent && (
                      <button
                        aria-label={`Edit ${field.description}`}
                        className="v2-ghost sc-edit"
                        onClick={() => {
                          setEditingKey(field.attributeKey);
                          setFieldErrors((current) => ({ ...current, [field.attributeKey]: '' }));
                          setEditValue(editableValue(value, field.valueType));
                        }}
                        type="button"
                      >
                        <Pencil aria-hidden="true" size={13} strokeWidth={2} />
                        Edit
                      </button>
                    )}
                  </>
                )}
              </dd>
            </div>
          );
        };

        const lead = leadFields(definition);
        const detail = definition.display.fields.filter((field) => !lead.includes(field));
        const actions = isAgentSession ? sessionActionsForGenericList(definition.actions) : definition.actions;
        const eligible = new Set(visibleV2Actions(actions, result.eligibleActions).map((action) => action.rpcName));

        const isEveryActionInConversation = isAgentSession && actions.length === 0 && definition.actions.length > 0;

        const actionsBlock = isEveryActionInConversation ? (
          <section className="sc-block sc-actions-block" aria-label={RUN_COPY.actions}>
            <h4 className="sc-blockhead">{RUN_COPY.actions}</h4>
            <p className="sc-state sc-conversation-hint">
              {RUN_COPY.sessionActionsInConversation}
              <Link className="v2-ghost" to={sessionRunPath(flowId)}>{RUN_COPY.openConversation}</Link>
            </p>
          </section>
        ) : actions.length === 0 ? null : (
          <section className="sc-block sc-actions-block" aria-label={RUN_COPY.actions}>
            <h4 className="sc-blockhead">{RUN_COPY.actions}</h4>
            <ActingAsLine />
            <RunActions
              actions={actions}
              busyRPCName={busyKey}
              onInvoke={invokeAction}
              renderFields={(action) => v2ActionUserFields(action).map((field) => (
                <label key={field.fieldName}>
                  <span className="sc-fname">{field.description}</span>
                  <ActionInput
                    field={field}
                    value={currentActionValues[action.rpcName]?.[field.fieldName] ?? ''}
                    onChange={(fieldValue) => setActionValues((current) => ({
                      ...current,
                      [action.rpcName]: {
                        ...current[action.rpcName],
                        [field.fieldName]: fieldValue,
                      },
                    }))}
                    onScanRequested={() => setActiveQRScanner({
                      flowId,
                      flowType,
                      action,
                      actionRPCName: action.rpcName,
                      fieldName: field.fieldName,
                      fieldDescription: field.description,
                    })}
                  />
                </label>
              ))}
              stateOf={(action) => (isDisplayCurrent
                ? actionState(action, eligible, workQueuePermissions, result.isActive)
                : {
                  kind: 'unavailable',
                  note: entry.definitionLoadError
                    ? RUN_COPY.definitionUnavailable
                    : entry.isDefinitionLoading ? RUN_COPY.definitionLoading : RUN_COPY.loadingForDefinition,
                })}
              workingAs={workingAsChoice}
            />
          </section>
        );

        const displayBlock = (
          <section className="sc-block sc-display-block">
            {lead.length > 0 && <dl className="sc-facts" data-lead="true">{lead.map(fieldFact)}</dl>}
            {detail.length > 0 && <dl className="sc-facts">{detail.map(fieldFact)}</dl>}
          </section>
        );

        return order === 'actions-first'
          ? <>{actionsBlock}{displayBlock}</>
          : <>{displayBlock}{actionsBlock}</>;
      })()}
      {currentQRScanner && (() => {
        const scanner = currentQRScanner;
        return (
          <QRCodeScannerDialog
            fieldDescription={scanner.fieldDescription}
            onCancel={() => setActiveQRScanner((current) => (current === scanner ? null : current))}
            onScan={(value) => {
              // A scan that answers after its scanner closed fills nothing.
              if (openQRScanner.current !== scanner) return;
              setActionValues((current) => ({
                ...current,
                [scanner.actionRPCName]: {
                  ...current[scanner.actionRPCName],
                  [scanner.fieldName]: value,
                },
              }));
              setActiveQRScanner(null);
            }}
          />
        );
      })()}
    </div>
  );
}

/** A field that names where the run stands reads as a chip. */
function isStatusField(field: { uiSlot?: string; description: string }): boolean {
  return field.uiSlot === 'status' || /\bstatus$/i.test(field.description.trim());
}

function editableValue(value: unknown, valueType: V2ValueType): string {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'string' ? value : String(value);
  if (valueType !== 'datetime') return text;
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) return '';
  const localDate = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return localDate.toISOString().slice(0, 16);
}

function TypedInput({ field, value, onChange, required = false }: {
  field: { valueType: V2ValueType; description: string };
  value: string;
  onChange: (value: string) => void;
  required?: boolean;
}) {
  if (field.valueType === 'bool') {
    return (
      <select
        aria-label={field.description}
        required={required}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        {!required && <option value="">Unset</option>}
        <option value="true">True</option>
        <option value="false">False</option>
      </select>
    );
  }
  return (
    <input
      aria-label={field.description}
      required={required}
      type={field.valueType === 'datetime'
        ? 'datetime-local'
        : field.valueType === 'int64' || field.valueType === 'double'
          ? 'number'
          : 'text'}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

export function ActionInput({ field, value, onChange, onScanRequested }: {
  field: FlowV2ActionInputField;
  value: string;
  onChange: (value: string) => void;
  onScanRequested: () => void;
}) {
  return (
    <span className="qr-capture-control">
      <TypedInput field={field} required={field.required} value={value} onChange={onChange} />
      {field.capture === 'qr-code' && (
        <button className="v2-ghost" onClick={onScanRequested} type="button">Scan QR code</button>
      )}
    </span>
  );
}
