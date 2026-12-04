// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Super Durable Source License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Super-Durable-1.0

import React, {type CSSProperties, type ReactNode, useState} from 'react';
import clsx from 'clsx';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import {FastForward, Hourglass, Play, Zap} from 'lucide-react';

import {DiagramIcon} from '../conceptDiagram/ConceptDiagram';
import AnimatedConceptFigure from './AnimatedConceptFigure';
import {useStagePlayer} from './useStagePlayer';
import styles from './TimerWaitDiagram.module.css';

type ScenarioKey = 'fires' | 'skip';

/** Moments on the shared time axis, as fractions of the track width. */
type Scenario = {
  timerStart: number;
  timerEnd: number;
  deadline: number;
  workerStop?: [number, number];
  skipAt?: number;
  executeStart: number;
  executeEnd: number;
  /** Where the time cursor stands during each stage. */
  stageCursors: number[];
  stageDurationsMs: number[];
};

const SCENARIOS: Record<ScenarioKey, Scenario> = {
  fires: {
    timerStart: 0.13,
    timerEnd: 0.56,
    deadline: 0.56,
    workerStop: [0.3, 0.72],
    executeStart: 0.8,
    executeEnd: 0.98,
    stageCursors: [0.06, 0.22, 0.4, 0.6, 0.74, 0.89],
    stageDurationsMs: [1700, 1800, 2000, 1800, 1700, 2000],
  },
  skip: {
    timerStart: 0.13,
    timerEnd: 0.44,
    deadline: 0.78,
    skipAt: 0.44,
    executeStart: 0.47,
    executeEnd: 0.65,
    stageCursors: [0.06, 0.28, 0.44, 0.56],
    stageDurationsMs: [1800, 1900, 2200, 2300],
  },
};

const scenarioOrder: ScenarioKey[] = ['fires', 'skip'];

type Copy = {
  scenarios: Record<ScenarioKey, string>;
  stages: Record<ScenarioKey, string[]>;
  running: string;
  stopped: string;
  restarted: string;
  fired: string;
  ready: string;
  skip: string;
  originalTime: string;
  time: string;
};

const EN: Copy = {
  scenarios: {fires: 'Timer fires', skip: 'Skip the Timer'},
  stages: {
    fires: [
      'WaitFor returns a wait on one Timer.',
      'Dex Server keeps the Timer.',
      'The Worker stops. The Timer keeps waiting.',
      'At or after its deadline, the Timer becomes ready, even with no Worker.',
      'A Worker connects again.',
      'The wait is satisfied, so the Worker runs Execute.',
    ],
    skip: [
      'WaitFor returns a wait on one Timer.',
      'Dex Server keeps the Timer.',
      'A Client skips the Timer. Its condition is ready now.',
      'The wait has only this Timer, so a Worker runs Execute early.',
    ],
  },
  running: 'running',
  stopped: 'stopped',
  restarted: 'connected again',
  fired: 'fires',
  ready: 'ready',
  skip: 'Skip the Timer',
  originalTime: 'original time',
  time: 'time',
};

const ZH: Copy = {
  scenarios: {fires: '到点触发', skip: '跳过 Timer'},
  stages: {
    fires: [
      'WaitFor 返回一个只等一个 Timer 的 wait。',
      'Dex Server 保存这个 Timer。',
      'Worker 停止，Timer 照常等待。',
      '到达截止时间时或之后，Timer 就绪，即使没有 Worker。',
      'Worker 重新连上。',
      'wait 已满足，Worker 运行 Execute。',
    ],
    skip: [
      'WaitFor 返回一个只等一个 Timer 的 wait。',
      'Dex Server 保存这个 Timer。',
      'Client 跳过 Timer，它的 condition 立即就绪。',
      'wait 只有这个 Timer，所以 Worker 提前运行 Execute。',
    ],
  },
  running: '运行中',
  stopped: '已停止',
  restarted: '重新连上',
  fired: '触发',
  ready: '就绪',
  skip: '跳过 Timer',
  originalTime: '原定时间',
  time: '时间',
};

function span(start: number, end: number): CSSProperties {
  return {left: `${start * 100}%`, width: `${(end - start) * 100}%`};
}

function at(position: number): CSSProperties {
  return {left: `${position * 100}%`};
}

function Lane({label, isDex, children}: {label: string; isDex?: boolean; children: ReactNode}): ReactNode {
  return (
    <div className={styles.lane}>
      <span className={clsx(styles.laneLabel, isDex && styles.laneLabelDex)}>{label}</span>
      <div className={styles.track}>{children}</div>
    </div>
  );
}

