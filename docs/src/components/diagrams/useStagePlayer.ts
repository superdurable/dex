/*
 * Copyright (c) 2026 Super Durable, Inc.
 *
 * Licensed under the Super Durable Source License 1.0.
 * You may not use this file except in compliance with the License.
 * See the LICENSE file in the repository root.
 *
 * SPDX-License-Identifier: LicenseRef-Super-Durable-1.0
 */

import {type RefObject, useCallback, useEffect, useRef, useState} from 'react';

import {useIsOnScreen, usePrefersReducedMotion} from './useConceptDiagramMotion';

export type StagePlayerOptions = {
  /** How long each stage shows, in milliseconds. Its length is the stage count. */
  stageDurationsMs: readonly number[];
  /** The stage drawn before playback starts, without JavaScript, and under reduced motion. */
  stillStage: number;
  /** Changing this value, such as a scenario name, restarts playback at the first stage. */
  restartKey?: string;
};

export type StagePlayer = {
  /** Attach to the figure, so playback starts when it scrolls into view and stops off-screen. */
  figureRef: RefObject<HTMLElement | null>;
  stage: number;
  stageCount: number;
  /** True while the complete still picture shows: before playback starts, or under reduced motion. */
  isStill: boolean;
  /**
   * True only while stages advance: started, on screen, not paused, and motion allowed.
   * When false, the figure also freezes every CSS animation inside the diagram.
   */
  isAnimating: boolean;
  isReduced: boolean;
  isPaused: boolean;
  togglePause: () => void;
  /** Shows one stage and pauses there. */
  selectStage: (stage: number) => void;
};

/** Steps through a diagram's stages in a loop while it is on screen and motion is allowed. */
export function useStagePlayer({stageDurationsMs, stillStage, restartKey}: StagePlayerOptions): StagePlayer {
  const figureRef = useRef<HTMLElement>(null);
  const isReduced = usePrefersReducedMotion();
  const isOnScreen = useIsOnScreen(figureRef);
  const [stage, setStage] = useState(stillStage);
  const [hasStarted, setHasStarted] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const stageCount = stageDurationsMs.length;

  useEffect(() => {
    if (isReduced) {
      setHasStarted(false);
      setIsPaused(false);
      setStage(stillStage);
    } else if (isOnScreen && !hasStarted) {
      setHasStarted(true);
      setStage(0);
    }
  }, [isReduced, isOnScreen, hasStarted, stillStage]);

  useEffect(() => {
    if (!isReduced && hasStarted) setStage(0);
    // Only a new restartKey restarts playback.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restartKey]);

  const isAnimating = hasStarted && !isReduced && isOnScreen && !isPaused;
  useEffect(() => {
    if (!isAnimating) return undefined;
    const timer = window.setTimeout(
      () => setStage((current) => (current + 1) % stageCount),
      stageDurationsMs[stage] ?? stageDurationsMs[0],
    );
    return () => window.clearTimeout(timer);
  }, [isAnimating, stage, stageCount, stageDurationsMs]);

  const togglePause = useCallback(() => setIsPaused((paused) => !paused), []);
  const selectStage = useCallback((next: number) => {
    setHasStarted(true);
    setIsPaused(true);
    setStage(next);
  }, []);

  return {
    figureRef,
    stage,
    stageCount,
    isStill: isReduced || !hasStarted,
    isAnimating,
    isReduced,
    isPaused,
    togglePause,
    selectStage,
  };
}
