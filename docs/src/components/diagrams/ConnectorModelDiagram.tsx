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
import {AppWindow, KeyRound, Mail, Plug, Radio, Workflow} from 'lucide-react';

import {Arrow, Chip, Detail, Eyebrow, IconBadge, Tile, TileTitle} from '../conceptDiagram/ConceptDiagram';
import conceptStyles from '../conceptDiagram/ConceptDiagram.module.css';
import styles from './ConnectorModelDiagram.module.css';

const PHASE_MS = 2200;

type PhaseKey = 'step' | 'call' | 'result' | 'event' | 'deliver';
const phaseOrder: PhaseKey[] = ['step', 'call', 'result', 'event', 'deliver'];

const copy = {
  en: {
    app: 'YOUR APPLICATION',
    flow: 'FLOW',
    step: 'Step',
    connectorStep: 'Send email',
    connectorStepNote: 'Connector Step · "mail"',
    connection: 'Connection "mail"',
    connectionDetail: 'Credentials, used at call time',
    connectionNote: 'Kept out of Flow data',
    trigger: 'Trigger',
    triggerDetail: 'Event ID · at least once',
    provider: 'Email service',
    providerNote: 'External provider',
    call: 'send · idempotency key',
    result: 'result · receipt',
    event: 'reply received',
    deliver: 'start Flow / RPC',
    phaseList: 'Stages',
    phases: {
      step: 'A Step runs',
      call: 'The Connector Step calls the provider',
      result: 'The result picks the next Step',
      event: 'A provider event reaches the Trigger',
      deliver: 'The Trigger starts a Flow or calls its RPC',
    },
  },
  'zh-Hans': {
    app: '你的应用',
    flow: 'FLOW',
    step: 'Step',
    connectorStep: '发送邮件',
    connectorStepNote: 'Connector Step · "mail"',
    connection: '连接 "mail"',
    connectionDetail: '凭证，调用时才取用',
    connectionNote: '不进入 Flow 数据',
    trigger: 'Trigger',
    triggerDetail: '事件 ID · 至少一次',
    provider: '邮件服务',
    providerNote: '外部服务商',
    call: '发送 · 幂等 key',
    result: '结果 · 回执',
    event: '收到回复',
    deliver: '启动 Flow / RPC',
    phaseList: '阶段',
    phases: {
      step: '一个 Step 运行',
      call: 'Connector Step 调用服务商',
      result: '结果选出下一个 Step',
      event: '服务商事件到达 Trigger',
      deliver: 'Trigger 启动 Flow 或调用它的 RPC',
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

/** Advances the stage while the figure is on screen; restartKey restarts the timer after a click. */
function usePhaseCycle(isReduced: boolean): [number, (index: number) => void, React.RefObject<HTMLDivElement>] {
  const ref = useRef<HTMLDivElement>(null);
  const [phase, setPhase] = useState(0);
  const [isVisible, setIsVisible] = useState(false);
  const [restartKey, setRestartKey] = useState(0);
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined' || !ref.current) {
      setIsVisible(true);
      return undefined;
    }
    const observer = new IntersectionObserver((entries) => setIsVisible(entries.some((entry) => entry.isIntersecting)));
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (isReduced || !isVisible) return undefined;
    const timer = window.setInterval(() => setPhase((current) => (current + 1) % phaseOrder.length), PHASE_MS);
    return () => window.clearInterval(timer);
  }, [isReduced, isVisible, restartKey]);
  const selectPhase = (index: number): void => {
    setPhase(index);
    setRestartKey((key) => key + 1);
  };
  return [phase, selectPhase, ref];
}

/**
 * Shows a Connector working in both directions: a Connector Step in the Flow calls the provider,
 * and a provider event reaches a Trigger that starts a Flow or calls its RPC.
 */
