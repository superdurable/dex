// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Super Durable Source License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Super-Durable-1.0

import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {expandReferenceEntries} from '../src/components/sharedDocsSidebarTransform.ts';

const entry = {type: 'link', label: 'Go SDK', href: '/reference/go/', customProps: {referenceComponent: 'go'}};
const link = (label, href, docId) => ({type: 'link', label, href, ...(docId ? {docId} : {})});
const expand = (versions, activeVersion) =>
  expandReferenceEntries([entry], {go: versions}, activeVersion ? 'go' : undefined, activeVersion, 'Overview')[0];
const pageLinks = (group) => group.items.filter((item) => item.type !== 'html');

test('the component becomes a group: version selector, then its index as the one Overview link', () => {
  const group = expand({current: [link('Go SDK', '/reference/go/', 'index'), link('Flow', '/reference/go/flow/', 'flow'),
    link('Go SDK', '/reference/go/', 'index-again')]});
  assert.equal(group.type, 'category');
  assert.equal(group.href, undefined);
  assert.equal(group.items[0].className, 'reference-version-selector-item');
  assert.deepEqual(pageLinks(group).map((item) => [item.label, item.href]),
    [['Overview', '/reference/go/'], ['Flow', '/reference/go/flow/']]);
  assert.equal(pageLinks(group)[0].docId, 'index');
});

test('a nested header link becomes its group\'s Overview, reusing a listed link to the same page', () => {
  const group = expand({current: [link('Go SDK', '/reference/go/', 'index'), {
    type: 'category', label: 'Step methods', href: '/reference/go/step/', collapsible: true, collapsed: true,
    items: [link('StepOptions', '/reference/go/step-options/'), link('Step methods', '/reference/go/step/', 'step')],
  }]});
  const nested = pageLinks(group)[1];
  assert.equal(nested.href, undefined);
  assert.deepEqual(nested.items.map((item) => [item.label, item.href, item.docId]),
    [['Overview', '/reference/go/step/', 'step'], ['StepOptions', '/reference/go/step-options/', undefined]]);
});

test('a nested group without a header link keeps its items', () => {
  const primitives = {type: 'category', label: 'Primitives', collapsible: true, collapsed: true,
    items: [link('Attributes', '/reference/go/1.43.x/attributes/')]};
  const group = expand({current: [], '1.43.x': [link('Go SDK', '/reference/go/1.43.x/', 'index'), primitives]}, '1.43.x');
  assert.deepEqual(pageLinks(group)[1].items, primitives.items);
});

test('an archived version uses its own index, and gets no Overview without one', () => {
  const current = [link('Go SDK', '/reference/go/', 'index')];
  const archived = expand({current, '1.40.x': [link('Go SDK', '/reference/go/1.40.x/', 'index')]}, '1.40.x');
  assert.deepEqual(pageLinks(archived).map((item) => item.href), ['/reference/go/1.40.x/']);
  const withoutIndex = expand({current, '1.39.x': [link('Flow', '/reference/go/1.39.x/flow/', 'flow')]}, '1.39.x');
  assert.deepEqual(pageLinks(withoutIndex).map((item) => item.label), ['Flow']);
});

test('the docs sidebar and the home page drawer both render the shared sidebar', () => {
  for (const file of ['../src/theme/DocSidebar/index.tsx', '../src/theme/DocItem/Content/index.tsx']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.match(source, /useSharedDocsSidebar\(\)/, `${file} must render useSharedDocsSidebar()`);
    assert.doesNotMatch(source, /usePluginData\('shared-docs-sidebar'\)/, `${file} must not read the raw sidebar`);
  }
});
