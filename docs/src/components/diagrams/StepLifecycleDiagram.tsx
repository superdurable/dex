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
  Cpu,
  Hourglass,
  Landmark,
  MessagesSquare,
  Pause,
  Play,
  Save,
  Workflow,
  Zap,
} from 'lucide-react';

import {ConceptDiagramFrame, DiagramIcon} from '../conceptDiagram/ConceptDiagram';
import styles from './StepLifecycleDiagram.module.css';

type Lane = 'dex' | 'worker' | 'service';
type CellTone = 'accent' | 'neutral' | 'external' | 'crash';
type Cell = {icon: LucideIcon; title: string; detail?: string; tone: CellTone};
/** One moment of the Step's life. The arrow joins two neighboring lanes. */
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

const STEP_MS = 1400;
const HOLD_STEPS = 2;
const laneOrder: Lane[] = ['dex', 'worker', 'service'];
const laneIcons: Record<Lane, LucideIcon> = {dex: Workflow, worker: Cpu, service: Landmark};

function buildCopy(text: {
  lanes: Record<Lane, string>;
  waitSaved: string;
  waitDetail: string;
  ready: string;
  readyDetail: string;
  attempt: (n: number) => string;
  charged: string;
  keyDetail: string;
  stops: string;
  nothingSaved: string;
  dropped: string;
  sameKey: string;
  returns: string;
  saves: string;
  savesDetail: string;
  next: string;
  nextDetail: string;
  call: string;
  decision: string;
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
          worker: {icon: Hourglass, title: 'WaitFor', detail: 'Charge-2', tone: 'neutral'},
          dex: {icon: Hourglass, title: text.waitSaved, detail: text.waitDetail, tone: 'accent'},
        },
        arrow: {from: 'worker', to: 'dex', label: 'Wait'},
      },
      {
        cells: {dex: {icon: MessagesSquare, title: text.ready, detail: text.readyDetail, tone: 'accent'}},
      },
      {
        cells: {
          worker: {icon: Play, title: 'Execute', detail: text.attempt(1), tone: 'neutral'},
          service: {icon: Landmark, title: text.charged, detail: text.keyDetail, tone: 'external'},
        },
        arrow: {from: 'worker', to: 'service', label: text.call},
      },
      {
        cells: {worker: {icon: Zap, title: text.stops, detail: text.nothingSaved, tone: 'crash'}},
      },
      {
        cells: {
          worker: {icon: Play, title: 'Execute', detail: text.attempt(2), tone: 'neutral'},
          service: {icon: Ban, title: text.dropped, detail: text.sameKey, tone: 'external'},
        },
        arrow: {from: 'worker', to: 'service', label: text.call},
      },
      {
        cells: {
          worker: {icon: CircleCheck, title: text.returns, detail: 'GoTo(Ship)', tone: 'neutral'},
          dex: {icon: Save, title: text.saves, detail: text.savesDetail, tone: 'accent'},
        },
        arrow: {from: 'worker', to: 'dex', label: text.decision},
      },
      {
        cells: {dex: {icon: ArrowRight, title: text.next, detail: text.nextDetail, tone: 'accent'}},
      },
    ],
  };
}

const EN = buildCopy({
  lanes: {dex: 'Dex', worker: 'Worker · your Step', service: 'Payment service'},
  waitSaved: 'Wait saved',
  waitDetail: 'Channel, Timer, or other condition',
  ready: 'Message arrives',
  readyDetail: 'Wait ready · run Execute',
  attempt: (n) => `Charge-2 · attempt ${n}`,
  charged: 'Charge applied',
  keyDetail: 'key order-1042/Charge-2',
  stops: 'Worker stops',
  nothingSaved: 'Dex saves nothing',
  dropped: 'Repeat dropped',
  sameKey: 'same key',
  returns: 'Execute returns',
  saves: 'Result + move saved',
  savesDetail: 'SYNC, the default',
  next: 'Ship starts',
  nextDetail: 'only after the save',
  call: 'charge',
  decision: 'decision',
  pause: 'Pause',
  play: 'Play',
});

const ZH = buildCopy({
  lanes: {dex: 'Dex', worker: 'Worker · 你的 Step', service: '支付服务'},
  waitSaved: 'Wait 已保存',
  waitDetail: 'Channel、Timer 或其他条件',
  ready: '消息到达',
  readyDetail: 'Wait 就绪 · 运行 Execute',
  attempt: (n) => `Charge-2 · 第 ${n} 次尝试`,
  charged: '已扣款',
  keyDetail: 'key order-1042/Charge-2',
  stops: 'Worker 停止',
  nothingSaved: 'Dex 什么也没保存',
  dropped: '丢弃重复请求',
  sameKey: '同一个 key',
  returns: 'Execute 返回',
  saves: '保存结果和移动',
  savesDetail: 'SYNC，默认',
  next: 'Ship 开始',
  nextDetail: '保存之后才开始',
  call: '扣款',
  decision: '决定',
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

function LaneCell({cell, isActive}: {cell?: Cell; isActive: boolean}): ReactNode {
  if (!cell) return <span className={styles.lifeline} aria-hidden="true" />;
  return (
    <span className={clsx(styles.cell, styles[`tone_${cell.tone}`], isActive && styles.cellActive)}>
      <span className={styles.cellIcon}>
        <DiagramIcon icon={cell.icon} size={14} />
      </span>
      <span className={styles.cellText}>
        <b className={styles.cellTitle}>{cell.title}</b>
        {cell.detail ? <span className={styles.cellDetail}>{cell.detail}</span> : null}
      </span>
    </span>
  );
}

function Gutter({moment, left, isActive}: {moment: Moment; left: Lane; isActive: boolean}): ReactNode {
  const {arrow} = moment;
  const right = laneOrder[laneOrder.indexOf(left) + 1];
  if (!arrow || !([arrow.from, arrow.to].includes(left) && [arrow.from, arrow.to].includes(right))) {
    return <span />;
  }
  const pointsRight = arrow.to === right;
  return (
    <span className={clsx(styles.arrow, pointsRight ? styles.arrowRight : styles.arrowLeft, isActive && styles.arrowActive)}>
      <span className={styles.arrowLabel}>{arrow.label}</span>
      <span className={styles.arrowLine} />
    </span>
  );
}

/**
 * The life of one Step drawn as a sequence over three lanes: it waits, runs, is cut off once,
 * runs again with the same idempotency key, and Dex saves the result before the next Step starts.
 * Each moment lights up in turn; with reduced motion, or when paused, every moment shows at once.
 */
export default function StepLifecycleDiagram({markdownDescription}: {markdownDescription: string}): ReactNode {
  const {i18n} = useDocusaurusContext();
  const copy = i18n.currentLocale === 'zh-Hans' ? ZH : EN;
  const isReduced = usePrefersReducedMotion();
  const [isPlaying, setIsPlaying] = useState(true);
  const [isMounted, setIsMounted] = useState(false);
  useEffect(() => setIsMounted(true), []);
  const isRunning = isMounted && isPlaying && !isReduced;
  const [active, ref] = useActiveMoment(copy.moments.length, isRunning);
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
                    <LaneCell cell={moment.cells[lane]} isActive={isActive} />
                    {laneIndex < laneOrder.length - 1 ? <Gutter moment={moment} left={lane} isActive={isActive} /> : null}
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
