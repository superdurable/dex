// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { BlockedReason } from './WorkingAsChoice';
import { useEffect, useRef, useState } from 'react';
import { Settings2, ShieldAlert } from 'lucide-react';
import { SESSION_COPY } from './copy';
import { parseSessionSettings, updateSessionSettings, type SessionRouteContext } from './sessionRequests';
import { sessionReadSequence } from './useAgentSession';

/** Settings as the editor shows them: indented JSON, or empty when the session has none. */
export function sessionSettingsText(settings: Record<string, unknown> | null): string {
  return settings === null ? '' : JSON.stringify(settings, null, 2);
}

/** One line naming the settings, such as "model: gpt-5-mini · 2 more". */
export function sessionSettingsSummary(settings: Record<string, unknown> | null): string {
  const keys = settings === null ? [] : Object.keys(settings);
  if (keys.length === 0) return SESSION_COPY.settingsNone;
  const model = settings?.model;
  if (typeof model === 'string') {
    return keys.length === 1 ? `model: ${model}` : `model: ${model} · ${keys.length - 1} more`;
  }
  return keys.join(', ');
}

/** Whether two settings texts hold the same JSON, ignoring indentation and key order; blank is no settings. */
export function isSameSettingsContent(left: string, right: string): boolean {
  if (left === right) return true;
  const leftContent = canonicalSettingsText(left);
  return leftContent !== null && leftContent === canonicalSettingsText(right);
}

function canonicalSettingsText(text: string): string | null {
  if (text.trim() === '') return '';
  try {
    return JSON.stringify(sortedKeys(JSON.parse(text)));
  } catch {
    return null;
  }
}

function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (value === null || typeof value !== 'object') return value;
  const entries = Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return Object.fromEntries(entries.map(([key, entry]) => [key, sortedKeys(entry)]));
}

/** Settings a save confirmed; reads started up to afterReadSequence still show them. */
interface ConfirmedSettingsSave {
  afterReadSequence: number;
  settings: Record<string, unknown>;
}

