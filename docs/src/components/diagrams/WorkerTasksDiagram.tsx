/*
 * Copyright (c) 2026 Super Durable, Inc.
 *
 * Licensed under the Super Durable Source License 1.0.
 * You may not use this file except in compliance with the License.
 * See the LICENSE file in the repository root.
 *
 * SPDX-License-Identifier: LicenseRef-Super-Durable-1.0
 */

import React, {type ReactNode} from 'react';
import clsx from 'clsx';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import type {LucideIcon} from 'lucide-react';
import {Cpu, Server} from 'lucide-react';

import {IconBadge} from '../conceptDiagram/ConceptDiagram';
import AnimatedConceptFigure from './AnimatedConceptFigure';
import {useStagePlayer} from './useStagePlayer';
import styles from './WorkerTasksDiagram.module.css';

type StreamState = 'closed' | 'idle' | 'step' | 'rpc';
/** A task travels left to the Worker; a result travels right to Dex Server. */
type Trip = 'task' | 'result';
type Stream = {state: StreamState; trip?: Trip; isOpening?: boolean};
type Stage = {streams: Stream[]; queuedSteps: number};

const STAGE_MS = 2200;
const STILL_STAGE = 3;

// Four task slots and a floor of two keep the picture small; the defaults are larger.
const STAGES: Stage[] = [
  {streams: [{state: 'idle'}, {state: 'idle'}, {state: 'closed'}, {state: 'closed'}], queuedSteps: 0},
  {streams: [{state: 'step', trip: 'task'}, {state: 'idle'}, {state: 'closed'}, {state: 'closed'}], queuedSteps: 0},
  {
    streams: [
      {state: 'step'},
      {state: 'rpc', trip: 'task'},
      {state: 'step', trip: 'task', isOpening: true},
      {state: 'step', trip: 'task', isOpening: true},
    ],
    queuedSteps: 0,
  },
  {streams: [{state: 'step'}, {state: 'rpc'}, {state: 'step'}, {state: 'step'}], queuedSteps: 1},
  {streams: [{state: 'idle', trip: 'result'}, {state: 'rpc'}, {state: 'step'}, {state: 'step'}], queuedSteps: 1},
  {streams: [{state: 'step', trip: 'task'}, {state: 'rpc'}, {state: 'step'}, {state: 'step'}], queuedSteps: 0},
];

type Copy = {
  example: string;
  lanes: {worker: string; server: string};
  roles: {worker: string; server: string};
  worker: Record<StreamState, string>;
  server: {idle: string; task: string; result: string; busy: string; opened: string};
  queue: {empty: string; waiting: string};
  queueLabel: string;
  stages: string[];
};

const EN: Copy = {
  example: 'Example: an adaptive Worker with four task slots and no reserved RPC slot',
  lanes: {worker: 'Your application (Worker)', server: 'Dex Server'},
  roles: {worker: 'Concurrent task limit: 4', server: 'Sends tasks, saves results'},
  worker: {closed: 'Not open', idle: 'Idle stream', step: 'Runs a Step', rpc: 'Runs an RPC handler'},
  server: {idle: 'Waits for a task', task: 'Sends a task', result: 'Saves the result', busy: 'Stream busy', opened: 'New stream'},
  queue: {empty: 'Empty', waiting: '1 Step waits'},
  queueLabel: 'Step task queue',
  stages: [
    'Idle streams wait for a task.',
    'A Step arrives on one stream.',
    'An RPC takes the last idle stream, so the Worker opens two more.',
    'With every stream busy, a new Step waits in Dex.',
    'A result returns, and that stream is idle again.',
    'In this example, the waiting Step goes to that stream.',
  ],
};

const ZH: Copy = {
  example: '示例：一个自适应 Worker，有四个任务槽，没有保留的 RPC 槽',
  lanes: {worker: '你的应用（Worker）', server: 'Dex Server'},
  roles: {worker: '并发任务上限：4', server: '发送任务，保存结果'},
  worker: {closed: '未打开', idle: '空闲 stream', step: '运行 Step', rpc: '运行 RPC handler'},
  server: {idle: '等待任务', task: '发送任务', result: '保存结果', busy: 'stream 忙碌', opened: '新 stream'},
  queue: {empty: '空', waiting: '1 个 Step 在等'},
  queueLabel: 'Step task queue',
  stages: [
    '空闲的 stream 等待任务。',
    '一个 Step 从一条 stream 到达。',
    '一个 RPC 占用最后一条空闲 stream，Worker 再打开两条。',
    '所有 stream 都忙时，新的 Step 在 Dex 里等待。',
    '结果返回，这条 stream 重新空闲。',
    '在这个例子里，等待的 Step 交给这条 stream。',
  ],
};

