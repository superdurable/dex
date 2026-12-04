// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Super Durable Source License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Super-Durable-1.0

import React, {type ReactNode, useEffect, useRef, useState} from 'react';
import clsx from 'clsx';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import {Footprints, KeyRound, Monitor, Pause, Play, Waves, WifiOff} from 'lucide-react';

import {Arrow, Code, Detail, Eyebrow, IconBadge, Tile, TileTitle} from '../conceptDiagram/ConceptDiagram';
import conceptStyles from '../conceptDiagram/ConceptDiagram.module.css';
import styles from './StreamFeedDiagram.module.css';

const STAGE_MS = 1700;
const STAGE_COUNT = 7;
// Shown when motion is reduced: trimming, the kept token, and the resumed read are all visible.
const STATIC_STAGE = 4;
const MESSAGE_VALUES = ['25%', '50%', '75%', '100%'];

type MessageState = 'absent' | 'stored' | 'trimmed';

type Copy = {
  stages: string[];
  stepRunning: string;
  stepDone: string;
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
  pause: string;
  play: string;
  stagesLabel: string;
};

const EN: Copy = {
  stages: [
    'Step writes 25%. Reader reads it.',
    'Step writes 50%. Reader keeps the token.',
    'Reader disconnects. Step keeps writing.',
    'Stream full: oldest message trimmed.',
    'Reader resumes from its token.',
    'Step completes. Its result is saved.',
    'Server restarts: messages lost, result kept.',
  ],
  stepRunning: 'Execute',
  stepDone: 'Completed',
  noWait: 'does not wait for readers',
  resultSaved: 'result saved',
  stream: 'Retained messages',
  inMemory: 'in server memory',
  trimmed: 'oldest trimmed',
  restarted: 'empty after restart',
  reader: 'UI',
  reading: 'ReadStream',
  waiting: 'waits for the next',
  offline: 'Offline',
  fromResult: 'Flow result',
  rebuild: 'rebuilds from the result',
  write: 'write',
  read: 'read',
  pause: 'Pause',
  play: 'Play',
  stagesLabel: 'Stages of the Stream diagram',
};

const ZH: Copy = {
  stages: [
    'Step 写入 25%，Reader 读到。',
    'Step 写入 50%，Reader 留下 token。',
    'Reader 断开，Step 继续写。',
    'Stream 满了，删除最旧的消息。',
    'Reader 用 token 接着读。',
    'Step 完成，结果已保存。',
    'server 重启：消息丢失，结果仍在。',
  ],
  stepRunning: 'Execute',
  stepDone: '已完成',
  noWait: '不等读取方',
  resultSaved: '结果已保存',
  stream: '保留的消息',
  inMemory: '在 server 内存中',
  trimmed: '最旧的被删除',
  restarted: '重启后为空',
  reader: 'UI',
  reading: 'ReadStream',
  waiting: '等待下一条',
  offline: '离线',
  fromResult: 'Flow 结果',
  rebuild: '从结果重建',
  write: '写入',
  read: '读取',
  pause: '暂停',
  play: '播放',
  stagesLabel: 'Stream 图示的各个阶段',
};

function messageStates(stage: number): MessageState[] {
  if (stage === 6) return ['absent', 'absent', 'absent', 'absent'];
  return MESSAGE_VALUES.map((_, index) => {
    if (index === 0 && stage >= 3) return 'trimmed';
    return index <= stage ? 'stored' : 'absent';
  });
}

/** The index of the last message the reader has read, or -1. */
function lastRead(stage: number): number {
  if (stage <= 1) return stage;
  if (stage <= 3) return 1;
  return 3;
}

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

function useIsVisible(ref: React.RefObject<HTMLElement>): boolean {
  const [isVisible, setIsVisible] = useState(true);
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined' || !ref.current) return undefined;
    const observer = new IntersectionObserver((entries) => {
      setIsVisible(entries.some((entry) => entry.isIntersecting));
    });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [ref]);
  return isVisible;
}

function StepTile({stage, copy}: {stage: number; copy: Copy}): ReactNode {
  const isDone = stage >= 5;
  const write = isDone ? 'GracefulComplete' : `write("${MESSAGE_VALUES[Math.min(stage, 3)]}")`;
  const detail = isDone ? copy.resultSaved : stage === 2 || stage === 3 ? copy.noWait : ' ';
  return (
    <Tile className={styles.tile}>
      <span className={styles.tileHead}>
        <IconBadge icon={Footprints} tone={isDone ? 'neutral' : 'accent'} isSolid={!isDone} isSmall />
        <Eyebrow name="RenderPreview">STEP</Eyebrow>
      </span>
      <TileTitle tone={isDone ? 'neutral' : 'accent'}>{isDone ? copy.stepDone : copy.stepRunning}</TileTitle>
      <Code tone={isDone ? 'neutral' : 'accent'}>{write}</Code>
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
        <Eyebrow name="Progress">STREAM</Eyebrow>
      </span>
      <TileTitle>{copy.stream}</TileTitle>
      <span className={styles.slots}>
        {MESSAGE_VALUES.map((value, index) => (
          <span
            // A new key per state restarts the entry animation when a message arrives or leaves.
            key={`${index}-${states[index]}`}
            className={clsx(styles.slot, styles[`slot_${states[index]}`])}>
            {states[index] === 'absent' ? ' ' : value}
          </span>
        ))}
      </span>
      <Detail>
        <span className={clsx(stage >= 3 && stage < 6 && styles.warn)}>{detail}</span>
      </Detail>
    </Tile>
  );
}

