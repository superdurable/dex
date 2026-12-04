/*
 * Copyright (c) 2026 Super Durable, Inc.
 *
 * Licensed under the Super Durable Source License 1.0.
 * You may not use this file except in compliance with the License.
 * See the LICENSE file in the repository root.
 *
 * SPDX-License-Identifier: LicenseRef-Super-Durable-1.0
 */

import {type RefObject, useEffect, useState} from 'react';

/** True when the reader asked the system for reduced motion. Server rendering assumes motion is allowed. */
export function usePrefersReducedMotion(): boolean {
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

/** True while any part of the element is in the viewport, so loops stop off-screen. */
export function useIsOnScreen(ref: RefObject<HTMLElement | null>): boolean {
  const [isOnScreen, setIsOnScreen] = useState(false);
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined' || !ref.current) {
      setIsOnScreen(true);
      return undefined;
    }
    const observer = new IntersectionObserver(
      // The last entry is the newest state; a tall figure in a short viewport never reaches a ratio threshold.
      (entries) => setIsOnScreen(entries[entries.length - 1]?.isIntersecting ?? false),
      {threshold: 0},
    );
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [ref]);
  return isOnScreen;
}
