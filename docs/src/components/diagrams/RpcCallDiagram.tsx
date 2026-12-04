/*
 * Copyright (c) 2026 Super Durable, Inc.
 *
 * Licensed under the Super Durable Source License 1.0.
 * You may not use this file except in compliance with the License.
 * See the LICENSE file in the repository root.
 *
 * SPDX-License-Identifier: LicenseRef-Super-Durable-1.0
 */

import React, {type ReactNode, useEffect, useRef, useState} from 'react';
import clsx from 'clsx';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';

import {ConceptDiagramFrame} from '../conceptDiagram/ConceptDiagram';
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
  channelMessage: string;
  channelEmpty: string;
  stepWaiting: string;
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
  rpcRunning: 'running',
  rpcDone: 'done',
  channelMessage: '1 message',
  channelEmpty: 'empty',
  stepWaiting: 'waiting',
  stepRunning: 'running',
  provider: 'Provider',
  providerName: 'Shipping API',
  providerNote: 'called by a Step',
  arrows: ['call', 'write', 'publish', 'reply', 'receive', 'call'],
  stages: [
    <>Client calls <code>approveOrder</code></>,
    <>RPC writes <code>status</code></>,
    <>RPC publishes to <code>approvals</code></>,
    <>Dex saves; the caller gets the reply</>,
    <>The waiting Step receives and runs</>,
    <>The Step calls the provider</>,
  ],
};

const ZH: Copy = {
  application: '你的应用',
  yourCode: 'web handler',
  flow: 'Flow',
  external: '外部',
  clientWaiting: '等待回复',
  clientReplied: '已收到回复',
  rpcRunning: '运行中',
  rpcDone: '完成',
  channelMessage: '1 条消息',
  channelEmpty: '空',
  stepWaiting: '等待中',
  stepRunning: '运行中',
  provider: '外部服务',
  providerName: '物流 API',
  providerNote: '由 Step 调用',
  arrows: ['调用', '写入', '发布', '回复', '接收', '调用'],
  stages: [
    <>Client 调用 <code>approveOrder</code></>,
    <>RPC 写入 <code>status</code></>,
    <>RPC 发布到 <code>approvals</code></>,
    <>Dex 保存，调用方拿到回复</>,
    <>等待中的 Step 收到消息并运行</>,
    <>Step 调用外部服务</>,
  ],
};

/** Stage 0 is the clear start; stages 1 to 6 follow the call; ALL_DONE is the complete still picture. */
const ALL_DONE = 7;
const STAGE_MS = [1200, 1400, 1400, 1400, 1400, 1400, 1400, 1800];

