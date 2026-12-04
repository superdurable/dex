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
import {GitFork, Pause, Play, Workflow} from 'lucide-react';

import {Arrow, Chip, ChipRow, Code, Eyebrow, Tile, TileTitle} from '../conceptDiagram/ConceptDiagram';
import conceptStyles from '../conceptDiagram/ConceptDiagram.module.css';
import styles from './SubFlowLifecycleDiagram.module.css';

type ScenarioKey = 'allOf' | 'anyOf';
type ChildStatus = 'idle' | 'running' | 'completed' | 'timedOut';
type ParentPhase = 'waitFor' | 'waiting' | 'execute' | 'next' | 'closed';
/** stepsDone counts finished child Steps; history counts the child's own history events. */
type ChildView = {status: ChildStatus; stepsDone: number; history: number};
type Stage = {phase: ParentPhase; children: [ChildView, ChildView]; isStarting?: boolean; isReturning?: boolean};

const STAGE_MS = 1700;
const HISTORY_SLOTS = 4;
const PARENT_ID = 'batch42';
const PARENT_STEPS = ['Load', 'FanOut', 'Report'];
const CHILD_STEPS = ['Fetch', 'Save'];
const CHILD_IDS = [`SubFlow:${PARENT_ID}-FanOut-1-0`, `SubFlow:${PARENT_ID}-FanOut-1-1`];

const started: ChildView = {status: 'running', stepsDone: 0, history: 1};
const halfway: ChildView = {status: 'running', stepsDone: 1, history: 2};
const finished: ChildView = {status: 'completed', stepsDone: 2, history: 4};
const timedOut: ChildView = {status: 'timedOut', stepsDone: 1, history: 3};

const scenarios: Record<ScenarioKey, Stage[]> = {
  allOf: [
    {phase: 'waitFor', children: [started, started], isStarting: true},
    {phase: 'waiting', children: [halfway, halfway]},
    {phase: 'waiting', children: [finished, halfway], isReturning: true},
    {phase: 'execute', children: [finished, finished], isReturning: true},
    {phase: 'next', children: [finished, finished]},
  ],
  anyOf: [
    {phase: 'waitFor', children: [started, started], isStarting: true},
    {phase: 'waiting', children: [halfway, started]},
    {phase: 'execute', children: [finished, halfway], isReturning: true},
    {phase: 'next', children: [finished, halfway]},
    {phase: 'closed', children: [finished, halfway]},
    {phase: 'closed', children: [finished, timedOut]},
  ],
};

type DiagramCopy = {
  parent: string;
  child: string;
  history: string;
  start: string;
  result: string;
  status: Record<ChildStatus | 'parentRunning' | 'parentClosed', string>;
  phase: Record<'waitFor' | 'execute' | 'waitingAll' | 'waitingAny' | 'done', string>;
  scenario: Record<ScenarioKey, string>;
  pause: string;
  play: string;
  stagesLabel: string;
  captions: Record<ScenarioKey, string[]>;
};

const copy: Record<'en' | 'zh-Hans', DiagramCopy> = {
  en: {
    parent: 'PARENT FLOW',
    child: 'CHILD FLOW',
    history: 'History',
    start: 'start',
    result: 'result',
    status: {
      idle: 'Not started',
      running: 'Running',
      completed: 'Completed',
      timedOut: 'Timed out',
      parentRunning: 'Running',
      parentClosed: 'Closed',
    },
    phase: {waitFor: 'WaitFor', execute: 'Execute', waitingAll: 'waiting · allOf', waitingAny: 'waiting · anyOf', done: 'done'},
    scenario: {allOf: 'allOf: wait for all', anyOf: 'anyOf: wait for one'},
    pause: 'Pause',
    play: 'Play',
    stagesLabel: 'Stages',
    captions: {
      allOf: [
        'WaitFor of FanOut returns allOf(A, B). Dex starts both child Flows.',
        'Each child runs its own Steps and keeps its own history. FanOut waits.',
        'Child A ends. Its result returns, and FanOut keeps waiting for B.',
        'Child B ends. Execute of FanOut reads both results.',
        'The parent Flow continues to Report.',
      ],
      anyOf: [
        'WaitFor of FanOut returns anyOf(A, B). Dex starts both child Flows.',
        'Each child runs its own Steps and keeps its own history. FanOut waits.',
        'Child A ends first. Execute of FanOut reads its result.',
        'The parent Flow continues to Report. Child B keeps running.',
        'The parent Flow closes. Child B still runs.',
        'Child B ends at its own Flow timeout, or when a Client stops it.',
      ],
    },
  },
  'zh-Hans': {
    parent: '父 Flow',
    child: '子 Flow',
    history: '历史',
    start: '启动',
    result: '结果',
    status: {
      idle: '未启动',
      running: '运行中',
      completed: '已完成',
      timedOut: '已超时',
      parentRunning: '运行中',
      parentClosed: '已关闭',
    },
    phase: {waitFor: 'WaitFor', execute: 'Execute', waitingAll: '等待 · allOf', waitingAny: '等待 · anyOf', done: '完成'},
    scenario: {allOf: 'allOf：等全部', anyOf: 'anyOf：等一个'},
    pause: '暂停',
    play: '播放',
    stagesLabel: '阶段',
    captions: {
      allOf: [
        'FanOut 的 WaitFor 返回 allOf(A, B)。Dex 启动两个子 Flow。',
        '每个子 Flow 运行自己的 Step，记录自己的历史。FanOut 在等待。',
        '子 Flow A 结束，结果返回。FanOut 继续等 B。',
        '子 Flow B 结束。FanOut 的 Execute 读取两个结果。',
        '父 Flow 继续执行 Report。',
      ],
      anyOf: [
        'FanOut 的 WaitFor 返回 anyOf(A, B)。Dex 启动两个子 Flow。',
        '每个子 Flow 运行自己的 Step，记录自己的历史。FanOut 在等待。',
        '子 Flow A 先结束。FanOut 的 Execute 读取它的结果。',
        '父 Flow 继续执行 Report。子 Flow B 继续运行。',
        '父 Flow 关闭。子 Flow B 仍在运行。',
        '子 Flow B 到自己的 Flow timeout 时结束，或者被 Client 停止。',
      ],
    },
  },
};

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

