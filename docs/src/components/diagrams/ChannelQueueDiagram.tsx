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
import {Footprints, Mail, MessagesSquare, Pause, Play, Plug, Workflow} from 'lucide-react';

import {
  Arrow,
  Code,
  ConceptDiagramFrame,
  DiagramIcon,
  Eyebrow,
  IconBadge,
  Tile,
  TileTitle,
} from '../conceptDiagram/ConceptDiagram';
import styles from './ChannelQueueDiagram.module.css';

type Copy = {
  flowRun: string;
  calledByClient: string;
  publish: string;
  consume: string;
  newest: string;
  oldest: string;
  facts: string;
  noResult: string;
  status: string[];
  stages: string[];
  pause: string;
  play: string;
};

const EN: Copy = {
  flowRun: 'Flow run',
  calledByClient: 'called by a Client',
  publish: 'publish',
  consume: 'consume',
  newest: 'newest',
  oldest: 'oldest',
  facts: 'durable · FIFO',
  noResult: 'no message yet',
  status: ['not waiting', 'not waiting', 'not waiting', 'ready', 'took m1', 'took m2'],
  stages: [
    'Empty Channel',
    'RPC publishes m1',
    'Step publishes m2 · no waiter, both stay',
    'WorkStep waits · ForOne is ready',
    'Consumes m1, the oldest',
    'Waits again · consumes m2',
  ],
  pause: 'Pause',
  play: 'Play',
};

const ZH: Copy = {
  flowRun: 'Flow run',
  calledByClient: '由 Client 调用',
  publish: '发布',
  consume: '消费',
  newest: '最新',
  oldest: '最早',
  facts: '持久化 · FIFO',
  noResult: '还没有消息',
  status: ['未等待', '未等待', '未等待', '已满足', '取走 m1', '取走 m2'],
  stages: [
    'Channel 为空',
    'RPC 发布 m1',
    'Step 发布 m2 · 无人等待，两条都留下',
    'WorkStep 等待 · ForOne 已满足',
    '消费最早的 m1',
    '再次等待 · 消费 m2',
  ],
  pause: '暂停',
  play: '播放',
};

const STAGE_MS = 1600;
const STAGE_COUNT = 6;
/** The stage drawn without motion: both messages queued and the waiting Step ready. */
const STILL_STAGE = 3;

type MessagePlace = 'unpublished' | 'queued' | 'consumed';
type MessageState = {place: MessagePlace; position: number};

/** Where each message is at each stage; position 0 is the head of the queue. */
const MESSAGE_STATES: Record<'m1' | 'm2', MessageState[]> = {
  m1: [
    {place: 'unpublished', position: 0},
    {place: 'queued', position: 0},
    {place: 'queued', position: 0},
    {place: 'queued', position: 0},
    {place: 'consumed', position: 0},
    {place: 'consumed', position: 0},
  ],
  m2: [
    {place: 'unpublished', position: 1},
    {place: 'unpublished', position: 1},
    {place: 'queued', position: 1},
    {place: 'queued', position: 1},
    {place: 'queued', position: 0},
    {place: 'consumed', position: 0},
  ],
};

const EXECUTE_RESULT: (string | null)[] = [null, null, null, null, 'm1', 'm2'];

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

/** True while the element is on screen, so the loop does not run off-screen. */
function useIsVisible(ref: React.RefObject<HTMLElement>): boolean {
  const [isVisible, setIsVisible] = useState(false);
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined' || !ref.current) {
      setIsVisible(true);
      return undefined;
    }
    const observer = new IntersectionObserver((entries) => {
      setIsVisible(entries.some((entry) => entry.isIntersecting));
    }, {threshold: 0.25});
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [ref]);
  return isVisible;
}

function QueuedMessage({name, state}: {name: string; state: MessageState}): ReactNode {
  return (
    <span
      className={clsx(styles.message, styles[`message_${state.place}`])}
      style={{'--position': state.position} as React.CSSProperties}>
      <DiagramIcon icon={Mail} size={13} />
      {name}
    </span>
  );
}

/**
 * A Channel as a durable queue in one Flow run: an RPC and a Step publish, the messages wait in FIFO
 * order while no Step waits, then a Step whose WaitFor names the Channel consumes them oldest first.
 */
