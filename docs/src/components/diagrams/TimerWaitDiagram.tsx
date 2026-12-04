// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Super Durable Source License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Super-Durable-1.0

import React, {type CSSProperties, type ReactNode, useEffect, useRef, useState} from 'react';
import clsx from 'clsx';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import {FastForward, Hourglass, Play, RotateCcw, Zap} from 'lucide-react';

import conceptStyles from '../conceptDiagram/ConceptDiagram.module.css';
import {DiagramIcon} from '../conceptDiagram/ConceptDiagram';
import styles from './TimerWaitDiagram.module.css';

type SceneKey = 'fires' | 'skip';

/** Moments on the shared time axis, as fractions of the track width. */
type Scene = {
  timerStart: number;
  timerEnd: number;
  deadline: number;
  workerStop?: [number, number];
  skipAt?: number;
  executeStart: number;
  executeEnd: number;
  /** Each stage starts at its fraction; the caption shows the latest started stage. */
  stageStarts: number[];
};

const SCENES: Record<SceneKey, Scene> = {
  fires: {
    timerStart: 0.13,
    timerEnd: 0.78,
    deadline: 0.78,
    workerStop: [0.3, 0.56],
    executeStart: 0.8,
    executeEnd: 0.98,
    stageStarts: [0, 0.13, 0.3, 0.56, 0.78, 0.8],
  },
  skip: {
    timerStart: 0.13,
    timerEnd: 0.44,
    deadline: 0.78,
    skipAt: 0.44,
    executeStart: 0.47,
    executeEnd: 0.65,
    stageStarts: [0, 0.13, 0.44, 0.47],
  },
};

type Copy = {
  scenes: Record<SceneKey, string>;
  stages: Record<SceneKey, string[]>;
  running: string;
  stopped: string;
  restarted: string;
  fired: string;
  ready: string;
  originalTime: string;
  time: string;
  replay: string;
  sceneGroup: string;
};

const EN: Copy = {
  scenes: {fires: 'Timer fires', skip: 'SkipTimer'},
  stages: {
    fires: [
      'WaitFor returns a Timer.',
      'Dex Server keeps the Timer.',
      'The Worker stops. The Timer keeps waiting.',
      'A Worker connects again.',
      'The Timer fires at its time.',
      'Execute runs.',
    ],
    skip: [
      'WaitFor returns a Timer.',
      'Dex Server keeps the Timer.',
      'A Client calls SkipTimer. The Timer is ready now.',
      'Execute runs before the original time.',
    ],
  },
  running: 'running',
  stopped: 'stopped',
  restarted: 'connected again',
  fired: 'fires',
  ready: 'ready',
  originalTime: 'original time',
  time: 'time',
  replay: 'Replay',
  sceneGroup: 'Scene',
};

const ZH: Copy = {
  scenes: {fires: '到点触发', skip: 'SkipTimer'},
  stages: {
    fires: [
      'WaitFor 返回一个 Timer。',
      'Dex Server 保存这个 Timer。',
      'Worker 停止，Timer 照常等待。',
      'Worker 重新连上。',
      'Timer 到点触发。',
      'Execute 运行。',
    ],
    skip: [
      'WaitFor 返回一个 Timer。',
      'Dex Server 保存这个 Timer。',
      'Client 调用 SkipTimer，Timer 立即就绪。',
      'Execute 在原定时间之前运行。',
    ],
  },
  running: '运行中',
  stopped: '已停止',
  restarted: '重新连上',
  fired: '触发',
  ready: '就绪',
  originalTime: '原定时间',
  time: '时间',
  replay: '重播',
  sceneGroup: '场景',
};

const SCENE_MS = 9000;
const HOLD_MS = 1600;
const TICK_MS = 50;
const sceneOrder: SceneKey[] = ['fires', 'skip'];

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

function useIsVisible(ref: React.RefObject<HTMLElement | null>): boolean {
  const [isVisible, setIsVisible] = useState(false);
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined' || !ref.current) {
      setIsVisible(true);
      return undefined;
    }
    const observer = new IntersectionObserver((entries) => {
      setIsVisible(entries.some((entry) => entry.isIntersecting));
    });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [ref]);
  return isVisible;
}

/**
 * Plays one scene from 0 to 1, holds the end, then moves to the next scene unless the reader picked one.
 * Returns the scene, the progress, and the controls.
 */
function useScenePlayback(isPlaying: boolean): {
  scene: SceneKey;
  progress: number;
  chooseScene: (scene: SceneKey) => void;
} {
  const [scene, setScene] = useState<SceneKey>('fires');
  const [elapsed, setElapsed] = useState(0);
  const [isPinned, setIsPinned] = useState(false);
  useEffect(() => {
    if (!isPlaying) return undefined;
    const timer = window.setInterval(() => {
      setElapsed((value) => value + TICK_MS);
    }, TICK_MS);
    return () => window.clearInterval(timer);
  }, [isPlaying]);
  useEffect(() => {
    if (elapsed < SCENE_MS + HOLD_MS) return;
    setElapsed(0);
    if (!isPinned) setScene((current) => sceneOrder[(sceneOrder.indexOf(current) + 1) % sceneOrder.length]);
  }, [elapsed, isPinned]);
  const chooseScene = (next: SceneKey): void => {
    setIsPinned(true);
    setScene(next);
    setElapsed(0);
  };
  return {scene, progress: isPlaying ? Math.min(elapsed / SCENE_MS, 1) : 1, chooseScene};
}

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
 * One scene lets the Timer fire while the Worker restarts; the other skips it with SkipTimer.
 */
