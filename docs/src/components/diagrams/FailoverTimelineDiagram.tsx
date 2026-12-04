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
import type {LucideIcon} from 'lucide-react';
import {
  ArrowRight,
  Ban,
  CircleCheck,
  CircleX,
  Cpu,
  Landmark,
  Pause,
  Play,
  Save,
  Workflow,
  Zap,
} from 'lucide-react';

import {ConceptDiagramFrame, DiagramIcon} from '../conceptDiagram/ConceptDiagram';
import styles from './FailoverTimelineDiagram.module.css';

type Lane = 'dex' | 'workerA' | 'workerB' | 'service';
type CellTone = 'accent' | 'neutral' | 'external' | 'crash';
type Cell = {icon: LucideIcon; title: string; detail?: string; tone: CellTone};
/** One moment of the failover. The arrow may cross lanes that have no cell in this moment. */
type Moment = {
  cells: Partial<Record<Lane, Cell>>;
  arrow?: {from: Lane; to: Lane; label: string};
};
type Copy = {
  lanes: Record<Lane, string>;
  moments: Moment[];
  pause: string;
  play: string;
};

const STEP_MS = 1300;
const HOLD_STEPS = 2;
const laneOrder: Lane[] = ['dex', 'workerA', 'workerB', 'service'];
const laneIcons: Record<Lane, LucideIcon> = {dex: Workflow, workerA: Cpu, workerB: Cpu, service: Landmark};
const IDEMPOTENCY_KEY = 'key charge-order-1042';

function buildCopy(text: {
  lanes: Record<Lane, string>;
  returns: string;
  reserveSaved: string;
  savedOnce: string;
  attempt: (n: number) => string;
  charged: string;
  stops: string;
  nothingSaved: string;
  attemptFails: string;
  failDetail: string;
  sameSnapshot: string;
  dropped: string;
  sameKey: string;
  resultSaved: string;
  withMove: string;
  next: string;
  notAgain: string;
  call: string;
  result: string;
  pause: string;
  play: string;
}): Copy {
  return {
    lanes: text.lanes,
    pause: text.pause,
    play: text.play,
    moments: [
      {
        cells: {
          workerA: {icon: CircleCheck, title: text.returns, detail: 'Reserve', tone: 'neutral'},
          dex: {icon: Save, title: text.reserveSaved, detail: text.savedOnce, tone: 'accent'},
        },
        arrow: {from: 'workerA', to: 'dex', label: text.result},
      },
      {
        cells: {
          workerA: {icon: Play, title: 'Charge', detail: text.attempt(1), tone: 'neutral'},
          service: {icon: Landmark, title: text.charged, detail: IDEMPOTENCY_KEY, tone: 'external'},
        },
        arrow: {from: 'workerA', to: 'service', label: text.call},
      },
      {
        cells: {workerA: {icon: Zap, title: text.stops, detail: text.nothingSaved, tone: 'crash'}},
      },
      {
        cells: {dex: {icon: CircleX, title: text.attemptFails, detail: text.failDetail, tone: 'accent'}},
      },
      {
        cells: {
          workerB: {icon: Play, title: 'Charge', detail: `${text.attempt(2)} · ${text.sameSnapshot}`, tone: 'neutral'},
          service: {icon: Ban, title: text.dropped, detail: text.sameKey, tone: 'external'},
        },
        arrow: {from: 'workerB', to: 'service', label: text.call},
      },
      {
        cells: {
          workerB: {icon: CircleCheck, title: text.returns, detail: 'GoTo(Ship)', tone: 'neutral'},
          dex: {icon: Save, title: text.resultSaved, detail: text.withMove, tone: 'accent'},
        },
        arrow: {from: 'workerB', to: 'dex', label: text.result},
      },
      {
        cells: {dex: {icon: ArrowRight, title: text.next, detail: text.notAgain, tone: 'accent'}},
      },
    ],
  };
}

