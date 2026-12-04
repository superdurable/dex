// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Super Durable Source License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Super-Durable-1.0

import React, {useEffect, useRef, useState, type ReactNode} from 'react';
import {translate} from '@docusaurus/Translate';

import {useHorizontalOverflow} from './useHorizontalOverflow';

/** The table's caption, or else the nearest heading before the table, so each scroll region has its own name. */
function tableName(frame: HTMLElement): string | undefined {
  const caption = frame.querySelector('caption')?.textContent?.trim();
  if (caption) return caption;
  for (let node = frame.previousElementSibling; node; node = node.previousElementSibling) {
    if (/^H[2-6]$/.test(node.tagName)) return node.textContent?.replace(/[#​]/g, '').trim() || undefined;
  }
  return undefined;
}

/** Frames a docs table and scrolls it sideways when it is wider than the text column. */
export default function DocsTableScroll({children}: {children: ReactNode}): ReactNode {
  const frameRef = useRef<HTMLDivElement>(null);
  const isOverflowing = useHorizontalOverflow(frameRef);
  const [name, setName] = useState<string>();
  useEffect(() => {
    if (frameRef.current) setName(tableName(frameRef.current));
  }, []);
  const label = translate({
    id: 'docs.table.scrollRegion',
    message: 'Table',
    description: 'The accessible name of the box that frames a docs table and scrolls it sideways',
  });
  // Only a table that overflows is a focusable region, so keyboard users can scroll it.
  return (
    <div
      ref={frameRef}
      className="docs-table-scroll"
      role={isOverflowing ? 'region' : undefined}
      tabIndex={isOverflowing ? 0 : undefined}
      aria-label={isOverflowing ? (name ? `${label}: ${name}` : label) : undefined}>
      {children}
    </div>
  );
}
