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
import {Cpu, Laptop, Server} from 'lucide-react';

import {IconBadge} from '../conceptDiagram/ConceptDiagram';
import AnimatedConceptFigure from './AnimatedConceptFigure';
import {useStagePlayer} from './useStagePlayer';
import styles from './ClientRequestsDiagram.module.css';

/** One trip of a request or reply along an arrow; the delay is from the start of its row. */
type Trip = {direction: 'right' | 'left'; delayMs: number};
type Row = {
  call?: string;
  client?: string;
  clientToServer: Trip[];
  server: string;
  serverToWorker: Trip[];
  worker?: string;
  isWorkerIdle?: boolean;
};
type Copy = {
  lanes: {client: string; server: string; worker: string};
  roles: {client: string; server: string; worker: string};
  rows: Row[];
  stages: string[];
};

const ROW_MS = 1800;

function rows(text: {
  start: string;
  invoke: string;
  read: string;
  wait: string;
  follow: string;
  saves: string;
  getsReply: string;
  repliesAndDispatches: string;
  runsStep: string;
  routes: string;
  runsRpc: string;
  reads: string;
  notNeeded: string;
  answers: string;
  completes: string;
  relays: string;
  writes: string;
}): Row[] {
  return [
    {
      call: text.start,
      clientToServer: [{direction: 'right', delayMs: 0}],
      server: text.saves,
      serverToWorker: [],
    },
    {
      // Same delay on both links: the reply and the start Step are not ordered.
      client: text.getsReply,
      clientToServer: [{direction: 'left', delayMs: 200}],
      server: text.repliesAndDispatches,
      serverToWorker: [{direction: 'right', delayMs: 200}],
      worker: text.runsStep,
    },
    {
      call: text.invoke,
      clientToServer: [{direction: 'right', delayMs: 0}, {direction: 'left', delayMs: 1200}],
      server: text.routes,
      serverToWorker: [{direction: 'right', delayMs: 400}, {direction: 'left', delayMs: 800}],
      worker: text.runsRpc,
    },
    {
      call: text.read,
      clientToServer: [{direction: 'right', delayMs: 0}, {direction: 'left', delayMs: 700}],
      server: text.reads,
      serverToWorker: [],
      worker: text.notNeeded,
      isWorkerIdle: true,
    },
    {
      call: text.wait,
      clientToServer: [{direction: 'right', delayMs: 0}, {direction: 'left', delayMs: 1200}],
      server: text.answers,
      serverToWorker: [{direction: 'left', delayMs: 600}],
      worker: text.completes,
    },
    {
      call: text.follow,
      clientToServer: [{direction: 'left', delayMs: 700}],
      server: text.relays,
      serverToWorker: [{direction: 'left', delayMs: 200}],
      worker: text.writes,
    },
  ];
}

const EN: Copy = {
  lanes: {client: 'Client', server: 'Dex Server', worker: 'Worker'},
  roles: {client: 'In your API service', server: 'Saves Flow state', worker: 'Runs Flow code'},
  rows: rows({
    start: 'Start a Flow',
    invoke: 'Invoke an RPC',
    read: 'Read Attributes',
    wait: 'Wait for a Step',
    follow: 'Follow a Stream',
    saves: 'Saves the Flow',
    getsReply: 'Gets the reply',
    repliesAndDispatches: 'Replies and dispatches a Step',
    runsStep: 'Runs the start Step',
    routes: 'Routes the call',
    runsRpc: 'Runs the RPC handler',
    reads: 'Reads saved values',
    notNeeded: 'Not needed',
    answers: 'Answers on completion, close, or timeout',
    completes: 'Completes the Step',
    relays: 'Relays updates',
    writes: 'Writes progress',
  }),
  stages: [
    'Start a Flow: the server saves it.',
    'The reply and the start Step follow, in no fixed order.',
    'A new RPC request: a Worker runs its handler.',
    'Read Attributes: the server answers alone.',
    'Wait for a Step: it returns on completion, close, or timeout.',
    'Follow a Stream: the server relays progress.',
  ],
};

