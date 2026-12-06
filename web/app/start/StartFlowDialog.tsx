// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { FlowV2StartDefinition, FlowV2StartInputSchema } from '@superdurable/flow-definition-renderer';
import { definitionRevisionHeaders, DexAPIError, readResponseJSON } from '@/lib/http';
import {
  createMapEntry,
  createStartInputDraft,
  serializeStartInput,
  type StartInputDraft,
  type StartInputError,
} from './startInput';
import { webURL } from '@/lib/basePath';
import { encodeStoredValue } from '@/lib/payloadCodec';
import { startInputValue } from '@/lib/payloadWrites';
import { usePayloadCodec } from '../payloadCodecContext';
import {
  DEFINITION_CHANGED_RECONFIRM_OPERATION,
  DEFINITION_CHANGED_REVIEW_FORM,
  isSameContractPart,
} from '../catalog/definitionContract';

interface StartFlowResult {
  flowId: string;
}

const START_COPY = {
  definitionChangedCheckInput: 'The Flow definition changed. Review your input before starting the Flow.',
};

export function StartFlowDialog({
  definition,
  definitionLoadError = '',
  definitionRevision,
  flowType,
  onClose,
  onDefinitionChanged,
  onStarted,
}: {
  definition: FlowV2StartDefinition;
  /** Set while the newest read of this Flow type failed; the dialog keeps the draft and starts nothing. */
  definitionLoadError?: string;
  definitionRevision: string;
  flowType: string;
  onClose: () => void;
  onDefinitionChanged: (error: unknown) => boolean;
  onStarted: (flowID: string) => void;
}) {
  const [flowID, setFlowID] = useState('');
  const [taskQueue, setTaskQueue] = useState('');
  // The draft is kept with the input schema and revision it was made for.
  const [drafted, setDrafted] = useState(() => ({
    input: definition.input, revision: definitionRevision, draft: createStartInputDraft(definition.input),
  }));
  const [errors, setErrors] = useState<StartInputError[]>([]);
  const [submitError, setSubmitError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  /** Says why the reader must check the input again after the Flow definition changed. */
  const [definitionNotice, setDefinitionNotice] = useState('');
  const dialogRef = useRef<HTMLDialogElement>(null);
  const requestController = useRef<AbortController | null>(null);
  const { codec } = usePayloadCodec();

  // Reconciled before render: a new revision keeps the draft only when the input schema is the same.
  let { draft } = drafted;
  if (drafted.revision !== definitionRevision) {
    const isSameInput = isSameContractPart(drafted.input, definition.input);
    if (!isSameInput) draft = createStartInputDraft(definition.input);
    setDrafted({ input: definition.input, revision: definitionRevision, draft });
    if (!isSameInput) {
      setDefinitionNotice(DEFINITION_CHANGED_REVIEW_FORM);
      setErrors([]);
    } else if (submitError !== DEFINITION_CHANGED_RECONFIRM_OPERATION) {
      setDefinitionNotice(START_COPY.definitionChangedCheckInput);
    }
  }

  useEffect(() => {
    if (dialogRef.current && !dialogRef.current.open) dialogRef.current.showModal();
    dialogRef.current?.querySelector<HTMLInputElement>('input, textarea, select')?.focus();
    return () => {
      requestController.current?.abort();
    };
  }, []);

  const updateDraft = () => setDrafted((current) => ({ ...current, draft: { ...current.draft } }));
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const nextErrors: StartInputError[] = [];
    if (flowID.trim() === '') nextErrors.push({ path: 'flowId', message: 'Flow ID is required.' });
    const trimmedTaskQueue = taskQueue.trim();
    const taskQueueError = startTaskQueueError(trimmedTaskQueue);
    if (taskQueueError) nextErrors.push({ path: 'taskQueue', message: taskQueueError });
    const input = serializeStartInput(definition.input, draft);
    nextErrors.push(...input.errors);
    setErrors(nextErrors);
    setSubmitError('');
    setDefinitionNotice('');
    if (nextErrors.length > 0) {
      focusPath(dialogRef.current, nextErrors[0].path);
      return;
    }
    setSubmitting(true);
    const controller = new AbortController();
    requestController.current?.abort();
    requestController.current = controller;
    try {
      const requestPrefix = JSON.stringify({
        flowType,
        flowId: flowID.trim(),
        workerTargetPull: true,
        ...(trimmedTaskQueue ? { workerTargetTaskQueue: trimmedTaskQueue } : {}),
      });
      // With a codec, the browser encrypts the checked input; a null input is never encrypted.
      const plaintextInput = codec ? startInputValue(definition.input.kind, input.json) : null;
      const body = codec && plaintextInput
        ? `${requestPrefix.slice(0, -1)},"encodedInput":${JSON.stringify(await encodeStoredValue(
          codec, { flowId: flowID.trim(), flowType }, plaintextInput,
        ))}}`
        : `${requestPrefix.slice(0, -1)},"input":${input.json}}`;
      const headers = {
        'Content-Type': 'application/json', ...definitionRevisionHeaders(definitionRevision),
      };
      const result = await fetch(webURL('/api/v2/start'), {
        method: 'POST',
        headers, body, signal: controller.signal,
      }).then((response) => readResponseJSON<StartFlowResult>(response));
      if (!controller.signal.aborted) onStarted(result.flowId);
    } catch (error) {
      if (controller.signal.aborted) return;
      // Nothing started. The dialog keeps the input until the new definition arrives to check it against.
      if (onDefinitionChanged(error)) {
        setSubmitError(DEFINITION_CHANGED_RECONFIRM_OPERATION);
        return;
      }
      setSubmitError(error instanceof DexAPIError || error instanceof Error ? error.message : 'Start Flow failed');
    } finally {
      if (!controller.signal.aborted) setSubmitting(false);
    }
  };

  return (
    <dialog
      aria-labelledby="start-flow-title"
      className="sfd"
      ref={dialogRef}
      onCancel={(event) => {
        event.preventDefault();
        if (!submitting) onClose();
      }}
    >
      <form onSubmit={(event) => void submit(event)}>
        <header className="sfd-head">
          <div>
            <h2 id="start-flow-title">Start {flowType}</h2>
            <p>{definition.stepType}</p>
          </div>
          <button aria-label="Close Start Flow" disabled={submitting} onClick={onClose} type="button">×</button>
        </header>
        <div className="sfd-scroll">
          <label className="sfd-field">
            <span>Flow ID</span>
            <input
              data-start-path="flowId"
              id="start-flow-id"
              value={flowID}
              onChange={(event) => setFlowID(event.target.value)}
            />
            <FieldError errors={errors} path="flowId" />
          </label>
          <label className="sfd-field">
            <span>Task queue</span>
            <input
              data-start-path="taskQueue"
              id="start-flow-task-queue"
              placeholder="default"
              value={taskQueue}
              onChange={(event) => setTaskQueue(event.target.value)}
            />
            <FieldError errors={errors} path="taskQueue" />
          </label>
          <fieldset className="sfd-input" disabled={submitting}>
            <legend>Start input</legend>
            <SchemaInput
              draft={draft}
              errors={errors}
              label="Input"
              path="$"
              required
              schema={definition.input}
              onChange={updateDraft}
            />
          </fieldset>
          {definitionNotice && <div className="sfd-notice" role="status">{definitionNotice}</div>}
          {definitionLoadError && <div className="error-banner" role="alert">{definitionLoadError}</div>}
        </div>
        {submitError && <div className="error-banner" role="alert">{submitError}</div>}
        <footer className="sfd-actions">
          <button disabled={submitting} onClick={onClose} type="button">Cancel</button>
          <button
            className="button primary"
            disabled={submitting || definitionLoadError !== ''}
            type="submit"
          >
            {submitting ? 'Starting…' : 'Start Flow'}
          </button>
        </footer>
      </form>
    </dialog>
  );
}

