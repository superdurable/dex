// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import type { FlowV2Action } from '@superdurable/flow-definition-renderer';
import { describe, expect, it, vi } from 'vitest';
import { DexAPIError } from '@/lib/http';
import type { CodecEndpoint } from '@/lib/payloadCodec';
import {
  actionBlockedReason,
  classifyActionFailure,
  invokeSessionAction,
  isFalseSessionRPCOutput,
  LOCK_CONFLICT_RETRY_DELAYS_MS,
  resolveInterruptInput,
  sessionActionInputValue,
  type SessionControlContext,
} from './sessionActions';
import { sendSessionMessage, updateSessionSettings } from './sessionRequests';

const resolveAction: FlowV2Action = {
  rpcName: 'resolve_interrupt',
  label: 'Resolve interrupt',
  requiredPermission: 'support-agent.operate',
  input: { kind: 'object', fields: [] },
};

const openContext: SessionControlContext = {
  isFlowOpen: true,
  workQueuePermissions: ['support-agent.operate'],
};

function respond(body: unknown, status = 200) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status }));
}

const codec: CodecEndpoint = { endpoint: 'http://127.0.0.1:9000', includeCredentials: false, bearerToken: 't', source: 'local' };

const declaredResolveAction: FlowV2Action = {
  ...resolveAction,
  input: {
    kind: 'object',
    fields: [
      { fieldName: 'interrupt_id', valueType: 'string', source: 'user', required: true, description: '' },
      { fieldName: 'approved', valueType: 'bool', source: 'user', required: true, description: '' },
      { fieldName: 'rejection_message', valueType: 'string', source: 'user', required: false, description: '' },
    ],
  },
};

/** A fetcher that answers the codec endpoint and the Dex Web route, and keeps every request body. */
function codecAndRouteFetcher(routeBody: unknown, decodedOutput: Record<string, unknown> = { boolValue: true }) {
  return vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { values?: unknown[] };
    if (String(url).endsWith('/encode')) {
      return new Response(JSON.stringify({ envelopes: (body.values ?? []).map(() => 'ZW52ZWxvcGU=') }));
    }
    if (String(url).endsWith('/decode')) return new Response(JSON.stringify({ values: [decodedOutput] }));
    return new Response(JSON.stringify(routeBody));
  });
}

function postedBody(fetcher: ReturnType<typeof vi.fn>, path: string): Record<string, unknown> {
  const call = fetcher.mock.calls.find(([url]) => String(url).endsWith(path)) as [string, RequestInit] | undefined;
  return JSON.parse(String(call?.[1].body)) as Record<string, unknown>;
}

const encryptedOutput = { __dexEnvelope: { encoding: 'dex/1', payload: 'b3V0cHV0' } };

