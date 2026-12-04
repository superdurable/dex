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
import Link from '@docusaurus/Link';
import useBrokenLinks from '@docusaurus/useBrokenLinks';
import {keptSectionAnchors} from '@site/src/movedSectionAnchors.mjs';

/**
 * Keeps the anchors of sections that moved off this page, each on a link to the section's new home.
 * Released pages still link these anchors; movedSectionAnchors.mjs forwards them when JavaScript runs.
 */
export default function KeptSectionAnchors({page}: {page: keyof typeof keptSectionAnchors}): ReactNode {
  const brokenLinks = useBrokenLinks();
  const {sections, titles} = keptSectionAnchors[page];
  const ids = Object.keys(sections);
  for (const id of ids) brokenLinks.collectAnchor(id);
  return (
    <details className="kept-section-anchors">
      <summary>Sections that moved to other pages</summary>
      <ul>
        {ids.map((id) => {
          const moved = sections[id];
          return (
            <li key={id} id={id}>
              <Link to={`${moved.page}${moved.anchor ? `#${moved.anchor}` : ''}`}>{titles[id] ?? id}</Link>
            </li>
          );
        })}
      </ul>
    </details>
  );
}
