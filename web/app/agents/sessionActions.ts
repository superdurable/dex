// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import type { FlowV2Action } from '@superdurable/flow-definition-renderer';
import { DexAPIError, definitionRevisionHeaders, readResponseJSON } from '@/lib/http';
import {
  decodePayloadEnvelopes,
  encodeStoredValue,
  readableErrorMessage,
  type CodecEndpoint,
  type PayloadFlowContext,
} from '@/lib/payloadCodec';
import { actionRPCInputJSON } from '@/lib/actionRPCInput';
import { isBlobReferenceValue } from '@/lib/blobs';
import { PAYLOAD_ENVELOPE_ENCODING, reservedObjectOfStoredValue } from '@/lib/payloadEncryption';
import { naturalJSONValue } from '@/lib/payloadWrites';
import { SESSION_COPY } from './copy';
import { SESSION_RPC } from './sessionSchema';
import { webURL } from '@/lib/basePath';

export type SessionActionOutcome =
  | { kind: 'done' }
  /** The interrupt RPC returned false: another operator or a deadline acted first. Reload and show the result. */
  | { kind: 'already_handled' }
  /** The RPC ran and said no, such as a steer the turn does not accept. */
  | { kind: 'refused'; message: string }
  /** The RPC ran, but this browser cannot read its answer; check the session before trying again. */
  | { kind: 'unconfirmed'; message: string }
  | { kind: 'failed'; message: string };

export interface SessionActionRequest {
  flowType: string;
  flowId: string;
  action: FlowV2Action;
  input: Record<string, unknown>;
  workQueuePermissions: readonly string[];
  definitionRevision: string;
  /** The codec endpoint that encrypts the input in this browser; null sends it in plaintext. */
  codec: CodecEndpoint | null;
}

const GRPC_ABORTED = 10;
const GRPC_UNAVAILABLE = 14;
const RPCS_ANSWERING_ONE_INTERRUPT: readonly string[] = [SESSION_RPC.resolveInterrupt, SESSION_RPC.answerQuestion];

/** Waits before each retry of an RPC that could not take its locks; the RPC committed nothing. */
export const LOCK_CONFLICT_RETRY_DELAYS_MS: readonly number[] = [200, 500, 1000];

/**
 * Invokes one session Action through POST /api/v2/actions and says what happened.
 *
 * A lock conflict is retried after each delay in `retryDelaysMs`, then reported as busy.
 * With a codec endpoint, every retry sends the input encrypted once.
 */
export async function invokeSessionAction(
  request: SessionActionRequest,
  fetcher: typeof fetch = fetch,
  retryDelaysMs: readonly number[] = LOCK_CONFLICT_RETRY_DELAYS_MS,
): Promise<SessionActionOutcome> {
  const payloadFlow = { flowId: request.flowId, flowType: request.flowType };
  let inputFields: Record<string, unknown>;
  try {
    inputFields = await sessionActionInputFields(request, payloadFlow, fetcher);
  } catch (error) {
    return { kind: 'failed', message: error instanceof Error ? error.message : String(error) };
  }
  for (let attempt = 0; ; attempt += 1) {
    let output: unknown;
    try {
      output = await postSessionAction(request, inputFields, fetcher);
    } catch (error) {
      if (isLockConflict(error) && attempt < retryDelaysMs.length) {
        await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]));
        continue;
      }
      return readableActionFailure(error, request.codec, payloadFlow, fetcher);
    }
    const answer = await readSessionRPCAnswer(output, request.codec, payloadFlow, fetcher);
    if (answer === 'acted') return { kind: 'done' };
    if (answer === 'unreadable') return { kind: 'unconfirmed', message: SESSION_COPY.resultUnreadable };
    if (RPCS_ANSWERING_ONE_INTERRUPT.includes(request.action.rpcName)) return { kind: 'already_handled' };
    return { kind: 'refused', message: SESSION_COPY.refused(request.action.rpcName) };
  }
}

/**
 * The request fields that carry the Action input: none for a no-input Action, else encrypted or plaintext.
 * Throws for input a no-input Action cannot take, and where the encrypted input cannot be built.
 */
async function sessionActionInputFields(
  request: SessionActionRequest,
  payloadFlow: PayloadFlowContext,
  fetcher: typeof fetch,
): Promise<Record<string, unknown>> {
  if (request.action.input.kind === 'none') {
    if (Object.keys(request.input).length > 0) throw new Error(SESSION_COPY.noInputAction(request.action.rpcName));
    return {};
  }
  if (!request.codec) return { input: request.input, attributeSnapshot: {} };
  const inputJSON = actionRPCInputJSON(request.action, request.input);
  return { encodedInput: await encodeStoredValue(request.codec, payloadFlow, naturalJSONValue(inputJSON), fetcher) };
}

