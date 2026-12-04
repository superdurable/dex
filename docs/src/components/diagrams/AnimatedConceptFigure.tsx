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
import {Pause, Play} from 'lucide-react';

import {DiagramIcon} from '../conceptDiagram/ConceptDiagram';
import conceptStyles from '../conceptDiagram/ConceptDiagram.module.css';
import {useHorizontalOverflow} from '../useHorizontalOverflow';
import type {StagePlayer} from './useStagePlayer';
import styles from './AnimatedConceptFigure.module.css';

export type DiagramScenario = {key: string; label: ReactNode};

const controlText = {
  en: {pause: 'Pause', play: 'Play', stages: 'Stages', scenarios: 'Scenario'},
  'zh-Hans': {pause: '暂停', play: '播放', stages: '阶段', scenarios: '场景'},
};

/**
 * The card of an animated concept diagram: the picture, then one row of controls and the numbered stage list.
 * The controls sit outside the role="img" picture, so keyboard and screen-reader users reach them.
 */
export default function AnimatedConceptFigure({
  label,
  player,
  stages,
  scenarios,
  selectedScenario,
  onSelectScenario,
  className,
  children,
}: {
  /** The accessible description of the picture: the page's markdownDescription. */
  label: string;
  player: StagePlayer;
  /** One short caption per stage, in playback order. */
  stages: readonly ReactNode[];
  scenarios?: readonly DiagramScenario[];
  selectedScenario?: string;
  onSelectScenario?: (key: string) => void;
  className?: string;
  children: ReactNode;
}): ReactNode {
  const {i18n} = useDocusaurusContext();
  const text = i18n.currentLocale === 'zh-Hans' ? controlText['zh-Hans'] : controlText.en;
  const {stage, isStill, isReduced, isPaused} = player;
  const isOverflowing = useHorizontalOverflow(player.figureRef);
  // A figure wider than the column is focusable, so keyboard users can scroll it.
  return (
    <figure
      ref={player.figureRef}
      tabIndex={isOverflowing ? 0 : undefined}
      className={clsx('exec-diagram', styles.figure, !player.isAnimating && styles.motionStopped, className)}>
      <div className={clsx(conceptStyles.root, styles.picture)} role="img" aria-label={label}>
        {children}
      </div>
      <figcaption className={clsx(conceptStyles.root, styles.controls)}>
        {scenarios || !isReduced ? (
          <div className={styles.bar}>
            {scenarios ? (
              <div className={styles.scenarios} role="group" aria-label={text.scenarios}>
                {scenarios.map((scenario) => (
                  <button
                    key={scenario.key}
                    type="button"
                    className={clsx(styles.scenario, scenario.key === selectedScenario && styles.scenarioSelected)}
                    aria-pressed={scenario.key === selectedScenario}
                    onClick={() => onSelectScenario?.(scenario.key)}>
                    {scenario.label}
                  </button>
                ))}
              </div>
            ) : null}
            {!isReduced ? (
              <button type="button" className={styles.toggle} onClick={player.togglePause}>
                <DiagramIcon icon={isPaused ? Play : Pause} size={13} />
                {isPaused ? text.play : text.pause}
              </button>
            ) : null}
          </div>
        ) : null}
        <ol className={styles.stages} aria-label={text.stages}>
          {stages.map((caption, index) => {
            const state = isStill ? undefined : index === stage ? styles.current : index > stage ? styles.later : undefined;
            const content = (
              <>
                <span className={styles.number}>{index + 1}</span>
                <span>{caption}</span>
              </>
            );
            return (
              <li key={index} className={clsx(styles.stage, state)} aria-current={!isStill && index === stage ? 'step' : undefined}>
                {isReduced ? (
                  <span className={styles.stageText}>{content}</span>
                ) : (
                  <button type="button" className={styles.stageButton} onClick={() => player.selectStage(index)}>
                    {content}
                  </button>
                )}
              </li>
            );
          })}
        </ol>
      </figcaption>
    </figure>
  );
}
