// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

// web/scripts/run-payload-encryption-e2e.sh starts both runs with a Go SDK Worker that encrypts every value.
const orderFlowId = process.env.DEX_WEB_E2E_ORDER_FLOW_ID ?? 'e2e-order';
const declinedFlowId = process.env.DEX_WEB_E2E_DECLINED_FLOW_ID ?? 'e2e-declined';
// The DemoAgent session finished two turns and waits for approval of an issue_refund call.
const sessionFlowId = process.env.DEX_WEB_E2E_SESSION_FLOW_ID ?? 'e2e-agent-session';
const screenshotDir = process.env.DEX_WEB_E2E_SCREENSHOT_DIR ?? '';

interface StoredAttribute {
  key: string;
  value: unknown;
}

async function storedAttributes(request: APIRequestContext, flowId: string): Promise<StoredAttribute[]> {
  const summary = await (await request.get(`/api/flows/summary?flowId=${encodeURIComponent(flowId)}`)).json() as { runId: string };
  const query = `flowId=${encodeURIComponent(flowId)}&runId=${encodeURIComponent(summary.runId)}`;
  const state = await (await request.get(`/api/flows/state?${query}`)).json() as { attributes: StoredAttribute[] };
  return state.attributes;
}

/** The Dex Web server marks an encrypted stored Value as {"__dexEnvelope": {encoding, payload}}. */
function envelopeOf(value: unknown): { encoding: string; payload: string } | undefined {
  return (value as { __dexEnvelope?: { encoding: string; payload: string } } | null)?.__dexEnvelope;
}

/** Loads each {"__dexBlobReference": {id, kind}} value from the blob store; other values stay as they are. */
async function loadedValues(request: APIRequestContext, flowId: string, values: unknown[]): Promise<unknown[]> {
  type Reference = { id: string; kind: string };
  const referenceOf = (value: unknown) => (value as { __dexBlobReference?: Reference } | null)?.__dexBlobReference;
  const references = values.map(referenceOf).filter((reference): reference is Reference => reference !== undefined);
  if (references.length === 0) return values;
  const response = await request.post('/api/blobs/load', { data: { flowId, values: references } });
  const loaded = (await response.json() as { values: Record<string, unknown> }).values;
  return values.map((value) => {
    const reference = referenceOf(value);
    return reference ? loaded[`${reference.kind}:${reference.id}`] : value;
  });
}

function isEnvelope(value: unknown): boolean {
  return envelopeOf(value)?.encoding === 'dex/1';
}

async function chooseCodecMode(page: Page, mode: 'Auto' | 'Off') {
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('group', { name: 'Codec endpoint' }).getByRole('button', { name: mode }).click();
  await page.keyboard.press('Escape');
}

test.describe.configure({ mode: 'serial' });

test('decrypts attributes, Step values, and error text through the local dev codec server', async ({ page, request }) => {
  const attributes = await storedAttributes(request, orderFlowId);
  const note = attributes.find((attribute) => attribute.key === 'customer-note');
  expect(isEnvelope(note?.value)).toBe(true);
  const ciphertext = envelopeOf(note?.value)?.payload ?? '';

  await page.goto(`/v1/flows/${orderFlowId}?view=overview`);
  await page.getByRole('button', { name: 'Settings' }).click();
  await expect(page.getByTestId('codec-endpoint-status')).toContainText('Local dev codec server');
  await page.keyboard.press('Escape');

  const decryptedNote = page.getByText('VIP customer: deliver before noon').first();
  await expect(decryptedNote).toBeVisible();
  await expect(page.getByRole('img', { name: 'Decrypted in this browser' }).first()).toBeVisible();
  await expect(page.getByText('waiting').first()).toBeVisible();
  expect(await page.locator('body').innerText()).not.toContain(ciphertext);
  if (screenshotDir) {
    await decryptedNote.locator('xpath=ancestor::section[1]').screenshot({ path: `${screenshotDir}/decrypted.png` });
  }

  // The packing slip is PrepareOrder's encrypted output and AwaitApproval's input.
  await page.goto(`/v1/flows/${orderFlowId}?view=timeline`);
  await expect(page.getByText('221B Baker Street').first()).toBeVisible();

  await page.goto(`/v1/flows/${declinedFlowId}`);
  await expect(page.getByText('card declined for Ada Lovelace').first()).toBeVisible();
  expect(await page.locator('body').innerText()).not.toContain('dex-encoded:');
});