/**
 * A time axis with four lanes: the Step's code, the Timer that Dex Server keeps, the Worker, and a Client.
 * One scenario lets the Timer fire while the Worker is stopped; the other skips the Timer.
 * The still picture shows the whole timeline of the selected scenario.
 */
export default function TimerWaitDiagram({markdownDescription}: {markdownDescription: string}): ReactNode {
  const {i18n} = useDocusaurusContext();
  const copy = i18n.currentLocale === 'zh-Hans' ? ZH : EN;
  const [scenarioKey, setScenarioKey] = useState<ScenarioKey>('fires');
  const plan = SCENARIOS[scenarioKey];
  const player = useStagePlayer({
    stageDurationsMs: plan.stageDurationsMs,
    stillStage: plan.stageDurationsMs.length - 1,
    restartKey: scenarioKey,
  });
  const stage = Math.min(player.stage, plan.stageCursors.length - 1);
  const cursor = player.isStill ? 1 : plan.stageCursors[stage];
  const reached = (moment: number): boolean => cursor >= moment;
  const timerFillEnd = Math.max(plan.timerStart, Math.min(cursor, plan.timerEnd));
  const isTimerDone = reached(plan.timerEnd);
  const workerStop = plan.workerStop;
  const isSkip = plan.skipAt !== undefined;
  return (
    <AnimatedConceptFigure
      label={markdownDescription}
      player={player}
      stages={copy.stages[scenarioKey]}
      scenarios={scenarioOrder.map((key) => ({key, label: copy.scenarios[key]}))}
      selectedScenario={scenarioKey}
      onSelectScenario={(key) => setScenarioKey(key as ScenarioKey)}>
      <div className={clsx(styles.chart, !player.isStill && stage === 0 && styles.chartRewinding)} aria-hidden="true">
        <Lane label="Step">
          <span className={clsx(styles.block, styles.blockCode, styles.isOn)} style={span(0, plan.timerStart - 0.01)}>
            WaitFor
          </span>
          <span
            className={clsx(styles.block, styles.blockCode, reached(plan.executeStart) && styles.isOn)}
            style={span(plan.executeStart, plan.executeEnd)}>
            <DiagramIcon icon={Play} size={12} />
            Execute
          </span>
        </Lane>
        <Lane label="Dex Server" isDex>
          <span className={styles.timerTrack} style={span(plan.timerStart, plan.deadline)} />
          <span
            className={clsx(styles.timerFill, isTimerDone && styles.timerDone)}
            style={span(plan.timerStart, timerFillEnd)}>
            <DiagramIcon icon={Hourglass} size={12} />
            Timer
          </span>
          <span className={clsx(styles.deadline, isSkip && styles.deadlineSkipped)} style={at(plan.deadline)}>
            {isSkip ? <span className={styles.deadlineLabel}>{copy.originalTime}</span> : null}
          </span>
          <span className={clsx(styles.event, isTimerDone && styles.isOn)} style={at(plan.timerEnd)}>
            <DiagramIcon icon={Zap} size={12} />
            {isSkip ? copy.ready : copy.fired}
          </span>
        </Lane>
        <Lane label="Worker">
          {workerStop ? (
            <>
              <span className={clsx(styles.block, styles.blockWorker, styles.isOn)} style={span(0, workerStop[0])}>
                {copy.running}
              </span>
              <span
                className={clsx(styles.block, styles.blockStopped, reached(workerStop[0]) && styles.isOn)}
                style={span(workerStop[0], workerStop[1])}>
                {copy.stopped}
              </span>
              <span
                className={clsx(styles.block, styles.blockWorker, reached(workerStop[1]) && styles.isOn)}
                style={span(workerStop[1], 1)}>
                {copy.restarted}
              </span>
            </>
          ) : (
            <span className={clsx(styles.block, styles.blockWorker, styles.isOn)} style={span(0, 1)}>
              {copy.running}
            </span>
          )}
        </Lane>
        <Lane label="Client">
          {plan.skipAt !== undefined ? (
            <span className={clsx(styles.call, reached(plan.skipAt) && styles.isOn)} style={at(plan.skipAt)}>
              <DiagramIcon icon={FastForward} size={12} />
              {copy.skip}
            </span>
          ) : null}
        </Lane>
        <div className={styles.axis}>
          <span className={styles.laneLabel} />
          <div className={styles.axisLine}>
            <span>{copy.time}</span>
          </div>
        </div>
        {!player.isStill ? <span className={styles.playhead} style={{'--progress': cursor} as CSSProperties} /> : null}
      </div>
    </AnimatedConceptFigure>
  );
}
