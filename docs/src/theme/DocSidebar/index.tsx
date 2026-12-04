/*
 * Copyright (c) 2026 Super Durable, Inc.
 *
 * Licensed under the Super Durable Source License 1.0.
 * You may not use this file except in compliance with the License.
 * See the LICENSE file in the repository root.
 *
 * SPDX-License-Identifier: LicenseRef-Super-Durable-1.0
 */

import React, {type ReactNode, useEffect, useLayoutEffect} from 'react';
import DocSidebar from '@theme-original/DocSidebar';
import ExecutionEnvironment from '@docusaurus/ExecutionEnvironment';
import {useWindowSize} from '@docusaurus/theme-common';
import type {Props} from '@theme/DocSidebar';
import {useSharedDocsSidebar} from '@site/src/components/sharedDocsSidebar';

const desktopSidebarScrollerSelector = '.theme-doc-sidebar-container nav.menu';

// Survives the remount that happens when a link crosses into another docs instance.
let desktopSidebarScrollTop = 0;
// The first desktop sidebar of a visit reveals the current page instead of restoring scroll.
let hasDesktopSidebarMounted = false;

const useIsomorphicLayoutEffect = ExecutionEnvironment.canUseDOM ? useLayoutEffect : useEffect;

// On the first page of a visit, bring the current page's link into view.
function revealActiveSidebarLink(scroller: HTMLElement): void {
  const activeLink = scroller.querySelector<HTMLElement>('a[aria-current="page"]');
  // The reader already scrolled the sidebar.
  if (!activeLink || scroller.scrollTop !== 0) {
    return;
  }
  const scrollerBox = scroller.getBoundingClientRect();
  const linkBox = activeLink.getBoundingClientRect();
  if (linkBox.top < scrollerBox.top || linkBox.bottom > scrollerBox.bottom) {
    scroller.scrollTop += linkBox.top - scrollerBox.top - scrollerBox.height / 3;
  }
}

function useKeepDesktopSidebarScroll(): void {
  // Docusaurus swaps the desktop and mobile sidebars at the breakpoint, so rerun for a new scroller.
  const windowSize = useWindowSize();
  useIsomorphicLayoutEffect(() => {
    // The first client render reports "ssr" even on a phone; wait for the real breakpoint.
    const scroller = windowSize === 'desktop'
      ? document.querySelector<HTMLElement>(desktopSidebarScrollerSelector)
      : null;
    if (!scroller) {
      return undefined;
    }
    const rememberScroll = () => {
      desktopSidebarScrollTop = scroller.scrollTop;
    };
    if (hasDesktopSidebarMounted) {
      scroller.scrollTop = desktopSidebarScrollTop;
    } else {
      hasDesktopSidebarMounted = true;
      revealActiveSidebarLink(scroller);
    }
    scroller.addEventListener('scroll', rememberScroll, {passive: true});
    return () => scroller.removeEventListener('scroll', rememberScroll);
  }, [windowSize]);
}

/** Shows the same docs sidebar on every docs instance, including the Developer Reference. */
export default function SharedDocSidebar(props: Props): ReactNode {
  const sidebar = useSharedDocsSidebar();
  useKeepDesktopSidebarScroll();
  return <DocSidebar {...props} sidebar={sidebar} />;
}
