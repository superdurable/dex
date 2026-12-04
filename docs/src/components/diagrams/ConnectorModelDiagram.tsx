/*
 * Copyright (c) 2026 Super Durable, Inc.
 *
 * Licensed under the Super Durable Source License 1.0.
 * You may not use this file except in compliance with the License.
 * See the LICENSE file in the repository root.
 *
 * SPDX-License-Identifier: LicenseRef-Super-Durable-1.0
 */

import React, {type ReactNode} from 'react';
import clsx from 'clsx';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import {AppWindow, KeyRound, Mail, Plug, Radio, Workflow} from 'lucide-react';

import {Arrow, Chip, Detail, Eyebrow, IconBadge, Tile, TileTitle} from '../conceptDiagram/ConceptDiagram';
import AnimatedConceptFigure from './AnimatedConceptFigure';
import {useStagePlayer} from './useStagePlayer';
import styles from './ConnectorModelDiagram.module.css';

type PhaseKey = 'step' | 'call' | 'result' | 'event' | 'deliver';
const phaseOrder: PhaseKey[] = ['step', 'call', 'result', 'event', 'deliver'];
const PHASE_DURATIONS_MS = [2000, 2300, 2100, 2200, 2300];

const copy = {
  en: {
    app: 'Your application',
    flow: 'Flow',
    step: 'Step',
    connectorStep: 'Send email',
    connectorStepNote: 'Connector Step · "mail"',
    connection: 'Connection "mail"',
    connectionDetail: 'Credentials, used at call time',
    connectionNote: 'Kept out of Flow data',
    trigger: 'Trigger',
    triggerDetail: 'Event ID · durable inbox',
    provider: 'Email service',
    providerNote: 'External provider',
    call: 'send · idempotency key',
    result: 'result · receipt',
    event: 'reply received',
    deliver: 'start Flow / RPC',
    phases: {
      step: 'A Step runs.',
      call: 'The Connector Step calls the provider.',
      result: 'The result selects a branch; your wiring picks its Step.',
      event: 'The Trigger records a provider event in its inbox.',
      deliver: 'The Trigger starts a Flow or calls its RPC.',
    },
  },
  'zh-Hans': {
    app: '你的应用',
    flow: 'Flow',
    step: 'Step',
    connectorStep: '发送邮件',
    connectorStepNote: 'Connector Step · "mail"',
    connection: '连接 "mail"',
    connectionDetail: '凭证，调用时才取用',
    connectionNote: '不进入 Flow 数据',
    trigger: 'Trigger',
    triggerDetail: '事件 ID · 持久 inbox',
    provider: '邮件服务',
    providerNote: '外部服务商',
    call: '发送 · 幂等 key',
    result: '结果 · 回执',
    event: '收到回复',
    deliver: '启动 Flow / RPC',
    phases: {
      step: '一个 Step 运行。',
      call: 'Connector Step 调用服务商。',
      result: '结果选出分支，你的连线决定它走向哪个 Step。',
      event: 'Trigger 把服务商事件记录到它的 inbox。',
      deliver: 'Trigger 启动 Flow 或调用它的 RPC。',
    },
  },
};

/**
 * Shows a Connector working in both directions: a Connector Step in the Flow calls the provider,
 * and a provider event reaches a Trigger that starts a Flow or calls its RPC.
 * The still picture shows every part and path at once.
 */
export default function ConnectorModelDiagram({markdownDescription}: {markdownDescription: string}): ReactNode {
  const {i18n} = useDocusaurusContext();
  const text = i18n.currentLocale === 'zh-Hans' ? copy['zh-Hans'] : copy.en;
  const player = useStagePlayer({stageDurationsMs: PHASE_DURATIONS_MS, stillStage: 0});
  const current = player.isStill ? undefined : phaseOrder[player.stage];
  const isOn = (...keys: PhaseKey[]): boolean => current === undefined || keys.includes(current);
  /** A ring marks the tiles of the current stage; the still picture has none. */
  const isRinged = (...keys: PhaseKey[]): boolean => current !== undefined && keys.includes(current);
  const arrowTone = (...keys: PhaseKey[]): 'accent' | 'neutral' => (isOn(...keys) ? 'accent' : 'neutral');
  return (
    <AnimatedConceptFigure label={markdownDescription} player={player} stages={phaseOrder.map((key) => text.phases[key])}>
      <div className={styles.layout} aria-hidden="true">
        <div className={styles.appGroup} />
        <span className={styles.appLabel}>
          <Eyebrow icon={AppWindow}>{text.app}</Eyebrow>
        </span>
        <Tile tone="accent" className={clsx(styles.flow, isRinged('deliver') && styles.lit)}>
          <Eyebrow icon={Workflow}>{text.flow}</Eyebrow>
          <span className={styles.steps}>
            <span className={styles.node}>
              <Chip tone="accent" isSolid={isOn('step')}>{text.step}</Chip>
            </span>
            <span className={styles.next}>→</span>
            <span className={styles.node}>
              <Chip tone="accent" isSolid={isOn('call')} icon={Plug}>{text.connectorStep}</Chip>
              <span className={styles.nodeNote}>{text.connectorStepNote}</span>
            </span>
            <span className={styles.next}>→</span>
            <span className={styles.node}>
              <Chip tone="accent" isSolid={isOn('result')}>{text.step}</Chip>
            </span>
          </span>
        </Tile>
        <div className={styles.deliverArrow}>
          <Arrow direction="up" tone={arrowTone('deliver')} isFlowing={isRinged('deliver')} label={text.deliver} />
        </div>
        <Tile className={clsx(styles.connection, !isOn('call') && styles.dim, isRinged('call') && styles.lit)}>
          <span className={styles.heading}>
            <IconBadge icon={KeyRound} isSmall />
            <TileTitle>{text.connection}</TileTitle>
          </span>
          <Detail>{text.connectionDetail}</Detail>
          <Detail>{text.connectionNote}</Detail>
        </Tile>
        <Tile tone="accent" className={clsx(styles.trigger, isRinged('event', 'deliver') && styles.lit)}>
          <span className={styles.heading}>
            <IconBadge icon={Radio} tone="accent" isSmall isSolid={isOn('event', 'deliver')} />
            <TileTitle tone="accent">{text.trigger}</TileTitle>
          </span>
          <Detail>{text.triggerDetail}</Detail>
        </Tile>
        <div className={styles.outbound}>
          <Arrow direction="right" tone={arrowTone('call')} isFlowing={isRinged('call')} label={text.call} />
          <Arrow direction="left" tone={arrowTone('result')} isFlowing={isRinged('result')} label={text.result} />
        </div>
        <div className={styles.inbound}>
          <Arrow direction="left" tone={arrowTone('event')} isFlowing={isRinged('event')} label={text.event} />
        </div>
        <Tile tone="external" className={clsx(styles.provider, isRinged('call', 'result', 'event') && styles.lit)}>
          <IconBadge icon={Mail} tone="external" />
          <TileTitle tone="external">{text.provider}</TileTitle>
          <Detail>{text.providerNote}</Detail>
        </Tile>
      </div>
    </AnimatedConceptFigure>
  );
}