export default function TimerWaitDiagram({markdownDescription}: {markdownDescription: string}): ReactNode {
  const {i18n} = useDocusaurusContext();
  const copy = i18n.currentLocale === 'zh-Hans' ? ZH : EN;
  const figureRef = useRef<HTMLElement>(null);
  const isReduced = usePrefersReducedMotion();
  const isVisible = useIsVisible(figureRef);
  const {scene, progress, chooseScene} = useScenePlayback(isVisible && !isReduced);
  const plan = SCENES[scene];
  const stages = copy.stages[scene];
  const reached = (moment: number): boolean => progress >= moment;
  let stageIndex = 0;
  plan.stageStarts.forEach((start, index) => {
    if (progress >= start) stageIndex = index;
  });
  const timerFill = Math.max(0, Math.min(progress, plan.timerEnd) - plan.timerStart);
  const isTimerDone = reached(plan.timerEnd);
  const workerStop = plan.workerStop;
  return (
    <figure ref={figureRef} className={clsx('exec-diagram', styles.figure)}>
      <div className={conceptStyles.root}>
        <div className={styles.toolbar}>
          <div className={styles.scenes} role="group" aria-label={copy.sceneGroup}>
            {sceneOrder.map((key) => (
              <button
                key={key}
                type="button"
                className={clsx(styles.sceneButton, key === scene && styles.sceneButtonActive)}
                aria-pressed={key === scene}
                onClick={() => chooseScene(key)}>
                {copy.scenes[key]}
              </button>
            ))}
          </div>
          {!isReduced ? (
            <button type="button" className={styles.replay} onClick={() => chooseScene(scene)}>
              <DiagramIcon icon={RotateCcw} size={13} />
              {copy.replay}
            </button>
          ) : null}
        </div>
        <div className={styles.chart} role="img" aria-label={markdownDescription}>
          <Lane label="Step">
            <span className={clsx(styles.block, styles.blockCode, reached(0) && styles.isOn)} style={span(0, plan.timerStart - 0.01)}>
              WaitFor
            </span>
            <span
              className={clsx(styles.block, styles.blockCode, styles.blockExecute, reached(plan.executeStart) && styles.isOn)}
              style={span(plan.executeStart, plan.executeEnd)}>
              <DiagramIcon icon={Play} size={12} />
              Execute
            </span>
          </Lane>
          <Lane label="Dex Server" isDex>
            <span className={styles.timerTrack} style={span(plan.timerStart, plan.deadline)} />
            <span
              className={clsx(styles.timerFill, isTimerDone && styles.timerDone)}
              style={span(plan.timerStart, plan.timerStart + timerFill)}>
              <DiagramIcon icon={Hourglass} size={12} />
              Timer
            </span>
            <span className={clsx(styles.deadline, plan.skipAt !== undefined && styles.deadlineSkipped)} style={at(plan.deadline)}>
              {plan.skipAt !== undefined ? <span className={styles.deadlineLabel}>{copy.originalTime}</span> : null}
            </span>
            <span className={clsx(styles.event, isTimerDone && styles.isOn)} style={at(plan.timerEnd)}>
              <DiagramIcon icon={Zap} size={12} />
              {plan.skipAt !== undefined ? copy.ready : copy.fired}
            </span>
          </Lane>
          <Lane label="Worker">
            {workerStop ? (
              <>
                <span className={clsx(styles.block, styles.blockWorker, styles.isOn)} style={span(0, workerStop[0])}>
                  {copy.running}
                </span>
                <span className={clsx(styles.block, styles.blockStopped, reached(workerStop[0]) && styles.isOn)} style={span(workerStop[0], workerStop[1])}>
                  {copy.stopped}
                </span>
                <span className={clsx(styles.block, styles.blockWorker, reached(workerStop[1]) && styles.isOn)} style={span(workerStop[1], 1)}>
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
                SkipTimer
              </span>
            ) : null}
          </Lane>
          <div className={styles.axis}>
            <span className={styles.laneLabel} />
            <div className={styles.axisLine}>
              <span>{copy.time}</span>
            </div>
          </div>
          {!isReduced ? <span className={styles.playhead} style={{'--progress': progress} as CSSProperties} /> : null}
        </div>
        <ol className={styles.stages}>
          {stages.map((stage, index) => (
            <li key={stage} className={clsx(styles.stage, (isReduced || index <= stageIndex) && styles.stageReached, !isReduced && index === stageIndex && styles.stageActive)}>
              <span className={styles.stageNumber}>{index + 1}</span>
              {stage}
            </li>
          ))}
        </ol>
      </div>
    </figure>
  );
}
