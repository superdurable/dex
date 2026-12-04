// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Super Durable Source License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Super-Durable-1.0

import React, {type ReactNode} from 'react';
import {translate} from '@docusaurus/Translate';

/** Frames a docs table and scrolls it sideways when it is wider than the text column. */
export default function DocsTableScroll({children}: {children: ReactNode}): ReactNode {
  const label = translate({
    id: 'docs.table.scrollRegion',
    message: 'Table',
    description: 'The accessible name of the box that frames a docs table and scrolls it sideways',
  });
  // Focusable so keyboard users can scroll a wide table.
  return (
    <div className="docs-table-scroll" role="region" tabIndex={0} aria-label={label}>
      {children}
    </div>
  );
}