export default function ChannelQueueDiagram({markdownDescription}: {markdownDescription: string}): ReactNode {
  const {i18n} = useDocusaurusContext();
  const copy = i18n.currentLocale === 'zh-Hans' ? ZH : EN;
  const isReduced = usePrefersReducedMotion();
  const rootRef = useRef<HTMLDivElement>(null);
  const isVisible = useIsVisible(rootRef);
  const [isPaused, setIsPaused] = useState(false);
  const [isStarted, setIsStarted] = useState(false);
  const [stage, setStage] = useState(STILL_STAGE);

  useEffect(() => {
    if (isReduced) {
      setStage(STILL_STAGE);
      return;
    }
    if (!isStarted) {
      setIsStarted(true);
      setStage(0);
    }
  }, [isReduced, isStarted]);

  useEffect(() => {
    if (isReduced || !isStarted || !isVisible || isPaused) return undefined;
    const timer = window.setInterval(() => setStage((current) => (current + 1) % STAGE_COUNT), STAGE_MS);
    return () => window.clearInterval(timer);
  }, [isReduced, isStarted, isVisible, isPaused]);

  const isAnimated = isStarted && !isReduced;
  const result = EXECUTE_RESULT[stage];
  return (
    <div ref={rootRef} className={styles.wrapper}>
      <ConceptDiagramFrame label={markdownDescription}>
        <div className={clsx(styles.scope, stage === 0 && styles.resetting)}>
          <span className={styles.scopeLabel}>
            <DiagramIcon icon={Workflow} size={15} />
            {copy.flowRun}
          </span>
          <div className={styles.layout}>
            <div className={styles.publishers}>
              <Tile className={clsx(styles.node, stage === 1 && styles.active)}>
                <span className={styles.nodeHeading}>
                  <IconBadge icon={Plug} isSmall />
                  <span className={styles.nodeText}>
                    <Eyebrow>RPC</Eyebrow>
                    <TileTitle>AddWorkItem</TileTitle>
                  </span>
                </span>
                <span className={styles.note}>{copy.calledByClient}</span>
              </Tile>
              <Tile className={clsx(styles.node, stage === 2 && styles.active)}>
                <span className={styles.nodeHeading}>
                  <IconBadge icon={Footprints} isSmall />
                  <span className={styles.nodeText}>
                    <Eyebrow>STEP</Eyebrow>
                    <TileTitle>PlanStep</TileTitle>
                  </span>
                </span>
              </Tile>
            </div>
            <div className={styles.publishArrows}>
              {[1, 2].map((publishStage) => (
                <Arrow
                  key={publishStage}
                  direction="down"
                  tone={stage === publishStage ? 'accent' : 'neutral'}
                  isFlowing={stage === publishStage}
                  label={copy.publish}
                  className={styles.link}
                />
              ))}
            </div>
            <Tile tone="accent" className={styles.channel}>
              <span className={styles.nodeHeading}>
                <IconBadge icon={MessagesSquare} tone="accent" isSolid isSmall />
                <span className={styles.nodeText}>
                  <Eyebrow>CHANNEL</Eyebrow>
                  <TileTitle tone="accent">WorkItems</TileTitle>
                </span>
              </span>
              <span className={styles.lane} aria-hidden="true">
                <span className={styles.slot} style={{'--position': 1} as React.CSSProperties} />
                <span className={styles.slot} style={{'--position': 0} as React.CSSProperties} />
                <QueuedMessage name="m1" state={MESSAGE_STATES.m1[stage]} />
                <QueuedMessage name="m2" state={MESSAGE_STATES.m2[stage]} />
              </span>
              <span className={styles.laneEnds} aria-hidden="true">
                <span>{copy.newest}</span>
                <span>{copy.oldest}</span>
              </span>
              <span className={styles.facts}>{copy.facts}</span>
            </Tile>
            <Arrow
              direction="down"
              tone={stage >= 4 ? 'accent' : 'neutral'}
              isFlowing={stage >= 4}
              label={copy.consume}
              className={styles.link}
            />
            <Tile className={clsx(styles.node, styles.consumer, stage >= 3 && styles.active)}>
              <span className={styles.nodeHeading}>
                <IconBadge icon={Footprints} isSmall />
                <span className={styles.nodeText}>
                  <Eyebrow>STEP</Eyebrow>
                  <TileTitle>WorkStep</TileTitle>
                </span>
              </span>
              <span className={styles.method}>
                <span className={styles.methodName}>WaitFor</span>
                <Code tone="wait">WorkItems.ForOne()</Code>
                <span className={clsx(styles.status, stage >= 3 && styles.statusReady)}>{copy.status[stage]}</span>
              </span>
              <span className={styles.method}>
                <span className={styles.methodName}>Execute</span>
                {result ? (
                  <span key={result} className={clsx(styles.message, styles.received)}>
                    <DiagramIcon icon={Mail} size={13} />
                    {result}
                  </span>
                ) : (
                  <span className={styles.empty}>{copy.noResult}</span>
                )}
              </span>
            </Tile>
          </div>
        </div>
      </ConceptDiagramFrame>
      <div className={styles.timeline}>
        <ol className={styles.stages}>
          {copy.stages.map((text, index) => (
            <li
              key={text}
              className={clsx(isAnimated && index === stage && styles.current, isAnimated && index < stage && styles.past)}
              aria-current={isAnimated && index === stage ? 'step' : undefined}>
              <span className={styles.stageNumber}>{index + 1}</span>
              {text}
            </li>
          ))}
        </ol>
        {isAnimated ? (
          <button type="button" className={styles.toggle} onClick={() => setIsPaused((paused) => !paused)}>
            <DiagramIcon icon={isPaused ? Play : Pause} size={14} />
            {isPaused ? copy.play : copy.pause}
          </button>
        ) : null}
      </div>
    </div>
  );
}
