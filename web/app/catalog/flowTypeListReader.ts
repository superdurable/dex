// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { readResponseJSON } from '@/lib/http';
import type { FlowDefinitionTypeList } from '@/lib/types';
import { webURL } from '@/lib/basePath';

/** One settled read of the Flow type list. */
export type FlowTypeListReadResult = { list: FlowDefinitionTypeList } | { error: unknown };

/**
 * Reads GET /api/flow-definition-types for the whole app, one read at a time.
 *
 * A read requested while another is in flight runs once that read settles, so it starts after the request.
 * Any number of such requests make one more read, and results arrive in the order the reads started.
 */
export class FlowTypeListReader {
  private inFlight: AbortController | null = null;
  private isReadQueued = false;
  private isStopped = false;

  constructor(private readonly applyResult: (result: FlowTypeListReadResult) => void) {}

  /** Reads the list now, or once the read in flight settles. */
  requestRead() {
    if (this.isStopped) return;
    if (this.inFlight) {
      this.isReadQueued = true;
      return;
    }
    const controller = new AbortController();
    this.inFlight = controller;
    void fetch(webURL('/api/flow-definition-types'), { cache: 'no-store', signal: controller.signal })
      .then((response) => readResponseJSON<FlowDefinitionTypeList>(response))
      .then((list): FlowTypeListReadResult => ({ list }), (error: unknown): FlowTypeListReadResult => ({ error }))
      .then((result) => this.settle(result));
  }

  /** Aborts the read in flight and drops a queued one; later requests do nothing. */
  stop() {
    this.isStopped = true;
    this.isReadQueued = false;
    this.inFlight?.abort();
    this.inFlight = null;
  }

  private settle(result: FlowTypeListReadResult) {
    if (this.isStopped) return;
    this.inFlight = null;
    this.applyResult(result);
    if (!this.isReadQueued) return;
    this.isReadQueued = false;
    this.requestRead();
  }
}