/** True while the element is at least partly on screen; the loop pauses otherwise. */
function useIsOnScreen(ref: React.RefObject<HTMLElement>): boolean {
  const [isOnScreen, setIsOnScreen] = useState(true);
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined' || !ref.current) return undefined;
    const observer = new IntersectionObserver((entries) => setIsOnScreen(entries.some((entry) => entry.isIntersecting)));
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [ref]);
  return isOnScreen;
}

type Playback = {scenario: ScenarioKey; stage: number};

/** Steps through one scenario, holds its last stage for one beat, then plays the other scenario. */
function usePlayback(isRunning: boolean, isReduced: boolean): [Playback, (scenario: ScenarioKey) => void] {
  const [playback, setPlayback] = useState<Playback>({scenario: 'allOf', stage: 0});
  useEffect(() => {
    if (isReduced) setPlayback({scenario: 'anyOf', stage: scenarios.anyOf.length - 1});
  }, [isReduced]);
  useEffect(() => {
    if (!isRunning || isReduced) return undefined;
    const timer = window.setInterval(() => {
      setPlayback(({scenario, stage}) => {
        if (stage + 1 < scenarios[scenario].length + 1) return {scenario, stage: stage + 1};
        return {scenario: scenario === 'allOf' ? 'anyOf' : 'allOf', stage: 0};
      });
    }, STAGE_MS);
    return () => window.clearInterval(timer);
  }, [isRunning, isReduced]);
  const selectScenario = (scenario: ScenarioKey): void =>
    setPlayback({scenario, stage: isReduced ? scenarios[scenario].length - 1 : 0});
  return [playback, selectScenario];
}

function ParentTile({stage, scenario, text}: {stage: Stage; scenario: ScenarioKey; text: DiagramCopy}): ReactNode {
  const isClosed = stage.phase === 'closed';
  const activeStep = stage.phase === 'next' ? 2 : isClosed ? 3 : 1;
  const phaseLabel = {
    waitFor: text.phase.waitFor,
    waiting: scenario === 'allOf' ? text.phase.waitingAll : text.phase.waitingAny,
    execute: text.phase.execute,
    next: text.phase.done,
    closed: text.phase.done,
  }[stage.phase];
  return (
    <Tile tone="accent" className={clsx(styles.parent, isClosed && styles.closed)}>
      <span className={styles.tileHeader}>
        <Eyebrow icon={Workflow} name={PARENT_ID}>
          {text.parent}
        </Eyebrow>
        <span className={clsx(styles.status, isClosed ? styles.statusEnded : styles.statusRunning)}>
          {isClosed ? text.status.parentClosed : text.status.parentRunning}
        </span>
      </span>
      <ol className={styles.parentSteps}>
        {PARENT_STEPS.map((step, index) => {
          const isDone = index < activeStep;
          const isActive = index === activeStep;
          const isWaiting = isActive && stage.phase === 'waiting';
          return (
            <li
              key={step}
              className={clsx(styles.parentStep, isDone && styles.stepDone, isActive && styles.stepActive, isWaiting && styles.stepWaiting)}>
              <span className={styles.stepName}>{step}</span>
              {index === 1 ? <span className={styles.phase}>{phaseLabel}</span> : null}
            </li>
          );
        })}
      </ol>
    </Tile>
  );
}

