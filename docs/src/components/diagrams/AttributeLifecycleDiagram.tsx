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
import {AppWindow, Database, Laptop, Workflow} from 'lucide-react';

import {Chip, Code, ConceptDiagramFrame, Eyebrow, IconBadge, TileTitle} from '../conceptDiagram/ConceptDiagram';
import styles from './AttributeLifecycleDiagram.module.css';

const STAGE_MS = 2000;
const STAGE_COUNT = 5;
const FINAL_STAGE = STAGE_COUNT - 1;

const copy = {
  en: {
    flow: 'ONE FLOW RUN',
    attribute: 'ATTRIBUTE',
    app: 'YOUR APPLICATION',
    step: 'Step',
    nextStep: 'Next Step',
    running: 'running',
    succeeded: 'succeeded',
    notStarted: 'not started',
    readsPaid: 'reads paid',
    notSaved: 'not saved yet',
    saved: 'saved',
    waiting: 'waiting',
    returned: 'returns paid',
    noRuns: 'no match',
    found: 'finds this Flow',
    stages: [
      'Step sets status to paid',
      'Step succeeds, Dex saves it',
      'Client reads paid, wait returns',
      'Search finds the Flow',
      'Next Step reads paid',
    ],
  },
  'zh-Hans': {
    flow: '一个 Flow run',
    attribute: 'Attribute',
    app: '你的应用',
    step: 'Step',
    nextStep: '下一个 Step',
    running: '运行中',
    succeeded: '已成功',
    notStarted: '未开始',
    readsPaid: '读到 paid',
    notSaved: '尚未保存',
    saved: '已保存',
    waiting: '等待中',
    returned: '返回 paid',
    noRuns: '没有匹配',
    found: '找到这个 Flow',
    stages: [
      'Step 把 status 设为 paid',
      'Step 成功，Dex 保存',
      'Client 读到 paid，等待返回',
      '搜索找到这个 Flow',
      '下一个 Step 读到 paid',
    ],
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

/** Cycles through the stages while the figure is on screen; reduced motion and SSR show the final stage. */
function useLoopingStage(isReduced: boolean): [number, React.RefObject<HTMLDivElement>] {
  const ref = useRef<HTMLDivElement>(null);
  const [stage, setStage] = useState(FINAL_STAGE);
  useEffect(() => {
    if (isReduced || typeof IntersectionObserver === 'undefined' || !ref.current) {
      setStage(FINAL_STAGE);
      return undefined;
    }
    setStage(0);
    let timer: number | undefined;
    const stop = (): void => {
      window.clearInterval(timer);
      timer = undefined;
    };
    const observer = new IntersectionObserver((entries) => {
      const isVisible = entries.some((entry) => entry.isIntersecting);
      if (isVisible && timer === undefined) {
        timer = window.setInterval(() => setStage((current) => (current + 1) % STAGE_COUNT), STAGE_MS);
      } else if (!isVisible) {
        stop();
      }
    }, {threshold: 0.3});
    observer.observe(ref.current);
    return () => {
      observer.disconnect();
      stop();
    };
  }, [isReduced]);
  return [stage, ref];
}

function StateChip({isDone, done, pending}: {isDone: boolean; done: string; pending: string}): ReactNode {
  return (
    <Chip tone={isDone ? 'accent' : 'wait'} isSolid={isDone}>
      {isDone ? done : pending}
    </Chip>
  );
}

/**
 * One Flow run's status Attribute over time: a Step writes it, Dex saves it when the Step succeeds,
 * then the Client reads and waits on it, search finds the Flow, and the next Step reads it.
 */
export default function AttributeLifecycleDiagram({markdownDescription}: {markdownDescription: string}): ReactNode {
  const {i18n} = useDocusaurusContext();
  const text = i18n.currentLocale === 'zh-Hans' ? copy['zh-Hans'] : copy.en;
  const isReduced = usePrefersReducedMotion();
  const [stage, ref] = useLoopingStage(isReduced);
  const isSaved = stage >= 1;
  const isRead = stage >= 2;
  const isFound = stage >= 3;
  const isNextStep = stage >= 4;
  const activeClass = (activeStage: number): string | undefined =>
    !isReduced && stage === activeStage ? styles.active : undefined;

  return (
    <div ref={ref}>
      <ConceptDiagramFrame label={markdownDescription}>
        <div className={styles.layout} aria-hidden="true">
          <div className={clsx(styles.band, styles.flow)}>
            <Eyebrow icon={Workflow}>{text.flow}</Eyebrow>
            <div className={styles.flowRow}>
              <div className={clsx(styles.card, activeClass(0), activeClass(1))}>
                <TileTitle tone="accent">{text.step}</TileTitle>
                <Code tone="accent">status.set("paid")</Code>
                <StateChip isDone={isSaved} done={text.succeeded} pending={text.running} />
              </div>
              <span className={styles.next}>→</span>
              <div className={clsx(styles.card, styles.attributeCard, activeClass(0), activeClass(1))}>
                <Eyebrow icon={Database} name="status">{text.attribute}</Eyebrow>
                <span className={clsx(styles.value, isSaved && styles.valueSaved)}>{isSaved ? 'paid' : 'new'}</span>
                <span className={styles.slot}>
                  {isSaved ? (
                    <Chip tone="accent" isSolid>{text.saved}</Chip>
                  ) : (
                    <Chip tone="wait">paid · {text.notSaved}</Chip>
                  )}
                </span>
              </div>
              <span className={styles.next}>→</span>
              <div className={clsx(styles.card, activeClass(4))}>
                <TileTitle tone={isNextStep ? 'accent' : 'neutral'}>{text.nextStep}</TileTitle>
                <Code tone={isNextStep ? 'accent' : 'neutral'}>status.get()</Code>
                <span className={styles.slot}>
                  {isNextStep ? <Chip tone="accent" isSolid>{text.readsPaid}</Chip> : <Chip>{text.notStarted}</Chip>}
                </span>
              </div>
            </div>
          </div>

          <span className={clsx(styles.up, isRead && styles.upActive)}>↑</span>

          <div className={clsx(styles.band, styles.app)}>
            <span className={styles.client}>
              <Eyebrow icon={AppWindow}>{text.app}</Eyebrow>
              <IconBadge icon={Laptop} isSmall />
              <TileTitle>Client</TileTitle>
            </span>
            <div className={styles.calls}>
              <div className={clsx(styles.call, activeClass(2))}>
                <Code>GetAttributes</Code>
                <StateChip isDone={isRead} done="paid" pending="new" />
              </div>
              <div className={clsx(styles.call, activeClass(2))}>
                <Code>WaitForAttributeMatch</Code>
                <StateChip isDone={isRead} done={text.returned} pending={text.waiting} />
              </div>
              <div className={clsx(styles.call, activeClass(3))}>
                <Code>SearchFlows keyword1 = 'paid'</Code>
                <StateChip isDone={isFound} done={text.found} pending={text.noRuns} />
              </div>
            </div>
          </div>
        </div>

        <ol className={styles.stages} aria-hidden="true">
          {text.stages.map((label, index) => (
            <li
              key={label}
              className={clsx(
                styles.stage,
                !isReduced && index === stage && styles.stageCurrent,
                !isReduced && index > stage && styles.stageLater,
              )}>
              <span className={styles.stageNumber}>{index + 1}</span>
              {label}
            </li>
          ))}
        </ol>
      </ConceptDiagramFrame>
    </div>
  );
}
