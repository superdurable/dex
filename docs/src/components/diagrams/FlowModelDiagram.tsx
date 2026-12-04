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
import {AppWindow, Laptop, Workflow} from 'lucide-react';

import {
  Arrow,
  Chip,
  Eyebrow,
  IconBadge,
  Tile,
  TileTitle,
} from '../conceptDiagram/ConceptDiagram';
import AnimatedConceptFigure from './AnimatedConceptFigure';
import {useStagePlayer} from './useStagePlayer';
import styles from './FlowModelDiagram.module.css';

const copy = {
  en: {
    app: 'YOUR APPLICATION',
    flow: 'ONE FLOW · ONE FLOW ID',
    start: 'Start / call RPC',
    read: 'Read Attributes / wait',
    stream: 'Stream (live)',
    message: 'Channel message',
    stages: [
      'The Client starts the Flow.',
      'A Step runs.',
      'Two Steps run in parallel.',
      'A Step waits for a Channel message or a Timer.',
      'The Step writes an Attribute. The Client reads it.',
      'A Stream update reaches the Client.',
    ],
  },
  'zh-Hans': {
    app: '你的应用',
    flow: '一个 Flow · 一个 Flow ID',
    start: '启动 / 调用 RPC',
    read: '读取 Attribute / 等待',
    stream: 'Stream（实时）',
    message: 'Channel 消息',
    stages: [
      'Client 启动 Flow。',
      '一个 Step 运行。',
      '两个 Step 并行运行。',
      '一个 Step 等待 Channel 消息或 Timer。',
      '这个 Step 写入 Attribute，Client 读取它。',
      'Stream 更新到达 Client。',
    ],
  },
};

const STAGE_DURATIONS_MS = [1500, 1500, 1500, 1500, 1500, 1500];
/** Stage indexes, in the order the model runs. */
const Stage = {start: 0, step: 1, parallel: 2, wait: 3, attribute: 4, stream: 5} as const;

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
  const player = useStagePlayer({stageDurationsMs: STAGE_DURATIONS_MS, stillStage: Stage.stream});
  const isStatic = player.isStill;
  const stage = isStatic ? null : player.stage;
  /** A part is lit while its stage plays, and always in the static picture. */
  const isLit = (...stages: number[]): boolean => stage === null || stages.includes(stage);
  /** A part has played once its stage has passed in the current loop. */
  const hasPlayed = (partStage: number): boolean => stage === null || stage >= partStage;
  const isWaiting = isLit(Stage.wait);
  const arrow = (stages: number[]) => ({
    tone: isLit(...stages) ? ('accent' as const) : ('neutral' as const),
    isFlowing: !isStatic && !player.isPaused && isLit(...stages),
  });
  const part = (stages: number[]) => clsx(styles.part, !isLit(...stages) && styles.dim);
  return (
    <AnimatedConceptFigure label={markdownDescription} player={player} stages={text.stages}>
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
    </AnimatedConceptFigure>
  );
}
