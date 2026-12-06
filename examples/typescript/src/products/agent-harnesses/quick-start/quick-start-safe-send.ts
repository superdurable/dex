/*
 * Copyright (c) 2022-2026 Super Durable, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
// Retries a session message send with best-effort duplicate detection.

import { DexServiceError, type Client } from "@superdurable/dex";
import {
  readAgentSnapshot,
  sendAgentUserMessage,
  type AgentFrameworkRunner,
  type AgentSessionFlow,
  type AgentSnapshot,
  type DeferredToolOutcome,
} from "@superdurable/dex-agents";

// gRPC codes UNAVAILABLE and DEADLINE_EXCEEDED: the send may or may not have arrived.
const UNCERTAIN_CODES: readonly number[] = [14, 4];

export interface MessageSessions {
  getAgentSnapshot(sessionId: string): Promise<AgentSnapshot>;
  sendUserMessage(sessionId: string, text: string): Promise<boolean>;
  deleteQueuedMessage(sessionId: string, messageId: string): Promise<boolean>;
}

export function messageSessions(
  client: Client,
  flow: AgentSessionFlow<AgentFrameworkRunner<DeferredToolOutcome>>,
): MessageSessions {
  return {
    getAgentSnapshot: (sessionId) => readAgentSnapshot(client, flow, sessionId),
    sendUserMessage: (sessionId, text) => sendAgentUserMessage(client, flow, sessionId, { text }),
    deleteQueuedMessage: (sessionId, messageId) =>
      client.invokeRPC(flow.deleteQueuedMessage, sessionId, { messageId }),
  };
}

/**
 * Retries an uncertain send using recent and queued messages to count exact text matches.
 * A higher count before a retry ends the retry loop. Cleanup attempts to delete
 * visible excess copies that are still queued. A late send can commit after a
 * snapshot, a turn can take a copy before cleanup, and identical messages from
 * separate sends can be mistaken for duplicates.
 *
 * Throws on rejection, a failed delete, or an RPC error outside the retry policy.
 * The final uncertain send may still commit when retries run out.
 */
export async function sendUserMessageOnce(
  sessions: MessageSessions,
  sessionId: string,
  text: string,
  { attempts = 5, retryDelayMs = 1_000 }: { attempts?: number; retryDelayMs?: number } = {},
): Promise<void> {
  const copiesBefore = countCopies(await sessions.getAgentSnapshot(sessionId), text);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      if (!(await sessions.sendUserMessage(sessionId, text))) {
        throw new Error("The session rejected the user message.");
      }
      break;
    } catch (error) {
      const isUncertain = error instanceof DexServiceError && UNCERTAIN_CODES.includes(error.code);
      if (!isUncertain || attempt === attempts) {
        throw error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    if (countCopies(await sessions.getAgentSnapshot(sessionId), text) > copiesBefore) {
      break;
    }
  }
  await deleteExtraCopies(sessions, sessionId, text, copiesBefore + 1);
}

async function deleteExtraCopies(
  sessions: MessageSessions,
  sessionId: string,
  text: string,
  wanted: number,
): Promise<void> {
  const snapshot = await sessions.getAgentSnapshot(sessionId);
  const extra = countCopies(snapshot, text) - wanted;
  if (extra <= 0) {
    return;
  }
  const queued = (snapshot.queuedMessages ?? []).filter((item) => item.message.text === text);
  for (const item of queued.slice(Math.max(0, queued.length - extra)).reverse()) {
    if (!(await sessions.deleteQueuedMessage(sessionId, item.messageId))) {
      throw new Error("An extra copy was no longer queued when deletion ran.");
    }
  }
}

function countCopies(snapshot: AgentSnapshot, text: string): number {
  const delivered = snapshot.messages.filter((message) => message.role === "user" && message.text === text).length;
  const queued = (snapshot.queuedMessages ?? []).filter((item) => item.message.text === text).length;
  return delivered + queued;
}
