// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { StageBox } from './StageBox'

describe('StageBox', () => {
  it.each([
    [0, '0 steps'],
    [1, '1 step'],
    [2, '2 steps'],
  ])('labels a stage with %i Steps as "%s"', (stepCount, label) => {
    const markup = renderToStaticMarkup(
      <StageBox
        box={{
          id: 'stage:review',
          x: 0,
          y: 0,
          w: 288,
          h: 98,
          kind: 'stage',
          title: 'Review',
          stage: { stepCount, tiles: [], facts: '', loops: false },
        }}
        now={false}
        onOpen={vi.fn()}
        onJump={vi.fn()}
      />,
    )

    expect(markup).toContain(`aria-label="Review, ${label}. Open the stage."`)
    expect(markup).toContain(`title="Review: ⊕ opens it to show its ${label}"`)
    expect(markup).toContain(`class="pstage-count">${label}</span>`)
  })
})