async function postSessionAction(
  request: SessionActionRequest,
  inputFields: Record<string, unknown>,
  fetcher: typeof fetch,
): Promise<unknown> {
  const response = await fetcher(webURL('/api/v2/actions'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...definitionRevisionHeaders(request.definitionRevision),
    },
    body: JSON.stringify({
      flowType: request.flowType,
      flowId: request.flowId,
      rpcName: request.action.rpcName,
      workQueuePermissions: request.workQueuePermissions,
      ...inputFields,
    }),
  });
  return (await readResponseJSON<{ output?: unknown }>(response)).output;
}

/** What a session RPC answered: it acted, it declined with false, or this browser cannot read the answer. */
export type SessionRPCAnswer = 'acted' | 'declined' | 'unreadable';

/**
 * Returns the session RPC's answer, decoding an encrypted output with the codec endpoint.
 * Returns 'unreadable' for an output without a codec, one that fails to decode, or an unloaded blob.
 */
export async function readSessionRPCAnswer(
  output: unknown,
  codec: CodecEndpoint | null,
  payloadFlow: PayloadFlowContext,
  fetcher: typeof fetch = fetch,
): Promise<SessionRPCAnswer> {
  if (output === false) return 'declined';
  if (isBlobReferenceValue(output)) return 'unreadable';
  const envelope = reservedObjectOfStoredValue(output);
  if (!envelope) return 'acted';
  if (!codec || envelope.encoding !== PAYLOAD_ENVELOPE_ENCODING) return 'unreadable';
  try {
    const [value] = await decodePayloadEnvelopes(codec, payloadFlow, [envelope.payload], fetcher);
    if (!isValueJSON(value)) return 'unreadable';
    return value.boolValue === false ? 'declined' : 'acted';
  } catch {
    return 'unreadable';
  }
}

/** Whether decoded JSON is one protojson Value: exactly one kind, holding the JSON type that kind takes. */
function isValueJSON(value: Record<string, unknown>): boolean {
  const kinds = Object.keys(value);
  if (kinds.length !== 1) return false;
  const kindValue = value[kinds[0]];
  switch (kinds[0]) {
    case 'boolValue':
      return typeof kindValue === 'boolean';
    case 'stringValue':
      return typeof kindValue === 'string';
    case 'intValue':
      return typeof kindValue === 'number' ? Number.isInteger(kindValue) : typeof kindValue === 'string' && /^-?\d+$/.test(kindValue);
    case 'doubleValue':
      return typeof kindValue === 'number' || ['NaN', 'Infinity', '-Infinity'].includes(String(kindValue));
    case 'nullValue':
      return kindValue === null || kindValue === 'NULL_VALUE' || kindValue === 0;
    case 'objValue':
      return typeof kindValue === 'object' && kindValue !== null && !Array.isArray(kindValue);
    default:
      return false;
  }
}

/** classifyActionFailure, with an encrypted error message decrypted through the codec endpoint. */
export async function readableActionFailure(
  error: unknown,
  codec: CodecEndpoint | null,
  payloadFlow: PayloadFlowContext,
  fetcher: typeof fetch = fetch,
): Promise<SessionActionOutcome> {
  const outcome = classifyActionFailure(error);
  if (outcome.kind !== 'failed' || !(error instanceof DexAPIError) || !error.encodedMessage) return outcome;
  return { kind: 'failed', message: await readableErrorMessage(error, codec, payloadFlow, outcome.message, fetcher) };
}

/** The RPC could not take its Attribute locks, so it committed nothing and is safe to retry. */
function isLockConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (error instanceof DexAPIError && error.grpcCode === GRPC_ABORTED) || /lock/i.test(message);
}

/** A lock conflict left the call as it was; only a false result means someone else answered. */
export function classifyActionFailure(error: unknown): SessionActionOutcome {
  const message = error instanceof Error ? error.message : String(error);
  if (isLockConflict(error)) return { kind: 'failed', message: SESSION_COPY.busy };
  // The Server answers UNAVAILABLE when an RPC dispatch finds no Worker or loses it.
  if (error instanceof DexAPIError && error.grpcCode === GRPC_UNAVAILABLE) return { kind: 'failed', message: SESSION_COPY.noWorker };
  return { kind: 'failed', message };
}

/** Input for resolve_interrupt; an empty reason sends none. */
export function resolveInterruptInput(interruptId: string, approved: boolean, reason = ''): Record<string, unknown> {
  const trimmed = reason.trim();
  return {
    interrupt_id: interruptId,
    approved,
    ...(approved || trimmed === '' ? {} : { rejection_message: trimmed }),
  };
}

export interface SessionControlContext {
  isFlowOpen: boolean;
  workQueuePermissions: readonly string[];
}

/** Why a session Action cannot run now, or null when it can. The Step queue never blocks it. */
export function actionBlockedReason(
  rpcName: string,
  action: FlowV2Action | undefined,
  context: SessionControlContext,
): string | null {
  if (!action) return SESSION_COPY.noAction(rpcName);
  if (!context.isFlowOpen) return SESSION_COPY.closed;
  if (!context.workQueuePermissions.includes(action.requiredPermission)) {
    return SESSION_COPY.chooseWorkingAs(action.requiredPermission);
  }
  return null;
}
