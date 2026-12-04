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
import {AppWindow, Laptop, Workflow} from 'lucide-react';

import {
  Arrow,
  Chip,
  ConceptDiagramFrame,
  Eyebrow,
  IconBadge,
  Tile,
  TileTitle,
} from '../conceptDiagram/ConceptDiagram';
import styles from './FlowModelDiagram.module.css';

const copy = {
  en: {
    app: 'YOUR APPLICATION',
    flow: 'ONE FLOW · ONE FLOW ID',
    start: 'StartFlow / RPC',
    read: 'GetAttributes / wait',
    stream: 'Stream (live)',
    message: 'Channel message',
    stages: [
      'The Client starts the Flow.',
      'A Step runs.',
      'Two Steps run in parallel.',
      'A Step waits for a Channel message or a Timer.',
      'It writes an Attribute. The Client reads it.',
      'A Stream update reaches the Client.',
    ],
  },
  'zh-Hans': {
    app: '你的应用',
    flow: '一个 Flow · 一个 Flow ID',
    start: 'StartFlow / RPC',
    read: 'GetAttributes / 等待',
    stream: 'Stream（实时）',
    message: 'Channel 消息',
    stages: [
      'Client 启动 Flow。',
      '一个 Step 运行。',
      '两个 Step 并行运行。',
      '一个 Step 等待 Channel 消息或 Timer。',
      '它写入 Attribute，Client 读取它。',
      'Stream 更新到达 Client。',
    ],
  },
};

const STAGE_COUNT = 6;
const STAGE_MS = 1500;
/** Stage indexes, in the order the model runs. */
const Stage = {start: 0, step: 1, parallel: 2, wait: 3, attribute: 4, stream: 5} as const;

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

/**
 * The stage being played, or null for the complete static picture.
 * It plays only while the figure is on screen and motion is allowed.
 */
