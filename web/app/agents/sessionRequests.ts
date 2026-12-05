// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { webURL } from '@/lib/basePath';
import { definitionRevisionHeaders, readResponseJSON, type DexAPIError } from '@/lib/http';
import { encodeStoredValue, type CodecEndpoint } from '@/lib/payloadCodec';
import { debugValueJSON } from '@/lib/payloadWrites';
import { SESSION_COPY } from './copy';
import {
  isDefinitionChangedError,
  readSessionRPCAnswer,
  readableActionFailure,
  type SessionActionOutcome,
  type SessionControlContext,
} from './sessionActions';
import type { AgentSessionSchema } from './sessionSchema';
import { isValidSenderName } from './senderName';

/** The largest compact JSON text of session settings, in UTF-8 bytes, that the agents Clients accept. */
export const MAX_SESSION_SETTINGS_BYTES = 16 * 1024;

const AGENT_SESSIONS_API = '/api/v2/agent-sessions';

export interface SessionRouteContext {
  flowType: string;
  flowId: string;
  workQueuePermissions: readonly string[];
  /** The revision of the session schema that the page rendered. */
  definitionRevision: string;
  /** Set while the newest read of the definition failed; the routes then send nothing. */
  definitionLoadError?: string;
  /** The codec endpoint that encrypts what the session routes send; null sends plaintext. */
  codec: CodecEndpoint | null;
  /** Called with the error when Dex Server says the definition changed, so the page reads the new one. */
  onDefinitionChanged?: (error: DexAPIError) => void;
}

/**
 * Queues one user message through send_user_message; it starts the next turn when none runs.
 *
 * With a codec endpoint, the browser checks and builds the RPC input that Dex Web would build, then encrypts it.
 */
export function sendSessionMessage(
  context: SessionRouteContext,
  text: string,
  senderName: string | null = null,
  fetcher: typeof fetch = fetch,
): Promise<SessionActionOutcome> {
  if (context.codec) {
    const trimmedName = senderName?.trim() ?? '';
    if (text.trim() === '') return Promise.resolve({ kind: 'failed', message: SESSION_COPY.emptyMessage });
    if (trimmedName !== '' && !isValidSenderName(trimmedName)) {
      return Promise.resolve({ kind: 'failed', message: SESSION_COPY.invalidSenderName });
    }
    const input = trimmedName === '' ? { text, plan_mode: false } : { text, plan_mode: false, sender_name: trimmedName };
    return postSessionRoute(context, 'messages', { encodedRPCInput: input, codec: context.codec }, SESSION_COPY.sendRefused, fetcher);
  }
  const fields = senderName === null ? { text } : { text, senderName };
  return postSessionRoute(context, 'messages', { plaintextFields: fields }, SESSION_COPY.sendRefused, fetcher);
}

/** Replaces the session's settings through update_session_settings, from the next turn on. */
export function updateSessionSettings(
  context: SessionRouteContext,
  sessionSettings: Record<string, unknown>,
  fetcher: typeof fetch = fetch,
): Promise<SessionActionOutcome> {
  const fields = context.codec
    ? { encodedRPCInput: { session_settings: sessionSettings }, codec: context.codec }
    : { plaintextFields: { sessionSettings } };
  return postSessionRoute(context, 'settings', fields, SESSION_COPY.settingsRefused, fetcher);
}

/** What one session route sends: plaintext request fields, or the RPC input to encrypt first. */
type SessionRouteFields =
  | { plaintextFields: Record<string, unknown> }
  | { encodedRPCInput: Record<string, unknown>; codec: CodecEndpoint };

async function postSessionRoute(
  context: SessionRouteContext,
  route: 'messages' | 'settings',
  fields: SessionRouteFields,
  refusedMessage: string,
  fetcher: typeof fetch,
): Promise<SessionActionOutcome> {
  if (context.definitionLoadError) return { kind: 'failed', message: SESSION_COPY.definitionUnavailable };
  const payloadFlow = { flowId: context.flowId, flowType: context.flowType };
  let output: unknown;
  try {
    const requestFields = 'plaintextFields' in fields
      ? fields.plaintextFields
      : { encodedInput: await encodeStoredValue(fields.codec, payloadFlow, debugValueJSON('json', fields.encodedRPCInput), fetcher) };
    const response = await fetcher(webURL(`${AGENT_SESSIONS_API}/${route}`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...definitionRevisionHeaders(context.definitionRevision) },
      body: JSON.stringify({
        flowType: context.flowType,
        flowId: context.flowId,
        workQueuePermissions: context.workQueuePermissions,
        ...requestFields,
      }),
    });
    output = (await readResponseJSON<{ output?: unknown }>(response)).output;
  } catch (error) {
    if (isDefinitionChangedError(error)) context.onDefinitionChanged?.(error);
    return readableActionFailure(error, context.codec, payloadFlow, fetcher);
  }
  switch (await readSessionRPCAnswer(output, context.codec, payloadFlow, fetcher)) {
    case 'acted': return { kind: 'done' };
    case 'declined': return { kind: 'refused', message: refusedMessage };
    case 'unreadable': return { kind: 'unconfirmed', message: SESSION_COPY.resultUnreadable };
  }
}

/** The permission the session's Actions require; sending and settings use it too. */
export function sessionActionPermission(schema: AgentSessionSchema): string | null {
  const actions = [schema.resolveInterrupt, schema.steerUserMessage, schema.cancelTurn, schema.answerQuestion];
  return actions.find((action) => action !== undefined)?.requiredPermission ?? null;
}

/** Why sending a message or saving settings cannot run now, or null when it can. */
export function sessionRouteBlockedReason(
  schema: AgentSessionSchema,
  rpcName: string,
  context: SessionControlContext,
): string | null {
  if (!schema.rpcNames.includes(rpcName)) return SESSION_COPY.noSessionRPC(rpcName);
  const permission = sessionActionPermission(schema);
  if (permission === null) return SESSION_COPY.noSessionActions;
  if (!context.isFlowOpen) return SESSION_COPY.closed;
  if (!context.workQueuePermissions.includes(permission)) return SESSION_COPY.chooseWorkingAs(permission);
  return null;
}

export type SessionSettingsParse =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; message: string };

/** Reads settings text as one JSON object within the size limit; blank text is no settings. */
export function parseSessionSettings(text: string, blankAllowed: boolean): SessionSettingsParse {
  if (text.trim() === '') {
    return blankAllowed ? { ok: true, value: {} } : { ok: false, message: SESSION_COPY.settingsNotObject };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { ok: false, message: SESSION_COPY.settingsNotJSON(error instanceof Error ? error.message : String(error)) };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, message: SESSION_COPY.settingsNotObject };
  }
  return checkSessionSettingsSize(value as Record<string, unknown>);
}

/** Checks the compact JSON size of settings against MAX_SESSION_SETTINGS_BYTES. */
function checkSessionSettingsSize(value: Record<string, unknown>): SessionSettingsParse {
  const size = new TextEncoder().encode(JSON.stringify(value)).length;
  if (size > MAX_SESSION_SETTINGS_BYTES) {
    return { ok: false, message: SESSION_COPY.settingsTooLarge(size, MAX_SESSION_SETTINGS_BYTES) };
  }
  return { ok: true, value };
}
