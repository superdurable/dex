// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActiveStepExecution, FlowHistoryEvent } from '@/lib/types';
import { flowIdPrefixQuery, linkedRunPathOf } from '../../components/frame/JumpTo';
import { OperateMenu } from './OperateMenu';
import { barFlowIdOf } from './RunFactsMenu';
import { runFailureOf, runStateOf, runStateShortLabel } from './RunFailureLine';

afterEach(cleanup);

function renderOperate(isRunning: boolean) {
  const onStop = vi.fn();
  const onTimeTravel = vi.fn();
  render(<MemoryRouter><OperateMenu isRunning={isRunning} onStop={onStop} onTimeTravel={onTimeTravel} /></MemoryRouter>);
  return { onStop, onTimeTravel };
}

describe('Operate', () => {
  it('leads with Stop while the run runs and keeps Time travel one menu away', () => {
    const { onStop, onTimeTravel } = renderOperate(true);
    fireEvent.click(screen.getByRole('button', { name: 'Stop…' }));
    expect(onStop).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'More run actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /^Time travel/ }));
    expect(onTimeTravel).toHaveBeenCalledOnce();
  });

  it('offers only Time travel once the run ended', () => {
    const { onTimeTravel } = renderOperate(false);
    expect(screen.queryByRole('button', { name: 'Stop…' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'More run actions' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Time travel…' }));
    expect(onTimeTravel).toHaveBeenCalledOnce();
  });
});

function event(eventId: number, type: FlowHistoryEvent['type'], payload: Record<string, unknown> = {}): FlowHistoryEvent {
  return { eventId: BigInt(eventId), eventTime: null, type, payload };
}

describe('run failure line', () => {
  it('names the closing error and points at the last failed Step event', () => {
    expect(runFailureOf([
      event(5, 'StepExecuteCompleted'),
      event(6, 'StepExecuteFailed'),
      event(7, 'FlowClosed', { errorMessage: ' card declined ' }),
    ])).toEqual({ message: 'card declined', eventId: 6n });
  });

  it('points at FlowClosed when no Step failed, and says nothing without an error', () => {
    expect(runFailureOf([event(3, 'FlowClosed', { errorMessage: 'timed out' })])).toEqual({ message: 'timed out', eventId: 3n });
    expect(runFailureOf([event(3, 'FlowClosed', {})])).toBeNull();
    expect(runFailureOf([event(3, 'StepExecuteFailed')])).toBeNull();
  });
});

describe('bar Flow ID', () => {
  it("drops a SubFlow's parent prefix only for the named parent", () => {
    expect(barFlowIdOf('SubFlow:order-1-CreateShipment-1-0', 'order-1')).toBe('CreateShipment-1-0');
    expect(barFlowIdOf('SubFlow:order-1-CreateShipment-1-0', 'order-2')).toBe('SubFlow:order-1-CreateShipment-1-0');
    expect(barFlowIdOf('order-1')).toBe('order-1');
  });
});

describe('run state line', () => {
  it('names the newest event and the newest Step, whatever order events arrive in', () => {
    const events = [
      event(9, 'StepWaitForCompleted', { context: { stepType: 'AwaitNextWindow' } }),
      event(4, 'StepExecuteCompleted', { context: { stepType: 'SyncBatch' } }),
    ];
    expect(runStateOf(events, true)).toEqual({ isOpen: true, title: 'Waiting for conditions', stepType: 'AwaitNextWindow', eventId: 9n });
    expect(runStateOf([], false)).toBeNull();
  });

  it('counts down only timers still pending for the matching Step execution', () => {
    const wait = event(9, 'StepWaitForCompleted', { context: { stepExecutionId: 'Review-1' } });
    const firesAtMs = Date.parse('2026-01-01T00:10:00Z');
    const step: ActiveStepExecution = {
      stepExecutionId: 'Review-1',
      stepType: 'Review',
      fromStepExecutionId: '',
      phase: 'Waiting',
      stepExecutionLocals: [],
      timers: [
        { conditionId: 'later', firingUnixTimestampSeconds: firesAtMs / 1000 + 600, status: 1 },
        { conditionId: 'pending', firingUnixTimestampSeconds: String(firesAtMs / 1000), status: 1 },
        { conditionId: 'fired', firingUnixTimestampSeconds: firesAtMs / 1000 - 60, status: 2 },
        { conditionId: 'skipped', firingUnixTimestampSeconds: firesAtMs / 1000 - 120, status: 3 },
      ],
    };
    expect(runStateOf([wait], true, [step])?.timer).toEqual({ conditionId: 'pending', firesAtMs });
    expect(runStateOf([wait], true, [{ ...step, stepExecutionId: 'Review-2' }])?.timer).toBeUndefined();
    expect(runStateOf([wait], false, [step])?.timer).toBeUndefined();
  });

  it('says in a few words what the run does now, for the end of the Timeline lane', () => {
    const firesAtMs = Date.parse('2026-01-03T06:00:00Z');
    const waiting = { isOpen: true, title: 'Waiting for conditions', stepType: 'AwaitNextWindow', eventId: 9n, timer: { conditionId: 'next-sync-window', firesAtMs } };
    expect(runStateShortLabel(waiting, Date.parse('2026-01-01T00:00:00Z'))).toBe('Now · waiting · fires in 2d 6h');
    expect(runStateShortLabel(waiting, firesAtMs + 1)).toBe('Now · waiting · timer due');
    expect(runStateShortLabel({ ...waiting, timer: undefined, title: 'Execute running' }, 0)).toBe('Now · execute running');
    expect(runStateShortLabel({ ...waiting, isOpen: false }, 0)).toBe('Ended');
  });
});

describe('jump to', () => {
  it('opens a pasted run link as that run and searches anything else by Flow ID prefix', () => {
    expect(linkedRunPathOf('http://127.0.0.1:8802/v1/flows/order-1/run-2?view=timeline')).toBe('/v1/flows/order-1/run-2');
    expect(linkedRunPathOf('/dex/v1/flows/SubFlow%3Aa')).toBe('/v1/flows/SubFlow%3Aa');
    expect(linkedRunPathOf('order-1')).toBeNull();
    expect(flowIdPrefixQuery('order-"1')).toBe('WorkflowId STARTS_WITH "order-\\"1"');
  });
});
