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
import type {LucideIcon} from 'lucide-react';
import {
  ArrowRight,
  Ban,
  CircleCheck,
  Cpu,
  Hourglass,
  Landmark,
  MessagesSquare,
  Play,
  Save,
  Workflow,
  Zap,
} from 'lucide-react';

import {Arrow, DiagramIcon} from '../conceptDiagram/ConceptDiagram';
import AnimatedConceptFigure from './AnimatedConceptFigure';
import {useStagePlayer} from './useStagePlayer';
import styles from './StepLifecycleDiagram.module.css';

type Lane = 'dex' | 'worker' | 'service';
type CellTone = 'accent' | 'neutral' | 'external' | 'stop';
type Cell = {icon: LucideIcon; title: string; detail?: ReactNode; tone: CellTone};
/** One moment of the Step's life. The arrow joins two neighboring lanes. */
type Moment = {
  cells: Partial<Record<Lane, Cell>>;
  arrow?: {from: Lane; to: Lane; label: string};
};
type Copy = {
  lanes: Record<Lane, string>;
  moments: Moment[];
  stages: string[];
};

/** One duration per moment; moments with a call or a save hold a little longer. */
const STAGE_DURATIONS_MS = [1600, 1400, 1600, 1400, 1700, 1700, 1400];
const laneOrder: Lane[] = ['dex', 'worker', 'service'];
const laneIcons: Record<Lane, LucideIcon> = {dex: Workflow, worker: Cpu, service: Landmark};
/** The key breaks after its slash, never inside a word. */
const idempotencyKey = <>order-1042/<wbr />Charge-2</>;

function buildCopy(text: {
  lanes: Record<Lane, string>;
  waitSaved: string;
  waitDetail: string;
  ready: string;
  readyDetail: string;
  attempt: (n: number) => string;
  charged: string;
  keyLabel: string;
  stops: string;
  resultUnsaved: string;
  dropped: string;
  sameKey: string;
  returns: string;
  movesToShip: string;
  saves: string;
  savesDetail: string;
  next: string;
  nextDetail: string;
  call: string;
  decision: string;
  stages: string[];
}): Copy {
  return {
    lanes: text.lanes,
    stages: text.stages,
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
          service: {icon: Landmark, title: text.charged, detail: <>{text.keyLabel} {idempotencyKey}</>, tone: 'external'},
        },
        arrow: {from: 'worker', to: 'service', label: text.call},
      },
      {
        cells: {worker: {icon: Zap, title: text.stops, detail: text.resultUnsaved, tone: 'stop'}},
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
          worker: {icon: CircleCheck, title: text.returns, detail: text.movesToShip, tone: 'neutral'},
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
  charged: 'Charged',
  keyLabel: 'key',
  stops: 'Worker stops',
  resultUnsaved: 'before the result is saved',
  dropped: 'Repeat dropped',
  sameKey: 'same key',
  returns: 'Execute returns',
  movesToShip: 'moves to Ship',
  saves: 'Result + move saved',
  savesDetail: 'SYNC, the default',
  next: 'Ship starts',
  nextDetail: 'only after the save',
  call: 'charge',
  decision: 'decision',
  stages: [
    'WaitFor returns a Wait. Dex saves it.',
    'A message arrives. The Wait is ready.',
    'Execute attempt 1 charges with a key.',
    'The Worker stops before Dex saves the Execute result.',
    'The retry policy starts attempt 2. The service sees the same key and skips the charge.',
    'Execute moves to Ship. Dex saves the result and the move.',
    'Ship starts only after the save.',
  ],
});

const ZH = buildCopy({
  lanes: {dex: 'Dex', worker: 'Worker · 你的 Step', service: '支付服务'},
  waitSaved: 'Wait 已保存',
  waitDetail: 'Channel、Timer 等',
  ready: '消息到达',
  readyDetail: '就绪，运行 Execute',
  attempt: (n) => `Charge-2 · 第 ${n} 次`,
  charged: '已扣款',
  keyLabel: 'key',
  stops: 'Worker 停止',
  resultUnsaved: '结果尚未保存',
  dropped: '丢弃重复请求',
  sameKey: '同一个 key',
  returns: 'Execute 返回',
  movesToShip: '转到 Ship',
  saves: '保存结果和移动',
  savesDetail: 'SYNC，默认',
  next: 'Ship 开始',
  nextDetail: '保存之后才开始',
  call: '扣款',
  decision: '决定',
  stages: [
    'WaitFor 返回 Wait，Dex 保存它。',
    '消息到达，Wait 就绪。',
    'Execute 第 1 次尝试带 key 扣款。',
    'Dex 保存 Execute 结果之前，Worker 停止。',
    'retry policy 启动第 2 次尝试，支付服务认出同一个 key，不再扣款。',
    'Execute 转到 Ship，Dex 保存结果和移动。',
    '保存之后，Ship 才开始。',
  ],
});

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

function Gutter({moment, left, isActive, isMoving}: {moment: Moment; left: Lane; isActive: boolean; isMoving: boolean}): ReactNode {
  const {arrow} = moment;
  const right = laneOrder[laneOrder.indexOf(left) + 1];
  if (!arrow || !([arrow.from, arrow.to].includes(left) && [arrow.from, arrow.to].includes(right))) {
    return <span />;
  }
  return (
    <span className={styles.gutter}>
      <Arrow
        direction={arrow.to === right ? 'right' : 'left'}
        tone={isActive && arrow.to === 'dex' ? 'accent' : 'neutral'}
        isFlowing={isActive && isMoving}
        label={arrow.label}
      />
    </span>
  );
}

/**
 * The life of one Step drawn as a sequence over three lanes: it waits, runs, is cut off once,
 * runs again with the same idempotency key, and Dex saves the result before the next Step starts.
 * Each moment lights up in turn; with reduced motion, or before it scrolls into view, every moment shows at once.
 */
export default function StepLifecycleDiagram({markdownDescription}: {markdownDescription: string}): ReactNode {
  const {i18n} = useDocusaurusContext();
  const copy = i18n.currentLocale === 'zh-Hans' ? ZH : EN;
  const player = useStagePlayer({stageDurationsMs: STAGE_DURATIONS_MS, stillStage: copy.moments.length - 1});
  const active = player.isStill ? null : player.stage;
  return (
    <AnimatedConceptFigure label={markdownDescription} player={player} stages={copy.stages}>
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
          const isUpcoming = active !== null && momentIndex > active;
          return (
            <div key={momentIndex} className={clsx(styles.row, styles.moment, isUpcoming && styles.upcoming)}>
              {laneOrder.map((lane, laneIndex) => (
                <React.Fragment key={lane}>
                  <LaneCell cell={moment.cells[lane]} isActive={isActive} />
                  {laneIndex < laneOrder.length - 1 ? (
                    <Gutter moment={moment} left={lane} isActive={isActive} isMoving={!player.isPaused} />
                  ) : null}
                </React.Fragment>
              ))}
            </div>
          );
        })}
      </div>
    </AnimatedConceptFigure>
  );
}
