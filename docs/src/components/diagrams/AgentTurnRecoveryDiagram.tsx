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
import type {LucideIcon} from 'lucide-react';
import {
  Ban,
  Bot,
  Brain,
  CircleCheck,
  Cpu,
  Landmark,
  MessagesSquare,
  Pause,
  Play,
  Save,
  Workflow,
  Wrench,
  Zap,
} from 'lucide-react';

import {ConceptDiagramFrame, DiagramIcon} from '../conceptDiagram/ConceptDiagram';
import styles from './AgentTurnRecoveryDiagram.module.css';

type Lane = 'dex' | 'worker' | 'service';
type CellTone = 'accent' | 'neutral' | 'external' | 'crash';
type Cell = {icon: LucideIcon; title: string; detail?: string; tone: CellTone};
/** One moment of the turn. The arrow joins two neighboring lanes. */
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

const STEP_MS = 1200;
const HOLD_STEPS = 2;
const TOOL_KEY = 'session-42/turn-3/call-7';
const laneOrder: Lane[] = ['dex', 'worker', 'service'];
const laneIcons: Record<Lane, LucideIcon> = {dex: Workflow, worker: Cpu, service: Landmark};

function buildCopy(text: {
  lanes: Record<Lane, string>;
  messageSaved: string;
  modelCall: string;
  asksForTool: string;
  returns: (step: string) => string;
  resultSaved: (step: string) => string;
  attempt: (n: number) => string;
  refundApplied: string;
  stops: string;
  toolNotSaved: string;
  notRunAgain: string;
  resultKept: string;
  sameKey: string;
  dropped: string;
  byService: string;
  writesReply: string;
  replySaved: string;
  turnEnds: string;
  call: string;
  result: string;
  reply: string;
  pause: string;
  play: string;
}): Copy {
  return {
    lanes: text.lanes,
    pause: text.pause,
    play: text.play,
    moments: [
      {
        cells: {dex: {icon: MessagesSquare, title: text.messageSaved, detail: 'send_user_message', tone: 'accent'}},
      },
      {
        cells: {
          worker: {icon: Brain, title: 'RunModel', detail: text.modelCall, tone: 'neutral'},
          service: {icon: Brain, title: text.asksForTool, detail: 'refund(order-1042)', tone: 'external'},
        },
        arrow: {from: 'worker', to: 'service', label: text.call},
      },
      {
        cells: {
          dex: {icon: Save, title: text.resultSaved('RunModel'), tone: 'accent'},
          worker: {icon: CircleCheck, title: text.returns('RunModel'), tone: 'neutral'},
        },
        arrow: {from: 'worker', to: 'dex', label: text.result},
      },
      {
        cells: {
          worker: {icon: Wrench, title: 'CallTool', detail: text.attempt(1), tone: 'neutral'},
          service: {icon: Landmark, title: text.refundApplied, detail: `key ${TOOL_KEY}`, tone: 'external'},
        },
        arrow: {from: 'worker', to: 'service', label: 'refund'},
      },
      {
        cells: {worker: {icon: Zap, title: text.stops, detail: text.toolNotSaved, tone: 'crash'}},
      },
      {
        cells: {
          dex: {icon: Save, title: text.notRunAgain, detail: text.resultKept, tone: 'accent'},
          worker: {icon: Wrench, title: 'CallTool', detail: `${text.attempt(2)} · ${text.sameKey}`, tone: 'neutral'},
          service: {icon: Ban, title: text.dropped, detail: text.byService, tone: 'external'},
        },
        arrow: {from: 'worker', to: 'service', label: 'refund'},
      },
      {
        cells: {
          dex: {icon: Save, title: text.resultSaved('CallTool'), tone: 'accent'},
          worker: {icon: CircleCheck, title: text.returns('CallTool'), tone: 'neutral'},
        },
        arrow: {from: 'worker', to: 'dex', label: text.result},
      },
      {
        cells: {
          dex: {icon: Bot, title: text.replySaved, detail: text.turnEnds, tone: 'accent'},
          worker: {icon: Brain, title: 'RunModel', detail: text.writesReply, tone: 'neutral'},
        },
        arrow: {from: 'worker', to: 'dex', label: text.reply},
      },
    ],
  };
}

