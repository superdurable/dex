/*
 * Copyright (c) 2026 Super Durable, Inc.
 *
 * Licensed under the Super Durable Source License 1.0.
 * You may not use this file except in compliance with the License.
 * See the LICENSE file in the repository root.
 *
 * SPDX-License-Identifier: LicenseRef-Super-Durable-1.0
 */

import React, {type ReactNode, useEffect, useRef, useState} from 'react';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import {Check, Copy, MessageSquare} from 'lucide-react';

const copy = {
  en: {
    block: 'Prompt for your coding agent',
    copy: 'Copy prompt',
    copied: 'Copied',
    chatGpt: 'Open in ChatGPT',
    claude: 'Open in Claude',
  },
  'zh-Hans': {
    block: '给你的 AI 编程 Agent 的提示词',
    copy: '复制提示词',
    copied: '已复制',
    chatGpt: '在 ChatGPT 中打开',
    claude: '在 Claude 中打开',
  },
};

/**
 * A dark prompt block with a copy button, then two shortcuts that open the same prompt in a chat assistant.
 * The shortcut links carry a generic chat icon, because a wrong brand logo is worse than none.
 */
export default function AgentPromptBlock({prompt}: {prompt: string}): ReactNode {
  const {i18n} = useDocusaurusContext();
  const text = i18n.currentLocale === 'zh-Hans' ? copy['zh-Hans'] : copy.en;
  const [copied, setCopied] = useState(false);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(resetTimer.current), []);
  const copyPrompt = async () => {
    try {
      await navigator.clipboard.writeText(prompt);
      setCopied(true);
      clearTimeout(resetTimer.current);
      resetTimer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard access can be denied; the prompt stays selectable.
    }
  };
  const query = encodeURIComponent(prompt);
  return (
    <div className="agent-prompt-block">
      <div className="agent-prompt-block__terminal" role="group" aria-label={text.block}>
        <pre className="agent-prompt-block__text">{prompt}</pre>
        <button type="button" className="agent-prompt-block__copy" aria-label={copied ? text.copied : text.copy} onClick={copyPrompt}>
          {copied ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
          <span className="agent-prompt-block__copied" role="status">{copied ? text.copied : ''}</span>
        </button>
      </div>
      <div className="agent-prompt-block__shortcuts">
        <a className="agent-prompt-block__shortcut" href={`https://chatgpt.com/?q=${query}`} target="_blank" rel="noopener noreferrer">
          <MessageSquare size={16} aria-hidden="true" />
          {text.chatGpt}
        </a>
        <a className="agent-prompt-block__shortcut" href={`https://claude.ai/new?q=${query}`} target="_blank" rel="noopener noreferrer">
          <MessageSquare size={16} aria-hidden="true" />
          {text.claude}
        </a>
      </div>
    </div>
  );
}
