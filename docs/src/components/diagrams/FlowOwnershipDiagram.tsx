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
import {AppWindow, Flag, GitBranch, Laptop, Plug, Workflow} from 'lucide-react';

import {
  Arrow,
  Chip,
  ConceptDiagramFrame,
  Detail,
  Eyebrow,
  IconBadge,
  Tile,
  TileTitle,
} from '../conceptDiagram/ConceptDiagram';
import styles from './FlowOwnershipDiagram.module.css';

const STAGE_MS = 1100;

type Part =
  | 'client'
  | 'start'
  | 'rpc'
  | 'read'
  | 'stream'
  | 'flowHead'
  | 'stepStart'
  | 'stepA'
  | 'stepB'
  | 'stepConnector'
  | 'result'
  | 'attributes'
  | 'channels'
  | 'streams'
  | 'timers'
  | 'rpcs'
  | 'starts'
  | 'subflow'
  | 'calls'
  | 'provider';

/** Each stage lights the parts that act in it; every part stays visible in every stage. */
const stages: Part[][] = [
  ['client', 'start', 'flowHead'],
  ['stepStart'],
  ['stepA', 'stepB', 'stepConnector'],
  ['stepA', 'attributes'],
  ['stepB', 'channels', 'timers'],
  ['client', 'rpc', 'rpcs', 'channels'],
  ['stepB', 'starts', 'subflow'],
  ['stepConnector', 'calls', 'provider'],
  ['client', 'read', 'stream', 'attributes', 'streams'],
  ['result', 'flowHead'],
];

const copy = {
  en: {
    app: 'YOUR APPLICATION',
    flow: 'ONE FLOW · FLOW ID order-42',
    started: 'STARTED BY THE FLOW',
    outside: 'OUTSIDE',
    start: 'Start · Flow ID',
    rpc: 'RPC',
    read: 'Read Attributes',
    stream: 'Follow Stream',
    starts: 'starts',
    calls: 'calls',
    child: 'Child Flow',
    provider: 'Provider',
    providerDetail: 'Email, payment, …',
    connectorStep: 'Connector Step',
    result: 'Result',
    rpcs: 'RPC handlers',
    stages: [
      'A Client starts the Flow by its Flow ID.',
      'The start Step runs.',
      'Steps run in sequence and in parallel.',
      'A Step writes an Attribute.',
      'A Step waits on a Channel message or a Timer.',
      'An RPC calls in and publishes a message.',
      'A Step starts a SubFlow as a child.',
      'A Connector Step calls a provider.',
      'The Client reads Attributes and follows a Stream.',
      'The Flow closes with its result.',
    ],
  },
  'zh-Hans': {
    app: '你的应用',
    flow: '一个 Flow · Flow ID order-42',
    started: '由 Flow 启动',
    outside: '外部',
    start: '启动 · Flow ID',
    rpc: 'RPC',
    read: '读取 Attribute',
    stream: '跟随 Stream',
    starts: '启动',
    calls: '调用',
    child: '子 Flow',
    provider: '外部服务',
    providerDetail: '邮件、支付……',
    connectorStep: 'Connector Step',
    result: '结果',
    rpcs: 'RPC handler',
    stages: [
      'Client 按 Flow ID 启动 Flow。',
      'start Step 运行。',
      'Step 依次运行，也并行运行。',
      '一个 Step 写入 Attribute。',
      '一个 Step 等待 Channel 消息或 Timer。',
      'RPC 从外部调用进来，发布一条消息。',
      '一个 Step 启动子 Flow：SubFlow。',
      'Connector Step 调用外部服务。',
      'Client 读取 Attribute，跟随 Stream。',
      'Flow 带着结果关闭。',
    ],
  },
};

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

/** Index of the current stage. It advances only while the diagram is on screen and motion is allowed. */
function useLoopingStage(stageCount: number, isReduced: boolean): [number, React.RefObject<HTMLDivElement>] {
  const ref = useRef<HTMLDivElement>(null);
  const [stage, setStage] = useState(0);
  const [isVisible, setIsVisible] = useState(false);
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined' || !ref.current) {
      setIsVisible(true);
      return undefined;
    }
    const observer = new IntersectionObserver((entries) => {
      setIsVisible(entries.some((entry) => entry.isIntersecting));
    }, {threshold: 0.2});
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (isReduced || !isVisible) return undefined;
    const timer = window.setInterval(() => setStage((current) => (current + 1) % stageCount), STAGE_MS);
    return () => window.clearInterval(timer);
  }, [isReduced, isVisible, stageCount]);
  return [stage, ref];
}