function SchemaInput({ draft, errors, label, path, required, schema, onChange }: {
  draft: StartInputDraft;
  errors: StartInputError[];
  label: string;
  path: string;
  required: boolean;
  schema: FlowV2StartInputSchema;
  onChange: () => void;
}) {
  const isIncluded = draft.mode !== 'omitted';
  const valueControls = (
    <>
      {!required && (
        <label className="sfd-toggle">
          <input
            checked={isIncluded}
            type="checkbox"
            onChange={(event) => { draft.mode = event.target.checked ? 'value' : 'omitted'; onChange(); }}
          />
          Include
        </label>
      )}
      {isIncluded && schema.nullable && (
        <select
          aria-label={`${label} value mode`}
          value={draft.mode === 'null' ? 'null' : 'value'}
          onChange={(event) => { draft.mode = event.target.value === 'null' ? 'null' : 'value'; onChange(); }}
        >
          <option value="value">Value</option>
          <option value="null">Null</option>
        </select>
      )}
    </>
  );
  if (!isIncluded || draft.mode === 'null' || schema.kind === 'null') {
    return (
      <div className="sfd-row">
        <span className="sfd-label">{label}</span>
        {valueControls}
        {schema.kind === 'null' && <code>null</code>}
      </div>
    );
  }
  if (schema.kind === 'object') {
    return (
      <fieldset className="sfd-group" data-start-path={path} tabIndex={-1}>
        <legend>{label}</legend>
        {valueControls}
        {(schema.fields ?? []).map((field) => (
          <SchemaInput
            draft={draft.fields[field.name]}
            errors={errors}
            key={field.name}
            label={field.name}
            path={`${path}.${field.name}`}
            required={field.required}
            schema={field.schema}
            onChange={onChange}
          />
        ))}
      </fieldset>
    );
  }
  if (schema.kind === 'array') {
    const itemSchema = schema.items;
    if (!itemSchema) return null;
    return (
      <fieldset className="sfd-group" data-start-path={path} tabIndex={-1}>
        <legend>{label}</legend>
        {valueControls}
        {draft.items.map((item, index) => (
          <div className="sfd-collection" key={index}>
            <SchemaInput
              draft={item}
              errors={errors}
              label={`Item ${index + 1}`}
              path={`${path}[${index}]`}
              required
              schema={itemSchema}
              onChange={onChange}
            />
            {schema.fixedLength === undefined && (
              <button type="button" onClick={() => { draft.items.splice(index, 1); onChange(); }}>Remove</button>
            )}
          </div>
        ))}
        {schema.fixedLength === undefined && (
          <button type="button" onClick={() => { draft.items.push(createStartInputDraft(itemSchema)); onChange(); }}>
            Add item
          </button>
        )}
        <FieldError errors={errors} path={path} />
      </fieldset>
    );
  }
  if (schema.kind === 'map') {
    const valueSchema = schema.values;
    if (!valueSchema) return null;
    return (
      <fieldset className="sfd-group" data-start-path={path} tabIndex={-1}>
        <legend>{label}</legend>
        {valueControls}
        {draft.entries.map((entry, index) => (
          <div className="sfd-map" key={entry.id}>
            <input
              aria-label={`${label} key ${index + 1}`}
              placeholder="Key"
              value={entry.key}
              onChange={(event) => { entry.key = event.target.value; onChange(); }}
            />
            <SchemaInput
              draft={entry.value}
              errors={errors}
              label="Value"
              path={`${path}[${JSON.stringify(entry.key)}]`}
              required
              schema={valueSchema}
              onChange={onChange}
            />
            <button type="button" onClick={() => { draft.entries.splice(index, 1); onChange(); }}>Remove</button>
          </div>
        ))}
        <button type="button" onClick={() => { draft.entries.push(createMapEntry(schema)); onChange(); }}>Add entry</button>
        <FieldError errors={errors} path={path} />
      </fieldset>
    );
  }
  return (
    <label className="sfd-field">
      <span>{label}{required ? ' *' : ''}</span>
      {valueControls}
      <ScalarInput draft={draft} label={label} path={path} schema={schema} onChange={onChange} />
      <FieldError errors={errors} path={path} />
    </label>
  );
}