const EN = buildCopy({
  lanes: {dex: 'Dex', workerA: 'Worker A', workerB: 'Worker B', service: 'Payment service'},
  returns: 'Execute returns',
  reserveSaved: 'Reserve saved',
  savedOnce: 'result + move to Charge',
  attempt: (n) => `attempt ${n}`,
  charged: 'Charge applied',
  stops: 'Worker A stops',
  nothingSaved: 'Dex saves nothing for attempt 1',
  attemptFails: 'Attempt 1 fails',
  failDetail: 'connection lost or heartbeat timeout · retry',
  sameSnapshot: 'same snapshot',
  dropped: 'Repeat dropped',
  sameKey: 'same key',
  resultSaved: 'Charge saved',
  withMove: 'result + move to Ship',
  next: 'Ship starts',
  notAgain: 'Reserve does not run again',
  call: 'charge',
  result: 'result',
  pause: 'Pause',
  play: 'Play',
});

const ZH = buildCopy({
  lanes: {dex: 'Dex', workerA: 'Worker A', workerB: 'Worker B', service: '支付服务'},
  returns: 'Execute 返回',
  reserveSaved: 'Reserve 已保存',
  savedOnce: '结果 + 移到 Charge',
  attempt: (n) => `第 ${n} 次尝试`,
  charged: '已扣款',
  stops: 'Worker A 停止',
  nothingSaved: 'Dex 没有保存第 1 次尝试的任何内容',
  attemptFails: '第 1 次尝试失败',
  failDetail: '连接断开或 heartbeat 超时 · 重试',
  sameSnapshot: '同一个快照',
  dropped: '丢弃重复请求',
  sameKey: '同一个 key',
  resultSaved: 'Charge 已保存',
  withMove: '结果 + 移到 Ship',
  next: 'Ship 开始',
  notAgain: 'Reserve 不会再运行',
  call: '扣款',
  result: '结果',
  pause: '暂停',
  play: '播放',
});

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
 * Index of the active moment, or the moment count when the whole picture shows.
 * It advances only while the figure is on screen, playing, and motion is allowed.
 */
function useActiveMoment(total: number, isRunning: boolean): [number, React.RefObject<HTMLElement>] {
  const ref = useRef<HTMLElement>(null);
  const [active, setActive] = useState(total);
  const [isVisible, setIsVisible] = useState(false);
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined' || !ref.current) return undefined;
    const observer = new IntersectionObserver((entries) => {
      setIsVisible(entries.some((entry) => entry.isIntersecting));
    }, {threshold: 0.3});
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!isRunning) {
      setActive(total);
      return undefined;
    }
    if (!isVisible) return undefined;
    const timer = window.setInterval(() => {
      setActive((index) => (index >= total + HOLD_STEPS - 1 ? 0 : index + 1));
    }, STEP_MS);
    return () => window.clearInterval(timer);
  }, [isRunning, isVisible, total]);
  return [Math.min(active, total), ref];
}

/** The lane indexes an arrow covers, lowest first, and whether it points right. */
function arrowSpan(moment: Moment): {low: number; high: number; from: number; to: number} | undefined {
  if (!moment.arrow) return undefined;
  const from = laneOrder.indexOf(moment.arrow.from);
  const to = laneOrder.indexOf(moment.arrow.to);
  return {low: Math.min(from, to), high: Math.max(from, to), from, to};
}

function ArrowSegment({
  pointsRight,
  label,
  hasHead,
  isActive,
}: {
  pointsRight: boolean;
  label?: string;
  hasHead: boolean;
  isActive: boolean;
}): ReactNode {
  return (
    <span
      className={clsx(
        styles.arrow,
        pointsRight ? styles.arrowRight : styles.arrowLeft,
        hasHead && styles.arrowHead,
        isActive && styles.arrowActive,
      )}>
      <span className={styles.arrowLabel}>{label ?? ' '}</span>
      <span className={styles.arrowLine} />
    </span>
  );
}

function LaneCell({
  moment,
  laneIndex,
  isActive,
  isLaneStopped,
}: {
  moment: Moment;
  laneIndex: number;
  isActive: boolean;
  isLaneStopped: boolean;
}): ReactNode {
  const cell = moment.cells[laneOrder[laneIndex]];
  if (!cell) {
    const span = arrowSpan(moment);
    if (span && laneIndex > span.low && laneIndex < span.high) {
      return <ArrowSegment pointsRight={span.to > span.from} hasHead={false} isActive={isActive} />;
    }
    return <span className={clsx(styles.lifeline, isLaneStopped && styles.lifelineStopped)} aria-hidden="true" />;
  }
  return (
    <span className={clsx(styles.cell, styles[`tone_${cell.tone}`], isActive && styles.cellActive)}>
      <span className={styles.cellIcon}>
        <DiagramIcon icon={cell.icon} size={13} />
      </span>
      <span className={styles.cellText}>
        <b className={styles.cellTitle}>{cell.title}</b>
        {cell.detail ? <span className={styles.cellDetail}>{cell.detail}</span> : null}
      </span>
    </span>
  );
}

