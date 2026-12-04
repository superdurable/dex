// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Super Durable Source License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Super-Durable-1.0

import React, {type ReactNode} from 'react';
import clsx from 'clsx';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import {Footprints, KeyRound, Monitor, Waves, WifiOff} from 'lucide-react';

import {Arrow, Chip, Code, Detail, Eyebrow, IconBadge, Tile, TileTitle} from '../conceptDiagram/ConceptDiagram';
import AnimatedConceptFigure from './AnimatedConceptFigure';
import {useStagePlayer} from './useStagePlayer';
import styles from './StreamFeedDiagram.module.css';

const STAGE_DURATIONS_MS = [1700, 1700, 1700, 1700, 1700, 1700, 1700];
// Shown when motion is reduced: trimming, the kept token, and the resumed read are all visible.
const STILL_STAGE = 4;
const MESSAGE_VALUES = ['25%', '50%', '75%', '100%'];
const EXAMPLE_RESUME_TOKENS = ['8f3a…', 'c21e…', '4b7d…', 'e905…'];
/** Trimming removes 25%, 50%, and 75%, so the resumed reader misses 75%. */
const TRIMMED_MESSAGE_COUNT = 3;

type MessageState = 'absent' | 'stored' | 'trimmed';

type Copy = {
  stages: string[];
  stepRunning: string;
  stepDone: string;
  writeValue: string;
  complete: string;
  noWait: string;
  resultSaved: string;
  stream: string;
  inMemory: string;
  trimmed: string;
  restarted: string;
  reader: string;
  reading: string;
  waiting: string;
  offline: string;
  fromResult: string;
  rebuild: string;
  write: string;
  read: string;
};

const EN: Copy = {
  stages: [
    'Step writes 25%. Reader reads it.',
    'Step writes 50%. Reader keeps the token.',
    'Reader disconnects. Step keeps writing.',
    'Stream full: Dex trims the oldest messages.',
    'Reader resumes at 100% and misses 75%.',
    'Step completes the Flow. Dex saves the result.',
    'Server restarts: messages lost, saved result kept.',
  ],
  stepRunning: 'Execute',
  stepDone: 'Completed',
  writeValue: 'Write',
  complete: 'Complete the Step',
  noWait: 'does not wait for readers',
  resultSaved: 'result saved',
  stream: 'Retained messages',
  inMemory: 'in server memory',
  trimmed: 'oldest trimmed',
  restarted: 'empty after restart',
  reader: 'UI',
  reading: 'Read the Stream',
  waiting: 'waits for the next',
  offline: 'Offline',
  fromResult: 'Flow result',
  rebuild: 'rebuilds from the result',
  write: 'write',
  read: 'read',
};

const ZH: Copy = {
  stages: [
    'Step 写入 25%，Reader 读到。',
    'Step 写入 50%，Reader 留下 token。',
    'Reader 断开，Step 继续写。',
    'Stream 满了，Dex 删除最旧的几条消息。',
    'Reader 从 100% 接着读，错过了 75%。',
    'Step 完成 Flow，Dex 保存结果。',
    'server 重启：消息丢失，已保存的结果仍在。',
  ],
  stepRunning: 'Execute',
  stepDone: '已完成',
  writeValue: '写入',
  complete: '完成 Step',
  noWait: '不等读取方',
  resultSaved: '结果已保存',
  stream: '保留的消息',
  inMemory: '在 server 内存中',
  trimmed: '最旧的被删除',
  restarted: '重启后为空',
  reader: 'UI',
  reading: '读取 Stream',
  waiting: '等待下一条',
  offline: '离线',
  fromResult: 'Flow 结果',
  rebuild: '从结果重建',
  write: '写入',
  read: '读取',
};

const slotStateClass: Record<MessageState, string> = {
  absent: styles.slotAbsent,
  stored: styles.slotStored,
  trimmed: styles.slotTrimmed,
};

function messageStates(stage: number): MessageState[] {
  if (stage === 6) return ['absent', 'absent', 'absent', 'absent'];
  return MESSAGE_VALUES.map((_, index) => {
    if (index < TRIMMED_MESSAGE_COUNT && stage >= 3) return 'trimmed';
    return index <= stage ? 'stored' : 'absent';
  });
}

/** The index of the last message the reader has read, or -1. */
function lastRead(stage: number): number {
  if (stage <= 1) return stage;
  if (stage <= 3) return 1;
  return 3;
}

