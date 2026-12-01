// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import {
  decryptedPayloadDisplayValue,
  encryptedPayloadLabel,
  encryptedPayloadProblemText,
  isDecryptedPayload,
  isEncryptedPayloadPlaceholder,
  reservedObjectOfStoredValue,
  payloadEnvelopeKeyID,
  PAYLOAD_ENVELOPE_ENCODING,
  type EncryptedPayloadProblem,
} from '@/lib/payloadEncryption';
import type { KeyValue } from '@/lib/types';

/** Why a session value is shown locked: the key it names and why this browser could not decrypt it. */
export interface LockedSessionValue {
  keyId: string;
  problem: EncryptedPayloadProblem;
}

/**
 * Returns a stored Attribute value as the application JSON Dex Web shows for a plaintext one.
 *
 * A decrypted marker becomes its plaintext; any other value, including a locked placeholder, stays as it is.
 */
export function decryptedAttributeValue(value: unknown): unknown {
  return isDecryptedPayload(value) ? decryptedPayloadDisplayValue(value.__dexDecryptedValue) : value;
}

/** Returns Attributes with each decrypted value replaced by its plaintext application JSON. */
export function decryptedAttributes(attributes: readonly KeyValue[]): KeyValue[] {
  return attributes.map((entry) => {
    const value = decryptedAttributeValue(entry.value);
    return value === entry.value ? entry : { ...entry, value };
  });
}

/**
 * Returns a protojson tree, such as history events or active Steps, with each decrypted marker replaced by its
 * plaintext Value JSON, so readers see what they would see for a plaintext Value. Unchanged branches keep their
 * identity.
 */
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

/** Why a stored value is locked, or null when it is not encrypted or was decrypted. */
export function lockedSessionValueOf(value: unknown): LockedSessionValue | null {
  if (isEncryptedPayloadPlaceholder(value)) return { ...value.__dexEncryptedValue };
  const object = reservedObjectOfStoredValue(value);
  if (!object) return null;
  // A raw envelope that never went through the codec path reads as having no codec endpoint.
  const keyId = object.encoding === PAYLOAD_ENVELOPE_ENCODING ? payloadEnvelopeKeyID(object.payload) : '';
  return { keyId, problem: object.encoding === PAYLOAD_ENVELOPE_ENCODING ? 'not_configured' : 'unsupported_marker' };
}

/** The short text of a locked value, such as "Encrypted (key id: k1)". */
export function lockedSessionValueLabel(locked: LockedSessionValue): string {
  return encryptedPayloadLabel(locked.keyId, locked.problem);
}

/** Explains why a locked value was not decrypted, such as that no codec endpoint is set. */
export function lockedSessionValueReason(locked: LockedSessionValue): string {
  return encryptedPayloadProblemText(locked.problem);
}
