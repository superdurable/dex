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
import useBrokenLinks from '@docusaurus/useBrokenLinks';

/**
 * Keeps the anchors of sections that moved to other pages, so links in released pages still resolve.
 * movedSectionAnchors.mjs then sends each one to the section's new page.
 */
export default function KeptSectionAnchors({ids}: {ids: string[]}): ReactNode {
  const brokenLinks = useBrokenLinks();
  for (const id of ids) brokenLinks.collectAnchor(id);
  return <>{ids.map((id) => <span key={id} id={id} />)}</>;
}