export default function ConnectorModelDiagram({markdownDescription}: {markdownDescription: string}): ReactNode {
  const {i18n} = useDocusaurusContext();
  const text = i18n.currentLocale === 'zh-Hans' ? copy['zh-Hans'] : copy.en;
  const isReduced = usePrefersReducedMotion();
  const [phase, selectPhase, ref] = usePhaseCycle(isReduced);
  const current = isReduced ? undefined : phaseOrder[phase];
  const isOn = (...keys: PhaseKey[]): boolean => current === undefined || keys.includes(current);
  const arrowTone = (...keys: PhaseKey[]): 'accent' | 'neutral' => (isOn(...keys) ? 'accent' : 'neutral');
  const isFlowing = (...keys: PhaseKey[]): boolean => current !== undefined && keys.includes(current);
  return (
    <div className="exec-diagram" ref={ref}>
      <div className={clsx(conceptStyles.root, styles.frame, current === undefined && styles.still)}>
        <div className={styles.layout} role="img" aria-label={markdownDescription}>
          <div className={styles.appGroup} aria-hidden="true" />
          <span className={styles.appLabel}>
            <Eyebrow icon={AppWindow}>{text.app}</Eyebrow>
          </span>
          <Tile tone="accent" className={clsx(styles.flow, isOn('deliver') && styles.lit)}>
            <Eyebrow icon={Workflow}>{text.flow}</Eyebrow>
            <span className={styles.steps}>
              <span className={clsx(styles.node, isOn('step') && styles.lit)}>
                <Chip tone="accent" isSolid={isOn('step')}>{text.step}</Chip>
              </span>
              <span className={styles.next} aria-hidden="true">→</span>
              <span className={clsx(styles.node, isOn('call') && styles.lit)}>
                <Chip tone="accent" isSolid={isOn('call')} icon={Plug}>{text.connectorStep}</Chip>
                <span className={styles.nodeNote}>{text.connectorStepNote}</span>
              </span>
              <span className={styles.next} aria-hidden="true">→</span>
              <span className={clsx(styles.node, isOn('result') && styles.lit)}>
                <Chip tone="accent" isSolid={isOn('result')}>{text.step}</Chip>
              </span>
            </span>
          </Tile>
          <div className={styles.deliverArrow}>
            <Arrow direction="up" tone={arrowTone('deliver')} isFlowing={isFlowing('deliver')} label={text.deliver} />
          </div>
          <Tile className={clsx(styles.connection, isOn('call') && styles.lit)}>
            <span className={styles.heading}>
              <IconBadge icon={KeyRound} isSmall />
              <TileTitle>{text.connection}</TileTitle>
            </span>
            <Detail>{text.connectionDetail}</Detail>
            <Detail>{text.connectionNote}</Detail>
          </Tile>
          <Tile tone="accent" className={clsx(styles.trigger, isOn('event', 'deliver') && styles.lit)}>
            <span className={styles.heading}>
              <IconBadge icon={Radio} tone="accent" isSmall isSolid={isOn('event', 'deliver')} />
              <TileTitle tone="accent">{text.trigger}</TileTitle>
            </span>
            <Detail>{text.triggerDetail}</Detail>
          </Tile>
          <div className={styles.outbound}>
            <Arrow direction="right" tone={arrowTone('call')} isFlowing={isFlowing('call')} label={text.call} />
            <Arrow direction="left" tone={arrowTone('result')} isFlowing={isFlowing('result')} label={text.result} />
          </div>
          <div className={styles.inbound}>
            <Arrow direction="left" tone={arrowTone('event')} isFlowing={isFlowing('event')} label={text.event} />
          </div>
          <Tile tone="external" className={clsx(styles.provider, isOn('call', 'result', 'event') && styles.lit)}>
            <IconBadge icon={Mail} tone="external" />
            <TileTitle tone="external">{text.provider}</TileTitle>
            <Detail>{text.providerNote}</Detail>
          </Tile>
        </div>
        <ol className={styles.phases} aria-label={text.phaseList}>
          {phaseOrder.map((key, index) => (
            <li key={key}>
              <button
                type="button"
                className={clsx(styles.phase, current === key && styles.phaseActive)}
                aria-current={current === key ? 'step' : undefined}
                onClick={() => selectPhase(index)}
                disabled={isReduced}>
                <span className={styles.phaseNumber}>{index + 1}</span>
                <span>{text.phases[key]}</span>
              </button>
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}