function ScalarInput({ draft, label, path, schema, onChange }: {
  draft: StartInputDraft;
  label: string;
  path: string;
  schema: FlowV2StartInputSchema;
  onChange: () => void;
}) {
  if (schema.enumValues) {
    return (
      <select data-start-path={path} value={draft.scalar} onChange={(event) => { draft.scalar = event.target.value; onChange(); }}>
        {schema.enumValues.map((option) => (
          <option key={option.name} value={option.value.toString()}>{option.name} ({option.value})</option>
        ))}
      </select>
    );
  }
  if (schema.kind === 'boolean') {
    return (
      <select
        aria-label={label}
        data-start-path={path}
        value={draft.booleanValue ? 'true' : 'false'}
        onChange={(event) => { draft.booleanValue = event.target.value === 'true'; onChange(); }}
      >
        <option value="false">false</option>
        <option value="true">true</option>
      </select>
    );
  }
  if (schema.format === 'date-time') {
    return (
      <input
        data-start-path={path}
        type="datetime-local"
        value={localDateTime(draft.scalar)}
        onChange={(event) => { draft.scalar = event.target.value ? new Date(event.target.value).toISOString() : ''; onChange(); }}
      />
    );
  }
  return (
    <input
      data-start-path={path}
      inputMode={schema.kind === 'integer' || schema.kind === 'number' ? 'decimal' : undefined}
      type="text"
      value={draft.scalar}
      onChange={(event) => { draft.scalar = event.target.value; onChange(); }}
    />
  );
}

const taskQueueNamePattern = /^[A-Za-z0-9._-]{1,63}$/;

/** Returns why a Start Flow task queue name is invalid, or undefined; empty selects the default task queue. */
export function startTaskQueueError(taskQueue: string): string | undefined {
  if (taskQueue === '' || taskQueue === 'dex.default') return undefined;
  if (taskQueue.startsWith('dex.')) return 'Task queue names starting with "dex." are reserved; use dex.default for the default task queue.';
  if (!taskQueueNamePattern.test(taskQueue)) return 'Task queue names have 1 to 63 characters from A-Z, a-z, 0-9, ".", "_", and "-".';
  return undefined;
}

function FieldError({ errors, path }: { errors: StartInputError[]; path: string }) {
  const error = errors.find((candidate) => candidate.path === path);
  return error ? <small className="sfd-error" role="alert">{error.message}</small> : null;
}

function focusPath(dialog: HTMLDialogElement | null, path: string) {
  const element = Array.from(dialog?.querySelectorAll<HTMLElement>('[data-start-path]') ?? [])
    .find((candidate) => candidate.dataset.startPath === path);
  element?.focus();
}

function localDateTime(value: string): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return '';
  const offset = date.getTimezoneOffset() * 60_000;
  return new Date(date.valueOf() - offset).toISOString().slice(0, 16);
}