/** The SessionSettings Attribute as editable JSON, saved through update_session_settings. */
export function SessionSettingsPanel({
  settings,
  settingsReadSequence,
  routeContext,
  blockedReason,
  readOnlyReason = null,
  isStoredEncrypted = false,
  isBlockedReasonShownAbove = false,
  onSaved,
}: {
  settings: Record<string, unknown> | null;
  /** The readSequence of the session read that settings came from. */
  settingsReadSequence: number;
  routeContext: SessionRouteContext;
  /** Why saving cannot run now, such as a closed session; null when it can. */
  blockedReason: string | null;
  /** Why these settings cannot be edited at all, such as locked ones; null when they can. */
  readOnlyReason?: string | null;
  /** True when the stored settings were decrypted; saving them then needs the codec endpoint. */
  isStoredEncrypted?: boolean;
  /** True when the tab already shows blockedReason at its top, as the Working as hint. */
  isBlockedReasonShownAbove?: boolean;
  onSaved: () => void;
}) {
  const [confirmedSave, setConfirmedSave] = useState<ConfirmedSettingsSave | null>(null);
  // A read started after the save confirmed is authoritative, even when it returns the old settings.
  const isConfirmedSaveShown = confirmedSave !== null && settingsReadSequence <= confirmedSave.afterReadSequence;
  const shownSettings = isConfirmedSaveShown ? confirmedSave.settings : settings;
  const stored = sessionSettingsText(shownSettings);
  useEffect(() => {
    if (confirmedSave !== null && !isConfirmedSaveShown) setConfirmedSave(null);
  }, [confirmedSave, isConfirmedSaveShown]);
  const [draft, setDraft] = useState(stored);
  /** The stored text the draft started from. */
  const [editBase, setEditBase] = useState(stored);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ tone: 'note' | 'error'; text: string } | null>(null);
  const isMounted = useRef(true);
  useEffect(() => {
    isMounted.current = true;
    return () => { isMounted.current = false; };
  }, []);

  // A reload that brings new settings replaces an unedited draft; an edited one keeps the edit.
  useEffect(() => {
    if (isSameSettingsContent(stored, editBase)) return;
    if (isSameSettingsContent(draft, editBase) || isSameSettingsContent(draft, stored)) {
      setDraft(stored);
      setEditBase(stored);
    }
  }, [stored, editBase, draft]);

  // Drafts exist only while the settings are editable; read-only settings show what is stored.
  const isReadOnly = readOnlyReason !== null;
  useEffect(() => {
    if (!isReadOnly) return;
    setDraft(stored);
    setEditBase(stored);
  }, [isReadOnly, stored]);
  const shownText = isReadOnly ? stored : draft;

  const isEdited = !isReadOnly && !isSameSettingsContent(draft, stored);
  const hasStoredChangedUnderEdit = isEdited && !isSameSettingsContent(editBase, stored);
  const save = async () => {
    // The button state can be stale or bypassed, so the save itself refuses.
    if (readOnlyReason !== null || blockedReason !== null) return;
    // Encrypted settings are never saved back in plaintext, as Dex Web refuses for an encrypted Attribute.
    if (isStoredEncrypted && routeContext.codec === null) {
      setMessage({ tone: 'error', text: SESSION_COPY.settingsNeedCodec });
      return;
    }
    const parsed = parseSessionSettings(draft, true);
    if (!parsed.ok) {
      setMessage({ tone: 'error', text: parsed.message });
      return;
    }
    setSaving(true);
    setMessage(null);
    try {
      const outcome = await updateSessionSettings(routeContext, parsed.value);
      if (!isMounted.current) return;
      if (outcome.kind === 'done') {
        // Shown indented, as a read shows them, so the draft reads as unedited.
        const saved = sessionSettingsText(parsed.value);
        setConfirmedSave({ afterReadSequence: sessionReadSequence(), settings: parsed.value });
        setDraft(saved);
        setEditBase(saved);
        setMessage({ tone: 'note', text: SESSION_COPY.settingsSaved });
        onSaved();
      } else if (outcome.kind === 'unconfirmed') {
        // The draft stays, and the reload shows what is stored.
        setMessage({ tone: 'error', text: outcome.message });
        onSaved();
      } else if (outcome.kind !== 'already_handled') {
        setMessage({ tone: 'error', text: outcome.message });
      }
    } finally {
      if (isMounted.current) setSaving(false);
    }
  };

  return (
    <details className="ses-settings">
      <summary>
        <Settings2 aria-hidden="true" size={14} strokeWidth={2} />
        <span className="ses-settings-title">{SESSION_COPY.settingsHeading}</span>
        <span className="ses-settings-summary">{sessionSettingsSummary(shownSettings)}</span>
      </summary>
      <form
        className="ses-settings-body"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <p className="ses-settings-warning">
          <ShieldAlert aria-hidden="true" size={14} />
          <span>{SESSION_COPY.settingsNoSecrets}</span>
        </p>
        <textarea
          aria-label={SESSION_COPY.settingsLabel}
          className="ses-settings-json"
          disabled={saving}
          readOnly={readOnlyReason !== null}
          placeholder="{}"
          rows={Math.min(14, Math.max(4, shownText.split('\n').length + 1))}
          spellCheck={false}
          value={shownText}
          onChange={(event) => {
            setDraft(event.target.value);
            setMessage(null);
          }}
        />
        <p className="agc-note">{SESSION_COPY.settingsReplace} {SESSION_COPY.settingsNextTurn}</p>
        {hasStoredChangedUnderEdit && <p className="agc-blocked">{SESSION_COPY.settingsChangedElsewhere}</p>}
        {readOnlyReason !== null && <p className="agc-note" data-testid="settings-read-only">{readOnlyReason}</p>}
        {readOnlyReason === null && blockedReason !== null && !isBlockedReasonShownAbove && (
          <BlockedReason reason={blockedReason} />
        )}
        {readOnlyReason === null && <div className="ses-settings-buttons">
          <button
            className="agc-secondary"
            disabled={saving || !isEdited}
            onClick={() => {
              setDraft(stored);
              setEditBase(stored);
              setMessage(null);
            }}
            type="button"
          >
            {SESSION_COPY.settingsReset}
          </button>
          <button className="agc-primary" disabled={saving || blockedReason !== null || !isEdited} type="submit">
            {saving ? SESSION_COPY.settingsSaving : SESSION_COPY.settingsSave}
          </button>
        </div>}
        {message && <p className={message.tone === 'error' ? 'agc-error' : 'agc-note'} role="status">{message.text}</p>}
      </form>
    </details>
  );
}