const STAGE_DURATIONS_MS = STAGES.map(() => STAGE_MS);

function Lane({icon, title, role, isAccent}: {icon: LucideIcon; title: string; role: string; isAccent?: boolean}): ReactNode {
  return (
    <div className={clsx(styles.lane, isAccent && styles.laneAccent)}>
      <IconBadge icon={icon} tone={isAccent ? 'accent' : 'neutral'} isSolid={isAccent} isSmall />
      <span className={styles.laneText}>
        <b className={styles.laneTitle}>{title}</b>
        <span className={styles.laneRole}>{role}</span>
      </span>
    </div>
  );
}

function Link({stream, isMoving, stageKey}: {stream: Stream; isMoving: boolean; stageKey: number}): ReactNode {
  if (stream.state === 'closed') return <span className={styles.link} />;
  return (
    <span
      className={clsx(
        styles.link,
        styles.linkDrawn,
        stream.trip === 'task' && styles.headLeft,
        stream.trip === 'result' && styles.headRight,
      )}>
      <span className={styles.line} />
      {isMoving && stream.trip ? (
        <span key={stageKey} className={clsx(styles.dot, stream.trip === 'task' ? styles.dotLeft : styles.dotRight)} />
      ) : null}
    </span>
  );
}

function serverText(stream: Stream, copy: Copy): string {
  if (stream.state === 'closed') return '';
  if (stream.trip === 'result') return copy.server.result;
  if (stream.trip === 'task') return stream.isOpening ? copy.server.opened : copy.server.task;
  return stream.state === 'idle' ? copy.server.idle : copy.server.busy;
}

/**
 * How a Worker gets work: Dex Server sends tasks down the Worker's open streams, one task per stream.
 * With reduced motion, or before it scrolls into view, the stage at the task limit shows.
 */
export default function WorkerTasksDiagram({markdownDescription}: {markdownDescription: string}): ReactNode {
  const {i18n} = useDocusaurusContext();
  const copy = i18n.currentLocale === 'zh-Hans' ? ZH : EN;
  const player = useStagePlayer({stageDurationsMs: STAGE_DURATIONS_MS, stillStage: STILL_STAGE});
  const stage = STAGES[player.stage] ?? STAGES[STILL_STAGE];
  const isMoving = !player.isStill && !player.isPaused;
  return (
    <AnimatedConceptFigure label={markdownDescription} player={player} stages={copy.stages} className={styles.figure}>
      <p className={styles.example}>{copy.example}</p>
      <div className={styles.grid}>
        <span />
        <Lane icon={Cpu} title={copy.lanes.worker} role={copy.roles.worker} />
        <span />
        <Lane icon={Server} title={copy.lanes.server} role={copy.roles.server} isAccent />
        {stage.streams.map((stream, index) => {
          const isActive = !player.isStill && stream.trip !== undefined;
          const rowClass = clsx(styles.cell, isActive && styles.active, stream.state === 'closed' && styles.closed);
          const isBusy = stream.state === 'step' || stream.state === 'rpc';
          return (
            <React.Fragment key={index}>
              <span className={clsx(rowClass, styles.number)}>{index + 1}</span>
              <span className={clsx(rowClass, styles.workerCell)}>
                <span className={clsx(styles.slot, isBusy && styles.slotBusy, stream.state === 'idle' && styles.slotIdle)} />
                <span className={clsx(!isBusy && styles.muted, isBusy && styles.busyText)}>{copy.worker[stream.state]}</span>
              </span>
              <span className={clsx(rowClass, styles.linkCell)}>
                <Link stream={stream} isMoving={isActive && isMoving} stageKey={player.stage} />
              </span>
              <span className={clsx(rowClass, styles.serverCell)}>{serverText(stream, copy)}</span>
            </React.Fragment>
          );
        })}
        <span className={styles.queueGap} />
        <span className={styles.queueGap} />
        <span className={styles.queueGap} />
        <span className={clsx(styles.cell, styles.queue, stage.queuedSteps > 0 && styles.queueWaiting)}>
          <b className={styles.queueLabel}>{copy.queueLabel}</b>
          <span>{stage.queuedSteps > 0 ? copy.queue.waiting : copy.queue.empty}</span>
        </span>
      </div>
    </AnimatedConceptFigure>
  );
}
