// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { useCallback, useEffect, useRef, useState } from 'react';
import { webURL } from '@/lib/basePath';
import { shareInFlightRead } from '@/lib/inFlightReads';

export type ServerReachability = 'checking' | 'reachable' | 'unreachable';

/** The latest readiness answer, with the detail a tooltip names. */
export interface ServerReachabilityStatus {
  state: ServerReachability;
  /** The last failure's message, while the Dex Server is unreachable. */
  lastError?: string;
  /** When the readiness probe last succeeded, in milliseconds since the epoch. */
  lastReachableAt?: number;
}

const RECHECK_MILLISECONDS = 30_000;
const PROBE_TIMEOUT_MILLISECONDS = 10_000;

/** Reads the error message of a failed probe response, or its HTTP status. */
async function probeErrorOf(response: Response): Promise<string> {
  try {
    const body = await response.json() as { error?: unknown };
    if (typeof body.error === 'string' && body.error) return body.error;
  } catch {
    // A body that is not JSON falls back to the HTTP status.
  }
  return `HTTP ${response.status}`;
}

/** One readiness probe's answer; a failed probe carries its error instead of rejecting. */
type ReadinessAnswer = { isReady: true } | { isReady: false; error: string };

async function probeReadinessOnce(signal: AbortSignal): Promise<ReadinessAnswer> {
  try {
    const response = await fetch(webURL('/readyz'), { cache: 'no-store', signal });
    if (response.ok) return { isReady: true };
    return { isReady: false, error: await probeErrorOf(response) };
  } catch (probeError) {
    return { isReady: false, error: probeError instanceof Error ? probeError.message : 'The readiness probe failed' };
  }
}

/** Probes readiness; a probe that hangs, in the request or its body, fails after PROBE_TIMEOUT_MILLISECONDS. */
async function probeReadiness(): Promise<ReadinessAnswer> {
  const controller = new AbortController();
  let timer = 0;
  // The race settles the shared probe even when a hung body ignores the abort.
  const timedOut = new Promise<ReadinessAnswer>((resolve) => {
    timer = window.setTimeout(() => {
      resolve({ isReady: false, error: 'The readiness probe timed out' });
      controller.abort();
    }, PROBE_TIMEOUT_MILLISECONDS);
  });
  try {
    return await Promise.race([probeReadinessOnce(controller.signal), timedOut]);
  } finally {
    window.clearTimeout(timer);
  }
}

/** Asks the readiness probe whether Dex Web reaches the Dex Server, now, every 30 s, and after each route change. */
export function useServerReachability(pathname: string): ServerReachabilityStatus {
  const [status, setStatus] = useState<ServerReachabilityStatus>({ state: 'checking' });
  const isMounted = useRef(false);
  const check = useCallback(() => {
    // Checks that overlap, such as a route change during the timer's probe, share one probe.
    void shareInFlightRead('/readyz', probeReadiness).then((answer) => {
      if (!isMounted.current) return;
      if (answer.isReady) {
        setStatus({ state: 'reachable', lastReachableAt: Date.now() });
        return;
      }
      setStatus((current) => ({ state: 'unreachable', lastError: answer.error, lastReachableAt: current.lastReachableAt }));
    });
  }, []);
  useEffect(() => {
    isMounted.current = true;
    const timer = window.setInterval(check, RECHECK_MILLISECONDS);
    return () => {
      isMounted.current = false;
      window.clearInterval(timer);
    };
  }, [check]);
  // A route change checks again at once, so the dot recovers on navigation without waiting for the timer.
  useEffect(check, [check, pathname]);
  return status;
}