test('shows a placeholder with the key ID when no codec endpoint is used', async ({ page }) => {
  await page.goto(`/v1/flows/${orderFlowId}?view=overview`);
  await chooseCodecMode(page, 'Off');
  const placeholder = page.getByText('Encrypted (key id: k1)').first();
  await expect(placeholder).toBeVisible();
  await expect(page.getByRole('img', { name: 'Encrypted' }).first()).toBeVisible();
  await expect(page.getByText('VIP customer: deliver before noon')).toHaveCount(0);
  if (screenshotDir) {
    await placeholder.locator('xpath=ancestor::section[1]').screenshot({ path: `${screenshotDir}/placeholder.png` });
  }

  // Without a codec, updating an encrypted Attribute is refused instead of writing plaintext.
  await page.getByRole('button', { name: 'Set attribute' }).click();
  const dialog = page.getByRole('dialog', { name: /Set attribute/ }).or(page.locator('.modal'));
  await dialog.getByLabel('Attribute key').fill('customer-note');
  await dialog.getByLabel('Value type').selectOption('string');
  await dialog.getByLabel('Value', { exact: true }).fill('plaintext attempt');
  await dialog.locator('.modal-actions').getByRole('button', { name: 'Set attribute' }).click();
  await expect(dialog.getByText(/Attribute customer-note is encrypted/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();

  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('group', { name: 'Codec endpoint' }).getByRole('button', { name: 'Auto' }).click();
  await expect(page.getByText('VIP customer: deliver before noon').first()).toBeVisible();
});

test('encodes writes in the browser and follows the stored Attribute form', async ({ page, request }) => {
  await page.goto(`/v1/flows/${orderFlowId}?view=overview`);
  await expect(page.getByText('VIP customer: deliver before noon').first()).toBeVisible();

  const setAttribute = async (key: string, value: string) => {
    await page.getByRole('button', { name: 'Set attribute' }).click();
    const dialog = page.locator('.modal');
    await dialog.getByLabel('Attribute key').fill(key);
    await dialog.getByLabel('Value type').selectOption('string');
    await dialog.getByLabel('Value', { exact: true }).fill(value);
    await dialog.locator('.modal-actions').getByRole('button', { name: 'Set attribute' }).click();
    await expect(dialog).toHaveCount(0);
  };

  // An update of an encrypted Attribute is encrypted again; a new Attribute is written in plaintext.
  await setAttribute('customer-note', 'Leave at the front desk');
  await setAttribute('web-note', 'written from Dex Web');
  await expect.poll(async () => {
    const attributes = await storedAttributes(request, orderFlowId);
    return {
      note: isEnvelope(attributes.find((attribute) => attribute.key === 'customer-note')?.value),
      webNote: attributes.find((attribute) => attribute.key === 'web-note')?.value,
    };
  }).toEqual({ note: true, webNote: 'written from Dex Web' });
  await expect(page.getByText('Leave at the front desk').first()).toBeVisible();

  // A Channel message is encrypted before Dex Web sends it; the Worker decrypts it and completes the run.
  await page.getByRole('button', { name: 'Publish message' }).click();
  const dialog = page.locator('.modal');
  await dialog.getByLabel('Channel name').fill('approval');
  await dialog.getByLabel('Value type').selectOption('string');
  await dialog.getByLabel('Value', { exact: true }).fill('approved by reviewer');
  await expect(dialog.getByText(/encrypted in your browser/)).toBeVisible();
  await dialog.locator('.modal-actions').getByRole('button', { name: 'Publish message' }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(async () => {
    const summary = await (await request.get(`/api/flows/summary?flowId=${orderFlowId}`)).json() as { flowStatus: string };
    return summary.flowStatus;
  }, { timeout: 30_000 }).toBe('Completed');
  const summary = await (await request.get(`/api/flows/summary?flowId=${orderFlowId}`)).json() as { runId: string };
  const history = await (await request.get(`/api/flows/history?flowId=${orderFlowId}&runId=${summary.runId}`)).text();
  expect(history).toContain('"encoding":"dex/1"');
  expect(history).not.toContain('approved by reviewer');
  await page.goto(`/v1/flows/${orderFlowId}`);
  await expect(page.getByText('approved by reviewer').first()).toBeVisible();
});

const sessionPath = `/v1/flows/${sessionFlowId}?view=session`;
const inboxPath = '/v1/work-queue?view=agents';

test('decrypts the agent session conversation, its approval card, and the inbox row', async ({ page, request }) => {
  const attributes = await storedAttributes(request, sessionFlowId);
  const messages = await loadedValues(request, sessionFlowId, attributes
    .filter((attribute) => attribute.key.startsWith('AgentMessages/'))
    .map((attribute) => attribute.value));
  expect(messages.length).toBeGreaterThan(0);
  expect(messages.filter((value) => !isEnvelope(value))).toEqual([]);
  const [pending] = await loadedValues(request, sessionFlowId, [
    attributes.find((attribute) => attribute.key === 'PendingInterrupts')?.value,
  ]);
  expect(isEnvelope(pending)).toBe(true);
  const ciphertext = envelopeOf(pending)?.payload ?? '';

  await page.goto(sessionPath);
  const conversation = page.locator('.ses-stream');
  // The Worker keeps a 4-message window, so the first turns are in encrypted AgentMessageChunks.
  await expect(conversation.getByText('Please refund order 42')).toBeVisible();
  await expect(conversation.getByText('Hello, who are you?', { exact: true })).toHaveCount(0);
  await conversation.getByRole('button', { name: /Show earlier messages/ }).click();
  await expect(conversation.getByText('Hello, who are you?', { exact: true })).toBeVisible();
  await expect(conversation.getByText('Where is my order?')).toBeVisible();
  // A finished call keeps its record only in Flow history; its effect shows only when that record decrypts.
  const historyCard = conversation.locator('article.atc[data-source="history"]', { hasText: 'lookup_order' });
  await expect(historyCard).toBeVisible();
  await expect(historyCard.locator('.atc-effect')).toHaveText('read');
  await expect(conversation.getByText('Your order is: order 42: shipped, arrives Friday')).toBeVisible();
  await expect(conversation.getByText('Please refund order 42')).toBeVisible();
  const approvalCard = conversation.locator('article.atc[data-state="awaiting_approval"]', { hasText: 'issue_refund' });
  await expect(approvalCard).toBeVisible();
  await expect(approvalCard.getByRole('button', { name: 'Approve' })).toBeVisible();
  await expect(page.locator('[data-kind="encrypted"]')).toHaveCount(0);
  expect(await page.locator('body').innerText()).not.toContain(ciphertext);
  if (screenshotDir) {
    // A tall window fits the whole conversation, so the sticky run header does not cover it.
    await page.setViewportSize({ width: 1280, height: 1800 });
    await conversation.screenshot({ path: `${screenshotDir}/agent-session-decrypted.png` });
    await page.setViewportSize({ width: 1280, height: 800 });
  }

  await page.goto(inboxPath);
  const row = page.locator('.ai-row', { hasText: sessionFlowId });
  await expect(row).toBeVisible({ timeout: 30_000 });
  await expect(row.getByText('issue_refund · order_id: 42')).toBeVisible();
  await row.click();
  await expect(page.locator('.ai-panel').getByRole('button', { name: 'Approve' })).toBeVisible();
});

test('shows the agent session and the inbox row locked when no codec endpoint is used', async ({ page }) => {
  await page.goto(sessionPath);
  await chooseCodecMode(page, 'Off');
  const conversation = page.locator('.ses-stream');
  await expect(conversation.getByText(/^Message \d+: Encrypted \(key id: k1\)$/).first()).toBeVisible();
  await expect(page.locator('[data-kind="encrypted"]')).toContainText('Set a codec endpoint in Settings');
  await expect(page.getByText('Where is my order?')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
  if (screenshotDir) await page.locator('[data-kind="encrypted"]').screenshot({ path: `${screenshotDir}/agent-session-locked.png` });

  await page.goto(inboxPath);
  const row = page.locator('.ai-row', { hasText: sessionFlowId });
  await expect(row).toBeVisible({ timeout: 30_000 });
  await expect(row.getByText('Encrypted (key id: k1)')).toBeVisible();
  await expect(page.getByText('issue_refund · order_id: 42')).toHaveCount(0);
  await row.click();
  await expect(page.locator('.ai-panel').getByText(/What waits in this session is unknown/)).toBeVisible();

  await chooseCodecMode(page, 'Auto');
  await expect(row.getByText('issue_refund · order_id: 42')).toBeVisible();
});
