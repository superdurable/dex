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
import {Footprints, Mail, MessagesSquare, Plug, Workflow} from 'lucide-react';

import {Arrow, Code, DiagramIcon, Eyebrow, IconBadge, Tile, TileTitle} from '../conceptDiagram/ConceptDiagram';
import AnimatedConceptFigure from './AnimatedConceptFigure';
import {useStagePlayer} from './useStagePlayer';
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
  waitCondition: string;
  status: string[];
  stages: string[];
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
  waitCondition: 'WorkItems: one message',
  status: ['not waiting', 'not waiting', 'not waiting', 'wait returned', 'took m1', 'took m2'],
  stages: [
    'The Channel is empty.',
    'An RPC publishes m1.',
    'A Step publishes m2. No Step waits, so both stay.',
    'WorkStep returns a wait for one message.',
    'The wait is satisfied: Dex consumes m1 for Execute.',
    'The next WorkStep execution waits and consumes m2.',
  ],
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
  waitCondition: 'WorkItems：一条消息',
  status: ['未等待', '未等待', '未等待', '已返回 wait', '取走 m1', '取走 m2'],
  stages: [
    'Channel 为空。',
    'RPC 发布 m1。',
    'Step 发布 m2。没有 Step 在等待，两条都留下。',
    'WorkStep 返回一个等待一条消息的 wait。',
    'wait 满足：Dex 消费 m1，交给 Execute。',
    'WorkStep 的下一次 execution 等待并消费 m2。',
  ],
};

const STAGE_DURATIONS_MS = [1600, 1600, 1600, 1600, 1600, 1600];
/** The stage drawn without motion: m1 consumed into Execute, m2 still queued. */
const STILL_STAGE = 4;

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

const messagePlaceClass: Record<MessagePlace, string> = {
  unpublished: styles.messageUnpublished,
  queued: styles.messageQueued,
  consumed: styles.messageConsumed,
};

function QueuedMessage({name, state}: {name: string; state: MessageState}): ReactNode {
  return (
    <span
      className={clsx(styles.message, messagePlaceClass[state.place])}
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
  const player = useStagePlayer({stageDurationsMs: STAGE_DURATIONS_MS, stillStage: STILL_STAGE});
  const stage = player.isStill ? STILL_STAGE : player.stage;
  const hasSelectedStage = !player.isStill;
  const result = EXECUTE_RESULT[stage];
  return (
    <AnimatedConceptFigure label={markdownDescription} player={player} stages={copy.stages}>
      <div className={clsx(styles.scope, stage === 0 && styles.resetting)}>
        <span className={styles.scopeLabel}>
          <DiagramIcon icon={Workflow} size={15} />
          {copy.flowRun}
        </span>
        <div className={styles.layout}>
          <div className={styles.publishers}>
            <Tile className={clsx(styles.node, hasSelectedStage && stage === 1 && styles.active)}>
              <span className={styles.nodeHeading}>
                <IconBadge icon={Plug} isSmall />
                <span className={styles.nodeText}>
                  <Eyebrow>RPC</Eyebrow>
                  <TileTitle>AddWorkItem</TileTitle>
                </span>
              </span>
              <span className={styles.note}>{copy.calledByClient}</span>
            </Tile>
            <Tile className={clsx(styles.node, hasSelectedStage && stage === 2 && styles.active)}>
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
                isFlowing={player.isAnimating && stage === publishStage}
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
            isFlowing={player.isAnimating && stage >= 4}
            label={copy.consume}
            className={styles.link}
          />
          <Tile className={clsx(styles.node, hasSelectedStage && stage >= 3 && styles.active)}>
            <span className={styles.nodeHeading}>
              <IconBadge icon={Footprints} isSmall />
              <span className={styles.nodeText}>
                <Eyebrow>STEP</Eyebrow>
                <TileTitle>WorkStep</TileTitle>
              </span>
            </span>
            <span className={styles.method}>
              <span className={styles.methodName}>WaitFor</span>
              <Code tone={stage === 3 ? 'wait' : 'neutral'}>{copy.waitCondition}</Code>
              <span className={clsx(styles.status, stage >= 4 && styles.statusReady)}>{copy.status[stage]}</span>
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
    </AnimatedConceptFigure>
  );
}
