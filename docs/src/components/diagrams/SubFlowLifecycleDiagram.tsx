/*
 * Copyright (c) 2026 Super Durable, Inc.
 *
 * Licensed under the Super Durable Source License 1.0.
 * You may not use this file except in compliance with the License.
 * See the LICENSE file in the repository root.
 *
 * SPDX-License-Identifier: LicenseRef-Super-Durable-1.0
 */

import React, {type ReactNode, useState} from 'react';
import clsx from 'clsx';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import {GitFork, Workflow} from 'lucide-react';

import {Arrow, Chip, ChipRow, Code, Eyebrow, Tile, type DiagramTone} from '../conceptDiagram/ConceptDiagram';
import AnimatedConceptFigure from './AnimatedConceptFigure';
import {useStagePlayer} from './useStagePlayer';
import styles from './SubFlowLifecycleDiagram.module.css';

type ScenarioKey = 'allOf' | 'anyOf';
type ChildStatus = 'running' | 'completed' | 'timedOut';
type ParentPhase = 'waitFor' | 'waiting' | 'execute' | 'next' | 'closed';
/** stepsDone counts finished child Steps; history counts the child's own history events. */
type ChildView = {status: ChildStatus; stepsDone: number; history: number};
type Stage = {phase: ParentPhase; children: [ChildView, ChildView]; isStarting?: boolean; isReturning?: boolean};

const HISTORY_SLOTS = 4;
const PARENT_ID = 'batch42';
const PARENT_STEPS = ['Load', 'FanOut', 'Report'];
const CHILD_STEPS = ['Fetch', 'Save'];
const CHILD_IDS = [`SubFlow:${PARENT_ID}-FanOut-1-0`, `SubFlow:${PARENT_ID}-FanOut-1-1`];
const scenarioOrder: ScenarioKey[] = ['allOf', 'anyOf'];

const started: ChildView = {status: 'running', stepsDone: 0, history: 1};
const halfway: ChildView = {status: 'running', stepsDone: 1, history: 2};
const finished: ChildView = {status: 'completed', stepsDone: 2, history: 4};
const timedOut: ChildView = {status: 'timedOut', stepsDone: 1, history: 3};

const scenarios: Record<ScenarioKey, {stages: Stage[]; stageDurationsMs: number[]}> = {
  allOf: {
    stages: [
      {phase: 'waitFor', children: [started, started], isStarting: true},
      {phase: 'waiting', children: [halfway, halfway]},
      {phase: 'waiting', children: [finished, halfway], isReturning: true},
      {phase: 'execute', children: [finished, finished], isReturning: true},
      {phase: 'next', children: [finished, finished]},
    ],
    stageDurationsMs: [2000, 1900, 2000, 2000, 1800],
  },
  anyOf: {
    stages: [
      {phase: 'waitFor', children: [started, started], isStarting: true},
      {phase: 'waiting', children: [halfway, started]},
      {phase: 'execute', children: [finished, halfway], isReturning: true},
      {phase: 'next', children: [finished, halfway]},
      {phase: 'closed', children: [finished, halfway]},
      {phase: 'closed', children: [finished, timedOut]},
    ],
    stageDurationsMs: [2000, 1900, 2000, 1900, 1800, 2200],
  },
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
      running: 'Running',
      completed: 'Completed',
      timedOut: 'Timed out',
      parentRunning: 'Running',
      parentClosed: 'Closed',
    },
    phase: {waitFor: 'WaitFor', execute: 'Execute', waitingAll: 'waiting · allOf', waitingAny: 'waiting · anyOf', done: 'done'},
    scenario: {allOf: 'allOf: wait for all', anyOf: 'anyOf: wait for one'},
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
      running: '运行中',
      completed: '已完成',
      timedOut: '已超时',
      parentRunning: '运行中',
      parentClosed: '已关闭',
    },
    phase: {waitFor: 'WaitFor', execute: 'Execute', waitingAll: '等待 · allOf', waitingAny: '等待 · anyOf', done: '完成'},
    scenario: {allOf: 'allOf：等全部', anyOf: 'anyOf：等一个'},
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
    <Tile tone={isClosed ? 'neutral' : 'accent'} className={styles.parent}>
      <span className={styles.tileHeader}>
        <Eyebrow icon={Workflow} name={PARENT_ID}>
          {text.parent}
        </Eyebrow>
        <Chip tone={isClosed ? 'neutral' : 'accent'}>{isClosed ? text.status.parentClosed : text.status.parentRunning}</Chip>
      </span>
      <ol className={styles.parentSteps}>
        {PARENT_STEPS.map((step, index) => {
          const isDone = index < activeStep;
          const isActive = index === activeStep;
          const isWaiting = isActive && stage.phase === 'waiting';
          return (
            <li
              key={step}
              className={clsx(
                styles.parentStep,
                isDone && styles.stepDone,
                isActive && !isWaiting && styles.stepActive,
                isWaiting && styles.stepWaiting,
              )}>
              <span className={styles.stepName}>{step}</span>
              {index === 1 ? <span className={styles.phase}>{phaseLabel}</span> : null}
            </li>
          );
        })}
      </ol>
    </Tile>
  );
}

const childStatusTone: Record<ChildStatus, DiagramTone> = {running: 'accent', completed: 'accent', timedOut: 'stop'};

function ChildTile({view, index, text}: {view: ChildView; index: number; text: DiagramCopy}): ReactNode {
  return (
    <Tile className={styles.child}>
      <span className={styles.tileHeader}>
        <Eyebrow icon={GitFork}>
          {text.child} {index === 0 ? 'A' : 'B'}
        </Eyebrow>
        <Chip tone={childStatusTone[view.status]} isSolid={view.status === 'completed'}>
          {text.status[view.status]}
        </Chip>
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
 * Each scenario loops on its own; the still picture is the selected scenario's last stage.
 */
export default function SubFlowLifecycleDiagram({markdownDescription}: {markdownDescription: string}): ReactNode {
  const {i18n} = useDocusaurusContext();
  const text = i18n.currentLocale === 'zh-Hans' ? copy['zh-Hans'] : copy.en;
  const [scenario, setScenario] = useState<ScenarioKey>('allOf');
  const {stages, stageDurationsMs} = scenarios[scenario];
  const player = useStagePlayer({stageDurationsMs, stillStage: stages.length - 1, restartKey: scenario});
  const stage = stages[Math.min(player.stage, stages.length - 1)];
  return (
    <AnimatedConceptFigure
      label={markdownDescription}
      player={player}
      stages={text.captions[scenario]}
      scenarios={scenarioOrder.map((key) => ({key, label: text.scenario[key]}))}
      selectedScenario={scenario}
      onSelectScenario={(key) => setScenario(key as ScenarioKey)}>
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
    </AnimatedConceptFigure>
  );
}