describe('invokeSessionAction with a codec endpoint', () => {
  const request = {
    flowType: 'SupportAgent', flowId: 'ses-1', action: declaredResolveAction,
    input: resolveInterruptInput('c1', true), workQueuePermissions: ['support-agent.operate'], definitionRevision: 'rev',
    codec,
  };

  it('encrypts the input Dex Web would build, with every declared field, and sends only that', async () => {
    const fetcher = codecAndRouteFetcher({ invoked: true, output: encryptedOutput });
    await expect(invokeSessionAction(request, fetcher)).resolves.toEqual({ kind: 'done' });
    const encoded = postedBody(fetcher, '/encode');
    expect(encoded.context).toEqual({ flow_id: 'ses-1', flow_type: 'SupportAgent' });
    const [value] = encoded.values as { objValue: { encoding: string; payload: string } }[];
    expect(value.objValue.encoding).toBe('json');
    expect(JSON.parse(atob(value.objValue.payload))).toEqual({ interrupt_id: 'c1', approved: true, rejection_message: null });
    const posted = postedBody(fetcher, '/api/v2/actions');
    expect(posted.encodedInput).toEqual({ objValue: { encoding: 'dex/1', payload: 'ZW52ZWxvcGU=' } });
    expect(posted).not.toHaveProperty('input');
    expect(posted).not.toHaveProperty('attributeSnapshot');
  });

  it('decrypts an encrypted false output, so an answered interrupt reads as already handled', async () => {
    const fetcher = codecAndRouteFetcher({ invoked: true, output: encryptedOutput }, { boolValue: false });
    await expect(invokeSessionAction(request, fetcher)).resolves.toEqual({ kind: 'already_handled' });
  });

  it('fails without a request to Dex Web when the codec endpoint cannot be reached', async () => {
    const fetcher = vi.fn(async () => { throw new TypeError('network'); });
    await expect(invokeSessionAction(request, fetcher)).resolves.toEqual({
      kind: 'failed', message: 'The codec endpoint could not be reached.',
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('refuses an input this browser cannot check', () => {
    expect(() => sessionActionInputValue(declaredResolveAction, { interrupt_id: 'c1' })).toThrow('approved is required');
    expect(() => sessionActionInputValue(declaredResolveAction, { interrupt_id: 'c1', approved: 'yes' })).toThrow('must be a bool');
    expect(() => sessionActionInputValue(declaredResolveAction, { interrupt_id: 'c1', approved: true, extra: 1 }))
      .toThrow('declares no input extra');
    const readsAttribute: FlowV2Action = {
      ...resolveAction,
      input: { kind: 'object', fields: [{ fieldName: 'k', valueType: 'string', source: 'attribute', attributeKey: 'K', required: true, description: '' }] },
    };
    expect(() => sessionActionInputValue(readsAttribute, {})).toThrow('cannot be encrypted');
  });
});

describe('isFalseSessionRPCOutput', () => {
  it('reads an encrypted output as not false without a codec endpoint', async () => {
    await expect(isFalseSessionRPCOutput(encryptedOutput, null, { flowId: 'f', flowType: 't' })).resolves.toBe(false);
    await expect(isFalseSessionRPCOutput(false, null, { flowId: 'f', flowType: 't' })).resolves.toBe(true);
  });
});

describe('invokeSessionAction', () => {
  const request = {
    flowType: 'SupportAgent', flowId: 'ses-1', action: resolveAction,
    input: resolveInterruptInput('c1', true), workQueuePermissions: ['support-agent.operate'], definitionRevision: 'rev',
    codec: null,
  };

  it('posts one call with its own input to the Action route', async () => {
    const fetcher = respond({ invoked: true, output: true });
    await expect(invokeSessionAction(request, fetcher)).resolves.toEqual({ kind: 'done' });
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/v2/actions');
    expect(JSON.parse(String(init.body))).toMatchObject({
      flowType: 'SupportAgent', flowId: 'ses-1', rpcName: 'resolve_interrupt',
      input: { interrupt_id: 'c1', approved: true },
    });
  });

  it('reads false from resolve_interrupt as already handled', async () => {
    await expect(invokeSessionAction(request, respond({ invoked: true, output: false }))).resolves.toEqual({ kind: 'already_handled' });
  });

  const lockConflict = () => new Response(
    JSON.stringify({ error: 'RpcLockConflictError: PendingInterrupts is locked', grpcCode: 10 }),
    { status: 502 },
  );

  it('retries a lock conflict, which committed nothing, until the RPC answers', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(lockConflict())
      .mockResolvedValueOnce(lockConflict())
      .mockResolvedValueOnce(new Response(JSON.stringify({ invoked: true, output: true }), { status: 200 }));
    await expect(invokeSessionAction(request, fetcher, [0, 0, 0])).resolves.toEqual({ kind: 'done' });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('says the session is busy after the retries, without calling it handled', async () => {
    const fetcher = vi.fn(async () => lockConflict());
    await expect(invokeSessionAction(request, fetcher, [0, 0, 0])).resolves.toEqual({
      kind: 'failed', message: 'The session is busy. Try again.',
    });
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it('waits 200, 500, then 1000 ms between lock conflict retries', () => {
    expect(LOCK_CONFLICT_RETRY_DELAYS_MS).toEqual([200, 500, 1000]);
  });

  it('reports false from a steer as refused, not as handled', async () => {
    const steer = { ...request, action: { ...resolveAction, rpcName: 'steer_user_message' }, input: { text: 'x' } };
    await expect(invokeSessionAction(steer, respond({ invoked: true, output: false }))).resolves.toMatchObject({ kind: 'refused' });
  });

  it('says no Worker is connected when the RPC dispatch finds none', async () => {
    const fetcher = respond({ error: 'resolve_interrupt failed', grpcCode: 14 }, 502);
    await expect(invokeSessionAction(request, fetcher)).resolves.toEqual({
      kind: 'failed',
      message: 'No Worker is connected to run this. Try again when Workers are back.',
    });
  });

  it('keeps other failures as failures', () => {
    expect(classifyActionFailure(new DexAPIError('worker RPC deadline exceeded', 408, 4)))
      .toEqual({ kind: 'failed', message: 'worker RPC deadline exceeded' });
  });
});

describe('resolveInterruptInput', () => {
  it('sends a reject reason only when there is one', () => {
    expect(resolveInterruptInput('c1', false, '  too large  ')).toEqual({ interrupt_id: 'c1', approved: false, rejection_message: 'too large' });
    expect(resolveInterruptInput('c1', false, ' ')).toEqual({ interrupt_id: 'c1', approved: false });
    expect(resolveInterruptInput('c1', true, 'ignored')).toEqual({ interrupt_id: 'c1', approved: true });
  });
});

describe('actionBlockedReason', () => {
  it('allows an Action that can run', () => {
    expect(actionBlockedReason('resolve_interrupt', resolveAction, openContext)).toBeNull();
  });

  it('says why an Action cannot run', () => {
    expect(actionBlockedReason('cancel_turn', undefined, openContext)).toBe("This Flow's definition declares no cancel_turn Action.");
    expect(actionBlockedReason('resolve_interrupt', resolveAction, { ...openContext, isFlowOpen: false })).toBe('The session is closed.');
    expect(actionBlockedReason('resolve_interrupt', resolveAction, { ...openContext, workQueuePermissions: [] }))
      .toBe('Choose Working as support-agent.operate to act.');
  });

});

describe('session routes with a codec endpoint', () => {
  const routeContext = {
    flowType: 'SupportAgent', flowId: 'ses-1', workQueuePermissions: ['support-agent.operate'], definitionRevision: 'rev', codec,
  };
  const encodedPlaintext = (fetcher: ReturnType<typeof vi.fn>) => {
    const [value] = postedBody(fetcher, '/encode').values as { objValue: { payload: string } }[];
    return JSON.parse(atob(value.objValue.payload)) as unknown;
  };

  it('encrypts the send_user_message input Dex Web would build, with the trimmed sender name', async () => {
    const fetcher = codecAndRouteFetcher({ invoked: true, output: encryptedOutput });
    await expect(sendSessionMessage(routeContext, 'Refund it', '  Alice ', fetcher)).resolves.toEqual({ kind: 'done' });
    expect(encodedPlaintext(fetcher)).toEqual({ text: 'Refund it', plan_mode: false, sender_name: 'Alice' });
    const posted = postedBody(fetcher, '/api/v2/agent-sessions/messages');
    expect(posted.encodedInput).toEqual({ objValue: { encoding: 'dex/1', payload: 'ZW52ZWxvcGU=' } });
    expect(posted).not.toHaveProperty('text');
    expect(posted).not.toHaveProperty('senderName');
  });

  it('checks the text and sender name that Dex Web cannot check in ciphertext', async () => {
    const fetcher = codecAndRouteFetcher({ invoked: true, output: true });
    await expect(sendSessionMessage(routeContext, '  ', null, fetcher)).resolves.toMatchObject({ kind: 'failed' });
    await expect(sendSessionMessage(routeContext, 'hi', 'A‮B', fetcher)).resolves.toMatchObject({ kind: 'failed' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('encrypts update_session_settings and reads an encrypted false as refused', async () => {
    const fetcher = codecAndRouteFetcher({ invoked: true, output: encryptedOutput }, { boolValue: false });
    await expect(updateSessionSettings(routeContext, { model: 'mock/other' }, fetcher)).resolves.toMatchObject({ kind: 'refused' });
    expect(encodedPlaintext(fetcher)).toEqual({ session_settings: { model: 'mock/other' } });
    expect(postedBody(fetcher, '/api/v2/agent-sessions/settings')).not.toHaveProperty('sessionSettings');
  });

  it('sends plaintext request fields without a codec endpoint', async () => {
    const fetcher = codecAndRouteFetcher({ invoked: true, output: true });
    await updateSessionSettings({ ...routeContext, codec: null }, { model: 'm' }, fetcher);
    expect(postedBody(fetcher, '/api/v2/agent-sessions/settings')).toMatchObject({ sessionSettings: { model: 'm' } });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