/**
 * Shows what one Flow owns and what reaches it from outside, then plays one run of it:
 * a Client starts it, Steps run and wait, an RPC calls in, a SubFlow starts, and the Flow closes.
 * With reduced motion, every part stays highlighted and the stage list is shown instead.
 */
export default function FlowOwnershipDiagram({markdownDescription}: {markdownDescription: string}): ReactNode {
  const {i18n} = useDocusaurusContext();
  const text = i18n.currentLocale === 'zh-Hans' ? copy['zh-Hans'] : copy.en;
  const isReduced = usePrefersReducedMotion();
  const [stage, ref] = useLoopingStage(stages.length, isReduced);
  const active = new Set<Part>(isReduced ? stages.flat() : stages[stage]);
  const mark = (part: Part): string => clsx(styles.mark, active.has(part) && styles.on);
  const arrow = (part: Part, direction: 'left' | 'right' | 'down', label: string): ReactNode => (
    <div className={mark(part)}>
      <Arrow direction={direction} tone={active.has(part) ? 'accent' : 'neutral'} isFlowing={active.has(part)} label={label} />
    </div>
  );

  return (
    <ConceptDiagramFrame label={markdownDescription}>
      <div ref={ref} className={styles.layout}>
        <div className={styles.side}>
          <Eyebrow icon={AppWindow}>{text.app}</Eyebrow>
          <div className={mark('client')}>
            <Tile>
              <span className={styles.heading}>
                <IconBadge icon={Laptop} isSmall />
                <TileTitle>Client</TileTitle>
              </span>
            </Tile>
          </div>
        </div>

        <div className={styles.calls}>
          {arrow('start', 'right', text.start)}
          {arrow('rpc', 'right', text.rpc)}
          {arrow('read', 'left', text.read)}
          {arrow('stream', 'left', text.stream)}
        </div>

        <Tile tone="accent" className={styles.flow}>
          <span className={mark('flowHead')}>
            <Eyebrow icon={Workflow}>{text.flow}</Eyebrow>
          </span>
          <div className={styles.graph}>
            <span className={mark('stepStart')}><Chip tone="accent" isSolid>Step</Chip></span>
            <span className={styles.next} aria-hidden="true">→</span>
            <span className={styles.branches}>
              <span className={mark('stepA')}><Chip tone="accent" isSolid>Step</Chip></span>
              <span className={mark('stepB')}><Chip tone="accent" isSolid>Step</Chip></span>
              <span className={mark('stepConnector')}><Chip tone="external" icon={Plug}>{text.connectorStep}</Chip></span>
            </span>
            <span className={styles.next} aria-hidden="true">→</span>
            <span className={mark('result')}><Chip tone="accent" icon={Flag}>{text.result}</Chip></span>
          </div>
          <div className={styles.owned}>
            <span className={mark('attributes')}><Chip>Attributes</Chip></span>
            <span className={mark('channels')}><Chip>Channels</Chip></span>
            <span className={mark('streams')}><Chip>Streams</Chip></span>
            <span className={mark('timers')}><Chip tone="wait">Timers</Chip></span>
            <span className={mark('rpcs')}><Chip>{text.rpcs}</Chip></span>
          </div>
        </Tile>

        <div className={styles.below}>
          <div className={styles.outItem}>
            {arrow('starts', 'down', text.starts)}
            <div className={styles.side}>
              <Eyebrow icon={GitBranch}>{text.started}</Eyebrow>
              <div className={mark('subflow')}>
                <Tile>
                  <TileTitle>SubFlow</TileTitle>
                  <Detail>{text.child}</Detail>
                </Tile>
              </div>
            </div>
          </div>
          <div className={styles.outItem}>
            {arrow('calls', 'down', text.calls)}
            <div className={styles.side}>
              <Eyebrow icon={Plug}>{text.outside}</Eyebrow>
              <div className={mark('provider')}>
                <Tile tone="external">
                  <TileTitle tone="external">{text.provider}</TileTitle>
                  <Detail>{text.providerDetail}</Detail>
                </Tile>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className={styles.caption} aria-hidden="true">
        <span className={styles.dots}>
          {stages.map((_, index) => (
            <span key={index} className={clsx(styles.dot, index <= stage && styles.dotDone)} />
          ))}
        </span>
        <span className={styles.captionText}>
          {stage + 1}/{stages.length} · {text.stages[stage]}
        </span>
      </div>
      <ol className={styles.stageList} aria-hidden="true">
        {text.stages.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ol>
    </ConceptDiagramFrame>
  );
}
