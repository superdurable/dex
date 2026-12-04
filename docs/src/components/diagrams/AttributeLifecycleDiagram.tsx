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
import {AppWindow, Database, Laptop, Workflow} from 'lucide-react';

import {Chip, Detail, Eyebrow, IconBadge, TileTitle} from '../conceptDiagram/ConceptDiagram';
import AnimatedConceptFigure from './AnimatedConceptFigure';
import {useStagePlayer} from './useStagePlayer';
import styles from './AttributeLifecycleDiagram.module.css';

const STAGE_DURATIONS_MS = [2500, 2500, 2500, 2500];
const FINAL_STAGE = STAGE_DURATIONS_MS.length - 1;

const copy = {
  en: {
    flow: 'ONE FLOW RUN',
    attribute: 'ATTRIBUTE',
    app: 'YOUR APPLICATION',
    step: 'Step',
    nextStep: 'Next Step',
    sets: 'Sets status to paid',
    reads: 'Reads status',
    running: 'running',
    succeeded: 'succeeded',
    notStarted: 'not started',
    readsPaid: 'reads paid',
    notSaved: 'not saved yet',
    saved: 'saved',
    read: 'Read Attributes',
    wait: 'Wait for a match',
    search: 'Search by indexed status',
    waiting: 'waiting',
    returned: 'returns paid',
    noRuns: 'no match yet',
    found: 'finds this Flow',
    stages: [
      'A Step sets status to paid.',
      'The Step succeeds. Dex saves the write.',
      'The Client and the next Step each read paid. Neither waits for the other.',
      'Once the index catches up, a search by status finds the Flow.',
    ],
  },
  'zh-Hans': {
    flow: '一个 Flow run',
    attribute: 'Attribute',
    app: '你的应用',
    step: 'Step',
    nextStep: '下一个 Step',
    sets: '把 status 设为 paid',
    reads: '读取 status',
    running: '运行中',
    succeeded: '已成功',
    notStarted: '未开始',
    readsPaid: '读到 paid',
    notSaved: '尚未保存',
    saved: '已保存',
    read: '读取 Attribute',
    wait: '等待匹配',
    search: '按已索引的 status 搜索',
    waiting: '等待中',
    returned: '返回 paid',
    noRuns: '还没有匹配',
    found: '找到这个 Flow',
    stages: [
      'Step 把 status 设为 paid。',
      'Step 成功，Dex 保存这次写入。',
      'Client 和下一个 Step 各自读到 paid，互不等待。',
      'index 跟上之后，按 status 搜索能找到这个 Flow。',
    ],
  },
};

/**
 * One Flow run's status Attribute over time: a Step writes it, Dex saves it when the Step succeeds,
 * then the Client and the next Step read it independently, and search finds the Flow once indexed.
 */
export default function AttributeLifecycleDiagram({markdownDescription}: {markdownDescription: string}): ReactNode {
  const {i18n} = useDocusaurusContext();
  const text = i18n.currentLocale === 'zh-Hans' ? copy['zh-Hans'] : copy.en;
  const player = useStagePlayer({stageDurationsMs: STAGE_DURATIONS_MS, stillStage: FINAL_STAGE});
  const stage = player.isStill ? FINAL_STAGE : player.stage;
  const isSaved = stage >= 1;
  const isRead = stage >= 2;
  const isNextStep = stage >= 2;
  const isFound = stage >= 3;
  const isActive = (...activeStages: number[]): boolean => !player.isStill && activeStages.includes(stage);

  return (
    <AnimatedConceptFigure label={markdownDescription} player={player} stages={text.stages}>
      <div className={styles.layout}>
        <div className={clsx(styles.band, styles.flow)}>
          <Eyebrow icon={Workflow}>{text.flow}</Eyebrow>
          <div className={styles.flowRow}>
            <div className={clsx(styles.card, isActive(0, 1) && styles.active)}>
              <TileTitle>{text.step}</TileTitle>
              <Detail>{text.sets}</Detail>
              <span className={styles.slot}>
                <Chip tone={isSaved ? 'accent' : 'neutral'} isSolid={isSaved}>
                  {isSaved ? text.succeeded : text.running}
                </Chip>
              </span>
            </div>
            <span className={clsx(styles.next, isSaved && styles.nextActive)}>→</span>
            <div className={clsx(styles.card, isActive(0, 1) && styles.active)}>
              <Eyebrow icon={Database} name="status">{text.attribute}</Eyebrow>
              <span className={clsx(styles.value, isSaved && styles.valueSaved)}>{isSaved ? 'paid' : 'new'}</span>
              <span className={styles.slot}>
                {isSaved ? <Chip tone="accent" isSolid>{text.saved}</Chip> : <Chip>paid · {text.notSaved}</Chip>}
              </span>
            </div>
            <span className={clsx(styles.next, isNextStep && styles.nextActive)}>→</span>
            <div className={clsx(styles.card, isActive(2) && styles.active)}>
              <TileTitle>{text.nextStep}</TileTitle>
              <Detail>{text.reads}</Detail>
              <span className={styles.slot}>
                {isNextStep ? <Chip tone="accent">{text.readsPaid}</Chip> : <Chip>{text.notStarted}</Chip>}
              </span>
            </div>
          </div>
        </div>

        <span className={clsx(styles.up, isRead && styles.upActive)}>↑</span>

        <div className={clsx(styles.band, styles.app)}>
          <span className={styles.client}>
            <Eyebrow icon={AppWindow}>{text.app}</Eyebrow>
            <IconBadge icon={Laptop} isSmall />
            <TileTitle>Client</TileTitle>
          </span>
          <div className={styles.calls}>
            <div className={clsx(styles.call, isActive(2) && styles.active)}>
              <b className={styles.callName}>{text.read}</b>
              <Chip tone={isRead ? 'accent' : 'neutral'}>{isRead ? 'paid' : 'new'}</Chip>
            </div>
            <div className={clsx(styles.call, isActive(2) && styles.active)}>
              <b className={styles.callName}>{text.wait}</b>
              <Chip tone={isRead ? 'accent' : 'wait'}>{isRead ? text.returned : text.waiting}</Chip>
            </div>
            <div className={clsx(styles.call, isActive(3) && styles.active)}>
              <b className={styles.callName}>{text.search}</b>
              <Chip tone={isFound ? 'accent' : 'neutral'}>{isFound ? text.found : text.noRuns}</Chip>
            </div>
          </div>
        </div>
      </div>
    </AnimatedConceptFigure>
  );
}