const ZH: Copy = {
  lanes: {client: 'Client', server: 'Dex Server', worker: 'Worker'},
  roles: {client: '在你的 API 服务里', server: '保存 Flow 状态', worker: '运行 Flow 代码'},
  rows: rows({
    start: '启动 Flow',
    invoke: '调用 RPC',
    read: '读取 Attribute',
    wait: '等待 Step',
    follow: '跟随 Stream',
    saves: '保存 Flow',
    getsReply: '收到回复',
    repliesAndDispatches: '回复并派发 Step',
    runsStep: '运行启动 Step',
    routes: '转交调用',
    runsRpc: '运行 RPC handler',
    reads: '读取已保存的值',
    notNeeded: '不需要',
    answers: '完成、关闭或超时时返回',
    completes: '完成 Step',
    relays: '转发更新',
    writes: '写入进度',
  }),
  stages: [
    '启动 Flow：server 保存它。',
    '之后的回复和启动 Step 互不依赖，先后不定。',
    '新的 RPC 请求：Worker 运行它的 handler。',
    '读取 Attribute：server 自己回答。',
    '等待 Step：Step 完成、Flow 关闭或超时时返回。',
    '跟随 Stream：server 转发进度。',
  ],
};

const ROW_DURATIONS_MS = Array.from({length: 6}, () => ROW_MS);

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

function Link({trips, isMoving}: {trips: Trip[]; isMoving: boolean}): ReactNode {
  if (trips.length === 0) return <span className={styles.link} />;
  const hasRight = trips.some((trip) => trip.direction === 'right');
  const hasLeft = trips.some((trip) => trip.direction === 'left');
  return (
    <span className={clsx(styles.link, styles.linkDrawn, hasRight && styles.headRight, hasLeft && styles.headLeft)}>
      <span className={styles.line} />
      {isMoving
        ? trips.map((trip) => (
            <span
              key={`${trip.direction}-${trip.delayMs}`}
              className={clsx(styles.dot, trip.direction === 'right' ? styles.dotRight : styles.dotLeft)}
              style={{animationDelay: `${trip.delayMs}ms`}}
            />
          ))
        : null}
    </span>
  );
}

/**
 * The Client's calls, one row at a time: each goes to Dex Server, and only some reach a Worker.
 * With reduced motion, or before it scrolls into view, every row shows at once.
 */
export default function ClientRequestsDiagram({markdownDescription}: {markdownDescription: string}): ReactNode {
  const {i18n} = useDocusaurusContext();
  const copy = i18n.currentLocale === 'zh-Hans' ? ZH : EN;
  const player = useStagePlayer({stageDurationsMs: ROW_DURATIONS_MS, stillStage: 0});
  const active = player.isStill ? null : player.stage;
  return (
    <AnimatedConceptFigure label={markdownDescription} player={player} stages={copy.stages} className={styles.figure}>
      <div className={styles.grid}>
        <span />
        <Lane icon={Laptop} title={copy.lanes.client} role={copy.roles.client} />
        <span />
        <Lane icon={Server} title={copy.lanes.server} role={copy.roles.server} isAccent />
        <span />
        <Lane icon={Cpu} title={copy.lanes.worker} role={copy.roles.worker} />
        {copy.rows.map((row, index) => {
          const isActive = active === index;
          const isDim = active !== null && !isActive;
          const rowClass = clsx(styles.cell, isActive && styles.active, isDim && styles.dim);
          return (
            <React.Fragment key={index}>
              <span className={clsx(rowClass, styles.number)}>{index + 1}</span>
              <span className={rowClass}>
                {row.call ? <b className={styles.call}>{row.call}</b> : <span className={styles.muted}>{row.client}</span>}
              </span>
              <span className={clsx(rowClass, styles.linkCell)}>
                <Link trips={row.clientToServer} isMoving={isActive && !player.isPaused} />
              </span>
              <span className={clsx(rowClass, styles.serverCell)}>{row.server}</span>
              <span className={clsx(rowClass, styles.linkCell)}>
                <Link trips={row.serverToWorker} isMoving={isActive && !player.isPaused} />
              </span>
              <span className={clsx(rowClass, styles.workerCell, row.isWorkerIdle && styles.muted)}>{row.worker}</span>
            </React.Fragment>
          );
        })}
      </div>
    </AnimatedConceptFigure>
  );
}
