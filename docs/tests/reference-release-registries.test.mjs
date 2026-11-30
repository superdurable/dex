// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Super Durable Source License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Super-Durable-1.0

import assert from 'node:assert/strict';
import test from 'node:test';
import {newestPublishedRelease} from '../scripts/reference-release-registries.mjs';

const publishedIn = (versions) => async (version) => versions.includes(version);

test('pins the newest tag when its registry serves it', async () => {
  assert.equal(await newestPublishedRelease('java 1.45', ['1.45.4', '1.45.2'], publishedIn(['1.45.2', '1.45.4'])), '1.45.4');
});

test('holds back a tag that is not yet published', async () => {
  assert.equal(await newestPublishedRelease('java 1.45', ['1.45.4', '1.45.3', '1.45.2'], publishedIn(['1.45.2'])), '1.45.2');
});

test('fails when no tag of the line is published', async () => {
  await assert.rejects(newestPublishedRelease('java 1.46', ['1.46.0'], publishedIn([])), /no tagged java 1\.46 release is published/);
});

test('fails when the registry lookup fails', async () => {
  const unreachable = async () => {
    throw new Error('registry lookup failed: HTTP 503');
  };
  await assert.rejects(newestPublishedRelease('java 1.45', ['1.45.4'], unreachable), /HTTP 503/);
});
