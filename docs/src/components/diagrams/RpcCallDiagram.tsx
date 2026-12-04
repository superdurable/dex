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

import AnimatedConceptFigure from './AnimatedConceptFigure';
import {useStagePlayer} from './useStagePlayer';
import styles from './RpcCallDiagram.module.css';

type Copy = {
  application: string;
  yourCode: string;
  flow: string;
  external: string;
  clientWaiting: string;
  clientReplied: string;
  rpcRunning: string;
  rpcDone: string;
  staged: string;
  channelMessage: string;
  channelEmpty: string;
  channelClaimed: string;
  stepWaiting: string;
  stepReady: string;
  stepRunning: string;
  provider: string;
  providerName: string;
  providerNote: string;
  arrows: [string, string, string, string, string, string];
  stages: [ReactNode, ReactNode, ReactNode, ReactNode, ReactNode, ReactNode];
};

const EN: Copy = {
  application: 'Your application',
  yourCode: 'web handler',
  flow: 'Flow',
  external: 'External',
  clientWaiting: 'waits for reply',
  clientReplied: 'got the reply',
  rpcRunning: 'runs on a Worker',
  rpcDone: 'committed',
  staged: 'unsaved',
  channelMessage: '1 message',
  channelEmpty: 'empty',
  channelClaimed: 'published, claimed',
  stepWaiting: 'waiting',
  stepReady: 'message ready',
  stepRunning: 'running',
  provider: 'Provider',
  providerName: 'Shipping API',
  providerNote: 'called by a Step',
  arrows: ['call', 'write', 'publish', 'reply', 'run', 'call'],
  stages: [
    <>The Client calls <code>approveOrder</code>. A Worker runs the handler.</>,
    <>The handler sets <code>status</code>, not yet saved.</>,
    <>It publishes to <code>approvals</code>, not yet saved.</>,
    <>Dex commits both changes and releases the waiting Step.</>,
    <>The reply and the Step's run come in either order.</>,
    <>The Step calls the provider.</>,
  ],
};

const ZH: Copy = {
  application: '你的应用',
  yourCode: 'web handler',
  flow: 'Flow',
  external: '外部',
  clientWaiting: '等待回复',
  clientReplied: '已收到回复',
  rpcRunning: '在 Worker 上运行',
  rpcDone: '已提交',
  staged: '未保存',
  channelMessage: '1 条消息',
  channelEmpty: '空',
  channelClaimed: '已发布并领取',
  stepWaiting: '等待中',
  stepReady: '已就绪',
  stepRunning: '运行中',
  provider: '外部服务',
  providerName: '物流 API',
  providerNote: '由 Step 调用',
  arrows: ['调用', '写入', '发布', '回复', '执行', '调用'],
  stages: [
    <>Client 调用 <code>approveOrder</code>，Worker 运行 handler。</>,
    <>handler 设置 <code>status</code>，此时尚未保存。</>,
    <>handler 发布到 <code>approvals</code>，此时尚未保存。</>,
    <>Dex 一次提交这两项修改，并放行等待中的 Step。</>,
    <>回复和 Step 的运行先后不定。</>,
    <>Step 调用外部服务。</>,
  ],
};

/** Stage five draws both independent paths. */
const COMMIT_STAGE = 4;
const ALL_DONE = 7;
const STAGE_DURATIONS_MS = [1500, 1500, 1500, 1800, 1800, 1800];

type Point = {x: number; y: number};
type ArrowTone = 'accent' | 'external';
type NoteTone = 'accent' | 'wait' | 'strong';

function arrowState(number: number, stage: number): string {
  if (stage === ALL_DONE) return styles.complete;
  if (stage === number) return styles.active;
  if (stage > number) return styles.done;
  return styles.pending;
}

/** A 2px line whose head matches the shared 10x7 arrowhead. */
function CallArrow({
  number,
  stage,
  from,
  to,
  label,
  labelAt,
  tone = 'accent',
}: {
  number: number;
  stage: number;
  from: Point;
  to: Point;
  label: string;
  labelAt: Point;
  tone?: ArrowTone;
}): ReactNode {
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  const along = {x: Math.cos(angle), y: Math.sin(angle)};
  const across = {x: -along.y, y: along.x};
  const base = {x: to.x - 7 * along.x, y: to.y - 7 * along.y};
  const head = [
    `${to.x},${to.y}`,
    `${base.x + 5 * across.x},${base.y + 5 * across.y}`,
    `${base.x - 5 * across.x},${base.y - 5 * across.y}`,
  ].join(' ');
  return (
    <g className={clsx(styles.arrow, tone === 'external' && styles.arrowExternal, arrowState(number, stage))}>
      <line x1={from.x} y1={from.y} x2={to.x - 6 * along.x} y2={to.y - 6 * along.y} />
      <polygon points={head} />
      <circle className={styles.arrowBadge} cx={labelAt.x} cy={labelAt.y} r={8} />
      <text className={styles.arrowBadgeText} x={labelAt.x} y={labelAt.y + 4} textAnchor="middle">
        {number}
      </text>
      <text className={styles.arrowLabel} x={labelAt.x + 12} y={labelAt.y + 4}>
        {label}
      </text>
    </g>
  );
}