function StepTile({stage, copy}: {stage: number; copy: Copy}): ReactNode {
  const isDone = stage >= 5;
  const action = isDone ? copy.complete : `${copy.writeValue} ${MESSAGE_VALUES[Math.min(stage, 3)]}`;
  const detail = isDone ? copy.resultSaved : stage === 2 || stage === 3 ? copy.noWait : ' ';
  return (
    <Tile className={styles.tile}>
      <span className={styles.tileHead}>
        <IconBadge icon={Footprints} isSmall />
        <Eyebrow name="RenderPreview">Step</Eyebrow>
      </span>
      <TileTitle>{isDone ? copy.stepDone : copy.stepRunning}</TileTitle>
      <span className={styles.chipSlot}>
        <Chip>{action}</Chip>
      </span>
      <Detail>{detail}</Detail>
    </Tile>
  );
}

function StreamTile({stage, copy}: {stage: number; copy: Copy}): ReactNode {
  const states = messageStates(stage);
  const detail = stage === 6 ? copy.restarted : stage >= 3 ? copy.trimmed : copy.inMemory;
  return (
    <Tile tone="accent" className={styles.tile}>
      <span className={styles.tileHead}>
        <IconBadge icon={Waves} tone="accent" isSmall />
        <Eyebrow name="Progress">Stream</Eyebrow>
      </span>
      <TileTitle>{copy.stream}</TileTitle>
      <span className={styles.slots}>
        {MESSAGE_VALUES.map((value, index) => (
          <span
            // A new key per state restarts the entry animation when a message arrives or leaves.
            key={`${index}-${states[index]}`}
            className={clsx(styles.slot, slotStateClass[states[index]])}>
            {states[index] === 'absent' ? ' ' : value}
          </span>
        ))}
      </span>
      <Detail>{detail}</Detail>
    </Tile>
  );
}

function ReaderTile({stage, copy}: {stage: number; copy: Copy}): ReactNode {
  const isOffline = stage === 2 || stage === 3;
  const isRebuilt = stage === 6;
  const readIndex = lastRead(stage);
  const progressPercent = isRebuilt ? 100 : ((readIndex + 1) / MESSAGE_VALUES.length) * 100;
  const title = isOffline ? copy.offline : isRebuilt ? copy.fromResult : copy.reading;
  const detail = isRebuilt ? copy.rebuild : stage === 5 ? copy.waiting : ' ';
  return (
    <Tile className={clsx(styles.tile, isOffline && styles.dimmed)}>
      <span className={styles.tileHead}>
        <IconBadge icon={isOffline ? WifiOff : Monitor} isSmall />
        <Eyebrow name={copy.reader}>Client</Eyebrow>
      </span>
      <TileTitle>{title}</TileTitle>
      <span className={styles.progress} aria-hidden="true">
        <span className={styles.progressFill} style={{width: `${progressPercent}%`}} />
      </span>
      {/* A restart empties the Stream; the rebuilt view reads the Flow result and holds no token. */}
      {isRebuilt ? null : <Code icon={KeyRound}>{`token ${EXAMPLE_RESUME_TOKENS[readIndex]}`}</Code>}
      <Detail>{detail}</Detail>
    </Tile>
  );
}

function Link({label, isActive, isFlowing, isBroken}: {label: string; isActive: boolean; isFlowing: boolean; isBroken?: boolean}): ReactNode {
  const tone = isActive ? 'accent' : 'neutral';
  return (
    <div className={clsx(styles.link, isBroken && styles.broken)}>
      <Arrow direction="right" tone={tone} isFlowing={isFlowing} label={label} className={styles.linkWide} />
      <Arrow direction="down" tone={tone} isFlowing={isFlowing} label={label} className={styles.linkNarrow} />
    </div>
  );
}

/**
 * A Step writes progress to a Stream while it runs, and a reader follows it with a resume token.
 * It loops through seven stages while visible; reduced motion shows one complete still with every stage listed.
 */
export default function StreamFeedDiagram({markdownDescription}: {markdownDescription: string}): ReactNode {
  const {i18n} = useDocusaurusContext();
  const copy = i18n.currentLocale === 'zh-Hans' ? ZH : EN;
  const player = useStagePlayer({stageDurationsMs: STAGE_DURATIONS_MS, stillStage: STILL_STAGE});
  const stage = player.isStill ? STILL_STAGE : player.stage;
  const isWriting = player.isStill || stage <= 3;
  const isReading = player.isStill || stage <= 1 || stage === 4;
  const isOffline = stage === 2 || stage === 3;

  return (
    <AnimatedConceptFigure label={markdownDescription} player={player} stages={copy.stages}>
      <div className={styles.scene}>
        <StepTile stage={stage} copy={copy} />
        <Link label={copy.write} isActive={isWriting} isFlowing={!player.isStill && isWriting} />
        <StreamTile stage={stage} copy={copy} />
        <Link label={copy.read} isActive={isReading} isFlowing={!player.isStill && isReading} isBroken={isOffline} />
        <ReaderTile stage={stage} copy={copy} />
      </div>
    </AnimatedConceptFigure>
  );
}