function usePlayingStage(isReduced: boolean): [number | null, React.RefObject<HTMLDivElement>] {
  const ref = useRef<HTMLDivElement>(null);
  const [stage, setStage] = useState<number | null>(null);
  const [isVisible, setIsVisible] = useState(false);
  useEffect(() => {
    if (isReduced || typeof IntersectionObserver === 'undefined' || !ref.current) return undefined;
    const observer = new IntersectionObserver((entries) => {
      setIsVisible(entries.some((entry) => entry.isIntersecting));
    }, {threshold: 0.3});
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [isReduced]);
  useEffect(() => {
    if (isReduced) {
      setStage(null);
      return undefined;
    }
    if (!isVisible) return undefined;
    setStage((current) => current ?? Stage.start);
    const timer = window.setInterval(() => {
      setStage((current) => ((current ?? -1) + 1) % STAGE_COUNT);
    }, STAGE_MS);
    return () => window.clearInterval(timer);
  }, [isReduced, isVisible]);
  return [stage, ref];
}

function StageNumber({stage}: {stage: number}): ReactNode {
  return <span className={styles.number}>{stage + 1}</span>;
}

/**
 * Shows a Client driving one Flow over time: it starts the Flow, Steps run in order and in parallel,
 * a Step waits, then writes an Attribute the Client reads, and a Stream update reaches the Client.
 * With reduced motion, or before it scrolls into view, every stage shows at once.
 */
export default function FlowModelDiagram({markdownDescription}: {markdownDescription: string}): ReactNode {
  const {i18n} = useDocusaurusContext();
  const text = i18n.currentLocale === 'zh-Hans' ? copy['zh-Hans'] : copy.en;
  const isReduced = usePrefersReducedMotion();
  const [stage, ref] = usePlayingStage(isReduced);
  const isStatic = stage === null;
  /** A part is lit while its stage plays, and always in the static picture. */
  const isLit = (...stages: number[]): boolean => stage === null || stages.includes(stage);
  /** A part has played once its stage has passed in the current loop. */
  const hasPlayed = (partStage: number): boolean => stage === null || stage >= partStage;
  const isWaiting = isLit(Stage.wait);
  const arrow = (stages: number[]) => ({
    tone: isLit(...stages) ? ('accent' as const) : ('neutral' as const),
    isFlowing: !isStatic && isLit(...stages),
  });
  const part = (stages: number[]) => clsx(styles.part, !isLit(...stages) && styles.dim);
  return (
    <ConceptDiagramFrame label={markdownDescription}>
      <div ref={ref}>
        <div className={styles.layout}>
          <div className={styles.app}>
            <Eyebrow icon={AppWindow}>{text.app}</Eyebrow>
            <Tile className={styles.client}>
              <span className={styles.heading}>
                <IconBadge icon={Laptop} isSmall />
                <TileTitle>Client</TileTitle>
              </span>
            </Tile>
          </div>
          <div className={styles.calls}>
            <Arrow direction="right" {...arrow([Stage.start])} className={clsx(styles.wide, part([Stage.start]))}
              label={<><StageNumber stage={Stage.start} />{text.start}</>} />
            <Arrow direction="left" {...arrow([Stage.attribute])} className={clsx(styles.wide, part([Stage.attribute]))}
              label={<><StageNumber stage={Stage.attribute} />{text.read}</>} />
            <Arrow direction="left" {...arrow([Stage.stream])} className={clsx(styles.wide, part([Stage.stream]))}
              label={<><StageNumber stage={Stage.stream} />{text.stream}</>} />
            <Arrow direction="down" {...arrow([Stage.start])} className={clsx(styles.narrow, part([Stage.start]))}
              label={<><StageNumber stage={Stage.start} />{text.start}</>} />
            <Arrow direction="up" {...arrow([Stage.attribute, Stage.stream])}
              className={clsx(styles.narrow, part([Stage.attribute, Stage.stream]))}
              label={<><StageNumber stage={Stage.attribute} />{text.read} · <StageNumber stage={Stage.stream} />{text.stream}</>} />
          </div>
          <Tile tone="accent" className={styles.flow}>
            <Eyebrow icon={Workflow}>{text.flow}</Eyebrow>
            <div className={styles.steps}>
              <span className={part([Stage.step])}>
                <Chip tone="accent" isSolid={isLit(Stage.step)}><StageNumber stage={Stage.step} />Step</Chip>
              </span>
              <span className={clsx(styles.next, !hasPlayed(Stage.parallel) && styles.dim)} aria-hidden="true">→</span>
              <span className={styles.parallel}>
                <span className={part([Stage.parallel])}>
                  <Chip tone="accent" isSolid={isLit(Stage.parallel)}><StageNumber stage={Stage.parallel} />Step</Chip>
                </span>
                <span className={part([Stage.parallel, Stage.wait, Stage.attribute])}>
                  <Chip tone={isWaiting && !isStatic ? 'wait' : 'accent'} isSolid={isLit(Stage.parallel, Stage.wait, Stage.attribute)}>
                    <StageNumber stage={Stage.parallel} />Step
                  </Chip>
                </span>
              </span>
            </div>
            <div className={styles.row}>
              <span className={part([Stage.wait])}>
                <Chip tone={isWaiting ? 'wait' : 'neutral'}><StageNumber stage={Stage.wait} />{text.message}</Chip>
              </span>
              <span className={part([Stage.wait])}>
                <Chip tone={isWaiting ? 'wait' : 'neutral'}><StageNumber stage={Stage.wait} />Timer</Chip>
              </span>
            </div>
            <div className={styles.row}>
              <span className={part([Stage.attribute])}>
                <Chip tone={isLit(Stage.attribute) ? 'accent' : 'neutral'}><StageNumber stage={Stage.attribute} />Attribute</Chip>
              </span>
              <span className={part([Stage.stream])}>
                <Chip tone={isLit(Stage.stream) ? 'accent' : 'neutral'}><StageNumber stage={Stage.stream} />Stream</Chip>
              </span>
            </div>
          </Tile>
        </div>
        <ol className={styles.stages}>
          {text.stages.map((label, index) => (
            <li key={label} className={clsx(styles.stage, stage === index && styles.stageActive)}>
              <StageNumber stage={index} />
              {label}
            </li>
          ))}
        </ol>
      </div>
    </ConceptDiagramFrame>
  );
}