function ReaderTile({stage, copy}: {stage: number; copy: Copy}): ReactNode {
  const isOffline = stage === 2 || stage === 3;
  const isRebuilt = stage === 6;
  const readIndex = lastRead(stage);
  const progress = isRebuilt ? 100 : ((readIndex + 1) / MESSAGE_VALUES.length) * 100;
  const title = isOffline ? copy.offline : isRebuilt ? copy.fromResult : copy.reading;
  const detail = isRebuilt ? copy.rebuild : stage === 5 ? copy.waiting : ' ';
  return (
    <Tile className={clsx(styles.tile, isOffline && styles.dimmed)}>
      <span className={styles.tileHead}>
        <IconBadge icon={isOffline ? WifiOff : Monitor} isSmall />
        <Eyebrow name={copy.reader}>CLIENT</Eyebrow>
      </span>
      <TileTitle>{title}</TileTitle>
      <span className={styles.progress} aria-hidden="true">
        <span className={styles.progressFill} style={{width: `${progress}%`}} />
      </span>
      <Code icon={KeyRound}>{`token → ${MESSAGE_VALUES[readIndex]}`}</Code>
      <Detail>{detail}</Detail>
    </Tile>
  );
}

function Link({label, isActive, isBroken}: {label: string; isActive: boolean; isBroken?: boolean}): ReactNode {
  return (
    <div className={clsx(styles.link, isBroken && styles.broken)}>
      <Arrow direction="right" tone={isActive ? 'accent' : 'neutral'} isFlowing={isActive} label={label} className={styles.linkWide} />
      <Arrow direction="down" tone={isActive ? 'accent' : 'neutral'} isFlowing={isActive} label={label} className={styles.linkNarrow} />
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
  const ref = useRef<HTMLDivElement>(null);
  const isReduced = usePrefersReducedMotion();
  const isVisible = useIsVisible(ref);
  const [isPaused, setIsPaused] = useState(false);
  const [hasStarted, setHasStarted] = useState(false);
  const [stage, setStage] = useState(STATIC_STAGE);

  useEffect(() => {
    if (isReduced) {
      setStage(STATIC_STAGE);
      return;
    }
    if (!hasStarted) {
      setHasStarted(true);
      setStage(0);
    }
  }, [isReduced, hasStarted]);

  const isPlaying = hasStarted && !isReduced && !isPaused && isVisible;
  useEffect(() => {
    if (!isPlaying) return undefined;
    const timer = window.setInterval(() => setStage((current) => (current + 1) % STAGE_COUNT), STAGE_MS);
    return () => window.clearInterval(timer);
  }, [isPlaying]);

  const writing = stage <= 3;
  const reading = stage <= 1 || stage === 4;
  const isOffline = stage === 2 || stage === 3;
  const showsActive = !isReduced || isPaused;

  return (
    <div className="exec-diagram" ref={ref}>
      <div className={conceptStyles.root}>
        <div className={styles.scene} role="img" aria-label={markdownDescription}>
          <StepTile stage={stage} copy={copy} />
          <Link label={copy.write} isActive={writing} />
          <StreamTile stage={stage} copy={copy} />
          <Link label={copy.read} isActive={reading} isBroken={isOffline} />
          <ReaderTile stage={stage} copy={copy} />
        </div>
        <div className={styles.footer}>
          <ol className={styles.stages} aria-label={copy.stagesLabel}>
            {copy.stages.map((text, index) => (
              <li key={text}>
                <button
                  type="button"
                  className={clsx(styles.stage, showsActive && index === stage && styles.stageActive)}
                  aria-current={showsActive && index === stage ? 'step' : undefined}
                  onClick={() => {
                    setIsPaused(true);
                    setStage(index);
                  }}>
                  <span className={styles.stageNumber}>{index + 1}</span>
                  <span>{text}</span>
                </button>
              </li>
            ))}
          </ol>
          {isReduced ? null : (
            <button type="button" className={styles.toggle} onClick={() => setIsPaused((paused) => !paused)}>
              {isPaused ? <Play size={14} aria-hidden="true" /> : <Pause size={14} aria-hidden="true" />}
              {isPaused ? copy.play : copy.pause}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
