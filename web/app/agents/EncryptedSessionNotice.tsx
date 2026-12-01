// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { Lock } from 'lucide-react';
import { SESSION_COPY } from './copy';
import type { EncryptedSessionValue } from './sessionModel';
import { lockedSessionValueLabel, lockedSessionValueReason } from './sessionPayloads';

/** Says which session values stay encrypted, and why each reason applies, once per distinct reason. */
export function EncryptedSessionNotice({ values }: { values: readonly EncryptedSessionValue[] }) {
  if (values.length === 0) return null;
  const reasons = new Map<string, string[]>();
  for (const value of values) {
    const reason = `${lockedSessionValueLabel(value)}. ${lockedSessionValueReason(value)}`;
    reasons.set(reason, [...(reasons.get(reason) ?? []), value.name]);
  }
  return (
    <div className="ses-missing" data-kind="encrypted" role="status">
      <b><Lock aria-hidden="true" size={16} />{SESSION_COPY.encryptedHeading(values.length)}</b>
      <ul>
        {[...reasons.entries()].map(([reason, names]) => (
          <li key={reason} title={names.join(', ')}>{reason}</li>
        ))}
      </ul>
    </div>
  );
}