function Tile({
  x,
  y,
  width,
  kind,
  name,
  note,
  noteTone,
  isFocused,
  tone,
  isCodeName = true,
}: {
  isCodeName?: boolean;
  x: number;
  y: number;
  width: number;
  kind: string;
  name: string;
  note: string;
  noteTone?: NoteTone;
  isFocused: boolean;
  tone?: 'external';
}): ReactNode {
  return (
    <g className={clsx(styles.tile, isFocused && styles.tileFocused, tone === 'external' && styles.tileExternal)}>
      <rect className={styles.tileFrame} x={x} y={y} width={width} height={76} rx={12} />
      <text className={styles.kind} x={x + 12} y={y + 22}>
        {kind}
      </text>
      <text className={clsx(tone === 'external' || !isCodeName ? styles.title : styles.name)} x={x + 12} y={y + 44}>
        {name}
      </text>
      <text
        className={clsx(
          styles.note,
          noteTone === 'accent' && styles.noteAccent,
          noteTone === 'wait' && styles.noteWait,
          noteTone === 'strong' && styles.noteStrong,
        )}
        x={x + 12}
        y={y + 64}>
        {note}
      </text>
    </g>
  );
}

/**
 * One RPC call over time: a Worker runs the handler, which stages an Attribute write and a Channel publish;
 * Dex commits both and releases the waiting Step, then the reply and the Step's run proceed independently,
 * and the Step calls the provider.
 */
export default function RpcCallDiagram({markdownDescription}: {markdownDescription: string}): ReactNode {
  const {i18n} = useDocusaurusContext();
  const copy = i18n.currentLocale === 'zh-Hans' ? ZH : EN;
  const player = useStagePlayer({stageDurationsMs: STAGE_DURATIONS_MS, stillStage: STAGE_DURATIONS_MS.length - 1});
  const stage = player.isStill ? ALL_DONE : player.stage + 1;
  const isCommitted = stage >= COMMIT_STAGE;
  const isClaimed = stage === COMMIT_STAGE;
  const attributeNote = isCommitted ? '= approved' : stage >= 2 ? `approved · ${copy.staged}` : '= pending';
  const channelNote = isClaimed
    ? copy.channelClaimed
    : stage === 3
      ? `${copy.channelMessage} · ${copy.staged}`
      : copy.channelEmpty;
  const stepNote = stage >= 5 ? copy.stepRunning : isClaimed ? copy.stepReady : copy.stepWaiting;
  const stepNoteTone: NoteTone = stage >= 5 ? 'strong' : isClaimed ? 'accent' : 'wait';
  return (
    <AnimatedConceptFigure label={markdownDescription} player={player} stages={copy.stages}>
      <svg className={styles.canvas} viewBox="0 0 720 290" aria-hidden="true" focusable="false">
        <rect className={styles.groupApp} x={0} y={0} width={148} height={290} rx={16} />
        <rect className={styles.groupFlow} x={164} y={0} width={388} height={290} rx={16} />
        <rect className={styles.groupExternal} x={568} y={0} width={152} height={290} rx={16} />
        <text className={styles.groupLabel} x={16} y={28}>
          {copy.application}
        </text>
        <text className={clsx(styles.groupLabel, styles.groupLabelFlow)} x={180} y={28}>
          {copy.flow}
        </text>
        <text className={clsx(styles.groupLabel, styles.groupLabelExternal)} x={584} y={28}>
          {copy.external}
        </text>

        <Tile
          x={16}
          y={60}
          width={116}
          kind={copy.yourCode}
          name="Client"
          isCodeName={false}
          note={stage >= 5 ? copy.clientReplied : copy.clientWaiting}
          noteTone={stage >= 5 ? 'strong' : 'wait'}
          isFocused={stage === 1 || stage === 5}
        />
        <Tile
          x={184}
          y={60}
          width={140}
          kind="RPC"
          name="approveOrder"
          note={isCommitted ? copy.rpcDone : copy.rpcRunning}
          noteTone={isCommitted ? 'accent' : 'strong'}
          isFocused={stage >= 1 && stage <= COMMIT_STAGE}
        />
        <Tile
          x={392}
          y={60}
          width={140}
          kind="Attribute"
          name="status"
          note={attributeNote}
          noteTone={isCommitted ? 'accent' : undefined}
          isFocused={stage === 2 || stage === COMMIT_STAGE}
        />
        <Tile
          x={184}
          y={196}
          width={140}
          kind="Channel"
          name="approvals"
          note={channelNote}
          noteTone={isClaimed ? 'accent' : undefined}
          isFocused={stage === 3 || stage === COMMIT_STAGE}
        />
        <Tile
          x={392}
          y={196}
          width={140}
          kind="Step"
          name="FulfillOrder"
          note={stepNote}
          noteTone={stepNoteTone}
          isFocused={stage === COMMIT_STAGE || stage === 5}
        />
        <Tile
          x={584}
          y={196}
          width={120}
          kind={copy.provider}
          name={copy.providerName}
          note={copy.providerNote}
          tone="external"
          isFocused={stage === 6}
        />

        <CallArrow number={1} stage={stage} from={{x: 132, y: 84}} to={{x: 184, y: 84}} label={copy.arrows[0]} labelAt={{x: 144, y: 70}} />
        <CallArrow number={2} stage={stage} from={{x: 324, y: 98}} to={{x: 392, y: 98}} label={copy.arrows[1]} labelAt={{x: 336, y: 84}} />
        <CallArrow number={3} stage={stage} from={{x: 254, y: 136}} to={{x: 254, y: 196}} label={copy.arrows[2]} labelAt={{x: 270, y: 166}} />
        <CallArrow number={5} stage={stage} from={{x: 184, y: 116}} to={{x: 132, y: 116}} label={copy.arrows[3]} labelAt={{x: 144, y: 132}} />
        <CallArrow number={5} stage={stage} from={{x: 324, y: 234}} to={{x: 392, y: 234}} label={copy.arrows[4]} labelAt={{x: 336, y: 220}} />
        <CallArrow
          number={6}
          stage={stage}
          from={{x: 532, y: 234}}
          to={{x: 584, y: 234}}
          label={copy.arrows[5]}
          labelAt={{x: 542, y: 220}}
          tone="external"
        />
      </svg>
    </AnimatedConceptFigure>
  );
}