const EN = buildCopy({
  lanes: {dex: 'Dex', worker: 'Worker · your agent', service: 'Model and tools'},
  messageSaved: 'Message saved',
  modelCall: 'model call',
  asksForTool: 'Model asks for a tool',
  returns: (step) => `${step} returns`,
  resultSaved: (step) => `${step} result saved`,
  attempt: (n) => `attempt ${n}`,
  refundApplied: 'Refund applied',
  stops: 'Worker stops',
  toolNotSaved: 'tool result not saved',
  notRunAgain: 'Saved RunModel result reused',
  resultKept: 'its result is saved',
  sameKey: 'same key',
  dropped: 'Repeat dropped',
  byService: 'Payment service deduplicates this key',
  writesReply: 'writes the reply',
  replySaved: 'Reply saved',
  turnEnds: 'turn ends',
  call: 'call',
  result: 'result',
  reply: 'reply',
  pause: 'Pause',
  play: 'Play',
});

const ZH = buildCopy({
  lanes: {dex: 'Dex', worker: 'Worker · 你的 Agent', service: '模型和 tool'},
  messageSaved: '消息已保存',
  modelCall: '模型调用',
  asksForTool: '模型请求一个 tool',
  returns: (step) => `${step} 返回`,
  resultSaved: (step) => `${step} 结果已保存`,
  attempt: (n) => `第 ${n} 次尝试`,
  refundApplied: '已退款',
  stops: 'Worker 停止',
  toolNotSaved: 'tool 结果没有保存',
  notRunAgain: '复用已保存的 RunModel 结果',
  resultKept: '它的结果已保存',
  sameKey: '同一个 key',
  dropped: '重复请求被丢弃',
  byService: '支付服务按同一幂等键去重',
  writesReply: '写出回复',
  replySaved: '回复已保存',
  turnEnds: 'turn 结束',
  call: '调用',
  result: '结果',
  reply: '回复',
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
 * Returns the index of the active moment, or the moment count when the whole picture shows,
 * the ref to attach to the figure, and whether the figure is on screen. The index advances
 * only while the figure is on screen, playing, and motion is allowed.
 */
function useActiveMoment(total: number, isRunning: boolean): [number, React.RefObject<HTMLElement | null>, boolean] {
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
  return [Math.min(active, total), ref, isVisible];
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
 * One agent turn drawn as Steps over three lanes: the message and the model call are saved,
 * a tool call is cut off, runs again with the same idempotency key, and the reply is saved.
 * Each moment lights up in turn; with reduced motion, or when paused, every moment shows at once.
 */
export default function AgentTurnRecoveryDiagram({markdownDescription}: {markdownDescription: string}): ReactNode {
  const {i18n} = useDocusaurusContext();
  const copy = i18n.currentLocale === 'zh-Hans' ? ZH : EN;
  const isReduced = usePrefersReducedMotion();
  const [isPlaying, setIsPlaying] = useState(true);
  const [isMounted, setIsMounted] = useState(false);
  useEffect(() => setIsMounted(true), []);
  // Without IntersectionObserver the diagram never advances, so it stays static with no control.
  const canAnimate = isMounted && !isReduced && typeof IntersectionObserver !== 'undefined';
  const isRunning = canAnimate && isPlaying;
  const [active, ref, isVisible] = useActiveMoment(copy.moments.length, isRunning);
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
            return (
              <div key={momentIndex} className={clsx(styles.row, styles.moment, momentIndex > active && styles.upcoming)}>
                {laneOrder.map((lane, laneIndex) => (
                  <React.Fragment key={lane}>
                    <LaneCell cell={moment.cells[lane]} isActive={isActive} />
                    {laneIndex < laneOrder.length - 1 ? (
                      <Gutter moment={moment} left={lane} isActive={isActive && isVisible} />
                    ) : null}
                  </React.Fragment>
                ))}
              </div>
            );
          })}
        </div>
      </ConceptDiagramFrame>
      <div className={styles.controls}>
        {canAnimate ? (
          <button
            type="button"
            className={styles.control}
            onClick={() => setIsPlaying((playing) => !playing)}>
            <DiagramIcon icon={isPlaying ? Pause : Play} size={13} />
            {isPlaying ? copy.pause : copy.play}
          </button>
        ) : null}
      </div>
    </figure>
  );
}