/** The gap between lane leftIndex and the next lane: an arrow segment, or empty. */
function Gutter({moment, leftIndex, isActive}: {moment: Moment; leftIndex: number; isActive: boolean}): ReactNode {
  const span = arrowSpan(moment);
  if (!span || leftIndex < span.low || leftIndex + 1 > span.high) return <span />;
  const pointsRight = span.to > span.from;
  const hasHead = pointsRight ? leftIndex + 1 === span.to : leftIndex === span.to;
  const hasLabel = pointsRight ? leftIndex === span.from : leftIndex + 1 === span.from;
  return (
    <ArrowSegment
      pointsRight={pointsRight}
      label={hasLabel ? moment.arrow?.label : undefined}
      hasHead={hasHead}
      isActive={isActive}
    />
  );
}

/**
 * A failover drawn as a sequence over four lanes: Worker A finishes one Step, starts the next, and stops.
 * Dex fails that attempt, Worker B runs it again with the same idempotency key, and Dex saves the result.
 * Each moment lights up in turn; with reduced motion, or when paused, every moment shows at once.
 */
export default function FailoverTimelineDiagram({markdownDescription}: {markdownDescription: string}): ReactNode {
  const {i18n} = useDocusaurusContext();
  const copy = i18n.currentLocale === 'zh-Hans' ? ZH : EN;
  const isReduced = usePrefersReducedMotion();
  const [isPlaying, setIsPlaying] = useState(true);
  const [isMounted, setIsMounted] = useState(false);
  useEffect(() => setIsMounted(true), []);
  const isRunning = isMounted && isPlaying && !isReduced;
  const [active, ref] = useActiveMoment(copy.moments.length, isRunning);
  // A lane whose process stops shows a dashed lifeline after that moment.
  const stopIndexByLane = Object.fromEntries(
    laneOrder.map((lane) => {
      const stopIndex = copy.moments.findIndex((moment) => moment.cells[lane]?.tone === 'crash');
      return [lane, stopIndex < 0 ? Infinity : stopIndex];
    }),
  ) as Record<Lane, number>;
  return (
    <figure ref={ref} className={styles.figure}>
      <ConceptDiagramFrame label={markdownDescription}>
        <div className={styles.sequence}>
          <div className={styles.row}>
            {laneOrder.map((lane, index) => (
              <React.Fragment key={lane}>
                <span className={clsx(styles.laneHead, styles[`lane_${lane}`])}>
                  <DiagramIcon icon={laneIcons[lane]} size={13} />
                  {copy.lanes[lane]}
                </span>
                {index < laneOrder.length - 1 ? <span /> : null}
              </React.Fragment>
            ))}
          </div>
          {copy.moments.map((moment, momentIndex) => {
            const isActive = momentIndex === active;
            const state = momentIndex < active ? styles.past : isActive ? styles.current : styles.upcoming;
            return (
              <div key={momentIndex} className={clsx(styles.row, styles.moment, state)}>
                {laneOrder.map((lane, laneIndex) => (
                  <React.Fragment key={lane}>
                    <LaneCell
                      moment={moment}
                      laneIndex={laneIndex}
                      isActive={isActive}
                      isLaneStopped={momentIndex > stopIndexByLane[lane]}
                    />
                    {laneIndex < laneOrder.length - 1 ? (
                      <Gutter moment={moment} leftIndex={laneIndex} isActive={isActive} />
                    ) : null}
                  </React.Fragment>
                ))}
              </div>
            );
          })}
        </div>
      </ConceptDiagramFrame>
      <div className={styles.controls}>
        {isMounted && !isReduced ? (
          <button
            type="button"
            className={styles.control}
            aria-pressed={!isPlaying}
            onClick={() => setIsPlaying((playing) => !playing)}>
            <DiagramIcon icon={isPlaying ? Pause : Play} size={13} />
            {isPlaying ? copy.pause : copy.play}
          </button>
        ) : null}
      </div>
    </figure>
  );
}