function ChildTile({view, index, text}: {view: ChildView; index: number; text: DiagramCopy}): ReactNode {
  return (
    <Tile className={clsx(styles.child, view.status === 'idle' && styles.idle, view.status === 'timedOut' && styles.timedOut)}>
      <span className={styles.tileHeader}>
        <Eyebrow icon={GitFork}>
          {text.child} {index === 0 ? 'A' : 'B'}
        </Eyebrow>
        <span
          className={clsx(
            styles.status,
            view.status === 'running' && styles.statusRunning,
            view.status === 'completed' && styles.statusCompleted,
            view.status === 'timedOut' && styles.statusEnded,
          )}>
          {text.status[view.status]}
        </span>
      </span>
      <Code>{CHILD_IDS[index]}</Code>
      <ChipRow>
        {CHILD_STEPS.map((step, stepIndex) => {
          const isDone = stepIndex < view.stepsDone;
          const isActive = view.status === 'running' && stepIndex === view.stepsDone;
          return (
            <span key={step} className={clsx(styles.childStep, isDone && styles.stepDone, isActive && styles.stepActive)}>
              {step}
            </span>
          );
        })}
      </ChipRow>
      <span className={styles.history}>
        <span className={styles.historyLabel}>{text.history}</span>
        {Array.from({length: HISTORY_SLOTS}, (_, slot) => (
          <span key={slot} className={clsx(styles.event, slot < view.history && styles.eventRecorded)} />
        ))}
      </span>
    </Tile>
  );
}

/**
 * A parent Flow's Step starts two child Flows and waits for all or one of them.
 * It loops through the allOf and the anyOf scenario; under reduced motion it shows the last anyOf stage.
 */
export default function SubFlowLifecycleDiagram({markdownDescription}: {markdownDescription: string}): ReactNode {
  const {i18n} = useDocusaurusContext();
  const text = i18n.currentLocale === 'zh-Hans' ? copy['zh-Hans'] : copy.en;
  const ref = useRef<HTMLDivElement>(null);
  const isReduced = usePrefersReducedMotion();
  const isOnScreen = useIsOnScreen(ref);
  const [isPaused, setIsPaused] = useState(false);
  const [{scenario, stage: rawStage}, selectScenario] = usePlayback(isOnScreen && !isPaused, isReduced);
  const stages = scenarios[scenario];
  const stageIndex = Math.min(rawStage, stages.length - 1);
  const stage = stages[stageIndex];
  return (
    <div ref={ref} className="exec-diagram">
      <div className={clsx(conceptStyles.root, styles.diagram)}>
        <div className={styles.picture} role="img" aria-label={markdownDescription}>
          <div className={styles.layout} aria-hidden="true">
            <ParentTile stage={stage} scenario={scenario} text={text} />
            <div className={styles.links}>
              <Arrow direction="right" tone={stage.isStarting ? 'accent' : 'neutral'} isFlowing={stage.isStarting} label={text.start} />
              <Arrow direction="left" tone={stage.isReturning ? 'accent' : 'neutral'} isFlowing={stage.isReturning} label={text.result} />
            </div>
            <div className={styles.children}>
              {stage.children.map((view, index) => (
                <ChildTile key={CHILD_IDS[index]} view={view} index={index} text={text} />
              ))}
            </div>
          </div>
        </div>
        <div className={styles.controls}>
          <div className={styles.scenarios}>
            {(['allOf', 'anyOf'] as const).map((key) => (
              <button
                key={key}
                type="button"
                className={clsx(styles.button, key === scenario && styles.buttonSelected)}
                aria-pressed={key === scenario}
                onClick={() => selectScenario(key)}>
                {text.scenario[key]}
              </button>
            ))}
          </div>
          {!isReduced ? (
            <button type="button" className={styles.button} onClick={() => setIsPaused((paused) => !paused)}>
              {isPaused ? <Play size={13} aria-hidden="true" /> : <Pause size={13} aria-hidden="true" />}
              {isPaused ? text.play : text.pause}
            </button>
          ) : null}
        </div>
        <div className={styles.captionStack}>
          {(['allOf', 'anyOf'] as const).map((key) => (
            <ol
              key={key}
              aria-label={`${text.stagesLabel}: ${text.scenario[key]}`}
              aria-hidden={key !== scenario}
              className={clsx(styles.captions, key !== scenario && styles.captionsHidden, isReduced && styles.captionsStatic)}>
              {text.captions[key].map((caption, index) => (
                <li key={caption} className={clsx(styles.caption, key === scenario && index === stageIndex && styles.captionCurrent)}>
                  <TileTitle tone={key === scenario && index === stageIndex ? 'accent' : 'neutral'}>{index + 1}</TileTitle>
                  <span>{caption}</span>
                </li>
              ))}
            </ol>
          ))}
        </div>
      </div>
    </div>
  );
}