function usePrefersReducedMotion(): boolean {
  const [isReduced, setIsReduced] = useState(false);
  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    setIsReduced(query.matches);
    const onChange = (): void => setIsReduced(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return isReduced;
}

/** Loops through the stages while the figure is on screen; shows the complete picture otherwise. */
function useLoopingStage(isReduced: boolean): [number, React.RefObject<HTMLDivElement>] {
  const ref = useRef<HTMLDivElement>(null);
  const [stage, setStage] = useState(ALL_DONE);
  const [isVisible, setIsVisible] = useState(false);
  useEffect(() => {
    if (isReduced || typeof IntersectionObserver === 'undefined' || !ref.current) return undefined;
    const observer = new IntersectionObserver((entries) => setIsVisible(entries.some((entry) => entry.isIntersecting)), {
      threshold: 0.3,
    });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [isReduced]);
  useEffect(() => {
    if (isReduced || !isVisible) return undefined;
    const timer = window.setTimeout(() => setStage((current) => (current + 1) % (ALL_DONE + 1)), STAGE_MS[stage]);
    return () => window.clearTimeout(timer);
  }, [stage, isVisible, isReduced]);
  useEffect(() => {
    if (isReduced) setStage(ALL_DONE);
    else if (isVisible) setStage(0);
  }, [isReduced, isVisible]);
  return [stage, ref];
}

type Point = {x: number; y: number};

function arrowState(number: number, stage: number): string {
  if (stage === number) return styles.active;
  if (stage > number) return styles.done;
  return styles.pending;
}

function CallArrow({
  number,
  stage,
  from,
  to,
  label,
  labelAt,
  isExternal,
}: {
  number: number;
  stage: number;
  from: Point;
  to: Point;
  label: string;
  labelAt: Point;
  isExternal?: boolean;
}): ReactNode {
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  const head = [0, 0.45, -0.45]
    .map((spread, index) => {
      const length = index === 0 ? 0 : 8;
      return `${to.x - length * Math.cos(angle + spread)},${to.y - length * Math.sin(angle + spread)}`;
    })
    .join(' ');
  return (
    <g className={clsx(styles.arrow, arrowState(number, stage), isExternal && styles.arrowExternal)}>
      <line x1={from.x} y1={from.y} x2={to.x - 4 * Math.cos(angle)} y2={to.y - 4 * Math.sin(angle)} />
      <polygon points={head} />
      <circle className={styles.badge} cx={labelAt.x} cy={labelAt.y} r={8} />
      <text className={styles.badgeText} x={labelAt.x} y={labelAt.y + 4} textAnchor="middle">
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
  children,
}: {
  isCodeName?: boolean;
  x: number;
  y: number;
  width: number;
  kind: string;
  name: string;
  note: string;
  noteTone?: 'accent' | 'wait';
  isFocused: boolean;
  tone?: 'external';
  children?: ReactNode;
}): ReactNode {
  return (
    <g className={clsx(styles.tile, isFocused && styles.tileFocused, tone === 'external' && styles.tileExternal)}>
      <rect x={x} y={y} width={width} height={76} rx={12} />
      <text className={styles.kind} x={x + 12} y={y + 22}>
        {kind}
      </text>
      <text className={tone === 'external' || !isCodeName ? styles.title : styles.name} x={x + 12} y={y + 44}>
        {name}
      </text>
      <text className={clsx(styles.note, noteTone === 'accent' && styles.noteAccent, noteTone === 'wait' && styles.noteWait)} x={x + 12} y={y + 64}>
        {note}
      </text>
      {children}
    </g>
  );
}

/**
 * One RPC call over time: the Client calls, the RPC writes an Attribute and publishes to a Channel,
 * the caller gets the reply, and a Step that waits on the Channel runs and calls the provider.
 */
export default function RpcCallDiagram({markdownDescription}: {markdownDescription: string}): ReactNode {
  const {i18n} = useDocusaurusContext();
  const copy = i18n.currentLocale === 'zh-Hans' ? ZH : EN;
  const isReduced = usePrefersReducedMotion();
  const [stage, ref] = useLoopingStage(isReduced);
  const hasMessage = stage >= 3 && stage < 5;
  return (
    <ConceptDiagramFrame label={markdownDescription}>
      <div ref={ref} className={styles.layout}>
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
            note={stage >= 4 ? copy.clientReplied : stage >= 1 ? copy.clientWaiting : ''}
            noteTone={stage >= 4 ? 'accent' : 'wait'}
            isFocused={stage === 1 || stage === 4}
          />
          <Tile
            x={184}
            y={60}
            width={140}
            kind="RPC"
            name="approveOrder"
            note={stage >= 4 ? copy.rpcDone : stage >= 1 ? copy.rpcRunning : ''}
            noteTone="accent"
            isFocused={stage >= 1 && stage <= 3}
          />
          <Tile
            x={392}
            y={60}
            width={140}
            kind="Attribute"
            name="status"
            note={stage >= 2 ? '= approved' : '= pending'}
            noteTone={stage >= 2 ? 'accent' : undefined}
            isFocused={stage === 2}
          />
          <Tile
            x={184}
            y={196}
            width={140}
            kind="Channel"
            name="approvals"
            note={hasMessage ? copy.channelMessage : copy.channelEmpty}
            noteTone={hasMessage ? 'accent' : undefined}
            isFocused={stage === 3}>
            <rect className={clsx(styles.message, hasMessage && styles.messageShown)} x={298} y={212} width={16} height={12} rx={3} />
          </Tile>
          <Tile
            x={392}
            y={196}
            width={140}
            kind="Step"
            name="FulfillOrder"
            note={stage >= 5 ? copy.stepRunning : copy.stepWaiting}
            noteTone={stage >= 5 ? 'accent' : 'wait'}
            isFocused={stage === 5}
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
          <CallArrow number={4} stage={stage} from={{x: 184, y: 116}} to={{x: 132, y: 116}} label={copy.arrows[3]} labelAt={{x: 144, y: 132}} />
          <CallArrow number={5} stage={stage} from={{x: 324, y: 234}} to={{x: 392, y: 234}} label={copy.arrows[4]} labelAt={{x: 336, y: 220}} />
          <CallArrow
            number={6}
            stage={stage}
            from={{x: 532, y: 234}}
            to={{x: 584, y: 234}}
            label={copy.arrows[5]}
            labelAt={{x: 542, y: 220}}
            isExternal
          />
        </svg>
        <ol className={styles.stages}>
          {copy.stages.map((text, index) => {
            const number = index + 1;
            return (
              <li key={number} className={arrowState(number, stage)}>
                <span className={styles.stageNumber}>{number}</span>
                <span>{text}</span>
              </li>
            );
          })}
        </ol>
      </div>
    </ConceptDiagramFrame>
  );
}
