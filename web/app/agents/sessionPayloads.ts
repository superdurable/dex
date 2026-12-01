// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { hydrateBlobs, isBlobReferenceValue, isStoredValueUnavailable } from '@/lib/blobs';
import {
  decryptedPayloadDisplayValue,
  encryptedPayloadLabel,
  encryptedPayloadProblemText,
  isDecryptedPayload,
  isEncryptedPayloadPlaceholder,
  payloadEnvelopeKeyID,
  PAYLOAD_ENVELOPE_ENCODING,
  reservedObjectOfStoredValue,
  textToBase64,
  unescapeApplicationJSON,
  type EncryptedPayloadProblem,
} from '@/lib/payloadEncryption';
import type { ActiveStepExecution, FlowHistoryEvent, KeyValue } from '@/lib/types';
import { SESSION_ATTRIBUTE, attributeMapInstance } from './sessionSchema';

/** Why a session value is shown locked: the key it names and why this browser could not decrypt it. */
export interface LockedSessionValue {
  keyId: string;
  problem: EncryptedPayloadProblem;
}

/** Returns an Attribute value as application JSON; a decrypted marker becomes its plaintext. */
export function decryptedAttributeValue(value: unknown): unknown {
  return isDecryptedPayload(value) ? decryptedPayloadDisplayValue(value.__dexDecryptedValue) : value;
}

/** The keys of Attributes whose value this browser decrypted. */
export function decryptedAttributeKeys(attributes: readonly KeyValue[]): Set<string> {
  return new Set(attributes.filter((entry) => isDecryptedPayload(entry.value)).map((entry) => entry.key));
}

/** Returns Attributes with each decrypted value replaced by its plaintext application JSON. */
export function decryptedAttributes(attributes: readonly KeyValue[]): KeyValue[] {
  return attributes.map((entry) => {
    const value = decryptedAttributeValue(entry.value);
    return value === entry.value ? entry : { ...entry, value };
  });
}

/** Returns a protojson tree with each decrypted marker replaced by its Value JSON. */
export function withDecryptedValueJSON<T>(tree: T): T {
  const visit = (value: unknown): unknown => {
    if (isDecryptedPayload(value)) return value.__dexDecryptedValue;
    if (Array.isArray(value)) {
      let changed = false;
      const next = value.map((entry) => {
        const replaced = visit(entry);
        if (replaced !== entry) changed = true;
        return replaced;
      });
      return changed ? next : value;
    }
    if (value === null || typeof value !== 'object') return value;
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const replaced = visit(entry);
      if (replaced !== entry) changed = true;
      next[key] = replaced;
    }
    return changed ? next : value;
  };
  return visit(tree) as T;
}

/** Returns a loaded blob as protojson Value JSON; envelopes and unavailable markers stay as they are. */
function valueJSONOfLoadedBlob(kind: string, loaded: unknown): unknown {
  if (isStoredValueUnavailable(loaded) || reservedObjectOfStoredValue(loaded)) return loaded;
  if (kind === 'string' && typeof loaded === 'string') return { stringValue: loaded };
  return { objValue: { encoding: 'json', payload: textToBase64(JSON.stringify(unescapeApplicationJSON(loaded))) } };
}

type Data = Record<string, unknown>;

function asData(value: unknown): Data {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Data : {};
}

/** Loads blob-referenced AgentToolCalls writes and Step inputs, keeping the protojson Value JSON shape. */
export async function hydrateSessionValueJSON(
  flowId: string,
  events: readonly FlowHistoryEvent[],
  activeSteps: readonly ActiveStepExecution[],
  cache: Map<string, unknown>,
  signal?: AbortSignal,
): Promise<{ events: FlowHistoryEvent[]; activeSteps: ActiveStepExecution[] }> {
  const slots: unknown[] = [];
  const isToolCallUpsert = (upsert: unknown) => (
    attributeMapInstance(String(asData(upsert).key ?? ''), SESSION_ATTRIBUTE.toolCalls) !== null
  );
  for (const event of events) {
    const upserts = asData(event.payload.output).upsertAttributes;
    if (!Array.isArray(upserts)) continue;
    for (const upsert of upserts) {
      if (isToolCallUpsert(upsert) && isBlobReferenceValue(asData(upsert).value)) slots.push(asData(upsert).value);
    }
  }
  for (const step of activeSteps) {
    const input = asData(step.movement).stepInput;
    if (isBlobReferenceValue(input)) slots.push(input);
  }
  if (slots.length === 0) return { events: [...events], activeSteps: [...activeSteps] };

  const loaded = (await hydrateBlobs(flowId, slots, cache, signal)).value;
  let index = 0;
  const next = (reference: unknown) => {
    const kind = isBlobReferenceValue(reference) ? reference.__dexBlobReference.kind : 'object';
    const value = loaded[index];
    index += 1;
    return isBlobReferenceValue(value) ? value : valueJSONOfLoadedBlob(kind, value);
  };
  const hydratedEvents = events.map((event) => {
    const output = asData(event.payload.output);
    const upserts = output.upsertAttributes;
    if (!Array.isArray(upserts) || !upserts.some((upsert) => isToolCallUpsert(upsert) && isBlobReferenceValue(asData(upsert).value))) {
      return event;
    }
    const nextUpserts = upserts.map((upsert) => (
      isToolCallUpsert(upsert) && isBlobReferenceValue(asData(upsert).value)
        ? { ...asData(upsert), value: next(asData(upsert).value) }
        : upsert
    ));
    return { ...event, payload: { ...event.payload, output: { ...output, upsertAttributes: nextUpserts } } };
  });
  const hydratedSteps = activeSteps.map((step) => {
    const movement = asData(step.movement);
    if (!isBlobReferenceValue(movement.stepInput)) return step;
    return { ...step, movement: { ...movement, stepInput: next(movement.stepInput) } };
  });
  return { events: hydratedEvents, activeSteps: hydratedSteps };
}

/** Why a stored value is locked, or null when it is not encrypted or was decrypted. */
export function lockedSessionValueOf(value: unknown): LockedSessionValue | null {
  if (isEncryptedPayloadPlaceholder(value)) return { ...value.__dexEncryptedValue };
  const object = reservedObjectOfStoredValue(value);
  if (!object) return null;
  // A raw envelope that skipped the codec path reads as having no codec endpoint.
  const keyId = object.encoding === PAYLOAD_ENVELOPE_ENCODING ? payloadEnvelopeKeyID(object.payload) : '';
  return { keyId, problem: object.encoding === PAYLOAD_ENVELOPE_ENCODING ? 'not_configured' : 'unsupported_marker' };
}

/** The short text of a locked value, such as "Encrypted (key id: k1)". */
export function lockedSessionValueLabel(locked: LockedSessionValue): string {
  return encryptedPayloadLabel(locked.keyId, locked.problem);
}

/** Explains why a locked value was not decrypted, such as that no codec endpoint is set. */
export function lockedSessionValueReason(locked: LockedSessionValue, needsLocalNetworkAccess = false): string {
  return encryptedPayloadProblemText(locked.problem, needsLocalNetworkAccess);
}
