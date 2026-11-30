// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Super Durable Source License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Super-Durable-1.0

import assert from 'node:assert/strict';
import {cp, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {writeReferenceInstallPins} from '../scripts/generate-reference-install.mjs';

const docsDirectory = fileURLToPath(new URL('../', import.meta.url));
const sdks = ['java', 'python', 'rust'];

// A copy of the SDK reference pages, so the test writes no real docs.
async function copySite() {
  const siteDirectory = `${await mkdtemp(join(tmpdir(), 'reference-install-'))}/`;
  const entries = ['reference', 'api-reference-versions.json',
    ...sdks.flatMap((sdk) => [`reference-${sdk}_versioned_docs`, `reference-${sdk}_versions.json`])];
  for (const entry of entries) {
    await cp(join(docsDirectory, entry), join(siteDirectory, entry), {recursive: true});
  }
  return siteDirectory;
}

// One release tag per stored line, plus the patches the test names.
async function releaseTags(siteDirectory, extraTags) {
  const tags = [...extraTags];
  for (const sdk of sdks) {
    const lines = JSON.parse(await readFile(join(siteDirectory, `reference-${sdk}_versions.json`), 'utf8'));
    tags.push(...lines.map((line) => `sdk-${sdk}/v${line.replace(/x$/, '0')}`));
  }
  return tags;
}

const versionsOf = (tags, sdk) => tags.filter((tag) => tag.startsWith(`sdk-${sdk}/v`)).map((tag) => tag.slice(`sdk-${sdk}/v`.length));

// A fake registry that serves every tagged version, except what each registry's filter drops.
function fakeRegistry(tags, {mavenStatus = 200, mavenServes = () => true} = {}) {
  const requests = [];
  const fetchImpl = async (url) => {
    requests.push(url);
    if (url.includes('repo1.maven.org')) {
      const versions = versionsOf(tags, 'java').filter(mavenServes).map((version) => `<version>${version}</version>`);
      return new Response(`<metadata>${versions.join('')}</metadata>`, {status: mavenStatus});
    }
    if (url.includes('pypi.org')) {
      const releases = Object.fromEntries(versionsOf(tags, 'python').map((version) => [version, [{yanked: false}]]));
      return new Response(JSON.stringify({releases}));
    }
    if (url.includes('index.crates.io')) {
      return new Response(versionsOf(tags, 'rust').map((vers) => JSON.stringify({vers, yanked: false})).join('\n'));
    }
    if (url.includes('proxy.golang.org')) {
      return new Response('{}');
    }
    return new Response('', {status: 404});
  };
  return {requests, fetchImpl};
}

const javaPin = async (siteDirectory) => (await readFile(join(siteDirectory, 'reference/java/index.mdx'), 'utf8'))
  .match(/io\.superdurable:dex-sdk:(\d+\.\d+\.\d+)/)[1];

test('a later Rust snapshot leaves the Java pin of an earlier Java snapshot alone', async () => {
  const siteDirectory = await copySite();
  try {
    const tags = await releaseTags(siteDirectory, ['sdk-java/v1.45.2', 'sdk-java/v1.45.4', 'sdk-rust/v1.45.9']);
    const fresh = fakeRegistry(tags);
    await writeReferenceInstallPins({component: 'java', releaseVersion: '1.45.4', siteDirectory, releaseTags: tags,
      fetchImpl: fresh.fetchImpl});
    assert.equal(await javaPin(siteDirectory), '1.45.4');

    const staleMaven = fakeRegistry(tags, {mavenServes: (version) => version !== '1.45.4'});
    const written = await writeReferenceInstallPins({component: 'rust', releaseVersion: '1.45.9', siteDirectory,
      releaseTags: tags, fetchImpl: staleMaven.fetchImpl});
    assert.deepEqual(written, ['rust 1.45.9']);
    assert.equal(await javaPin(siteDirectory), '1.45.4');
    assert.equal(staleMaven.requests.some((url) => url.includes('maven')), false);
  } finally {
    await rm(siteDirectory, {recursive: true, force: true});
  }
});

test('a Python snapshot succeeds while Maven Central fails', async () => {
  const siteDirectory = await copySite();
  try {
    const tags = await releaseTags(siteDirectory, ['sdk-python/v1.45.18']);
    const mavenDown = fakeRegistry(tags, {mavenStatus: 503});
    const written = await writeReferenceInstallPins({component: 'python', releaseVersion: '1.45.18', siteDirectory,
      releaseTags: tags, fetchImpl: mavenDown.fetchImpl});
    assert.deepEqual(written, ['python 1.45.18']);
    assert.match(await readFile(join(siteDirectory, 'reference/python/index.mdx'), 'utf8'), /dex-python-sdk==1\.45\.18/);
    assert.equal(mavenDown.requests.some((url) => url.includes('maven')), false);
  } finally {
    await rm(siteDirectory, {recursive: true, force: true});
  }
});

test('a missing Dex Web current page fails the run', async () => {
  const siteDirectory = await copySite();
  try {
    await rm(join(siteDirectory, 'reference/web/embed-dex-web.mdx'));
    const {fetchImpl} = fakeRegistry([]);
    await assert.rejects(writeReferenceInstallPins({component: 'web', siteDirectory, releaseTags: ['web/v1.45.19'],
      fetchImpl}), /ENOENT/);
  } finally {
    await rm(siteDirectory, {recursive: true, force: true});
  }
});

test('a component without install pins writes nothing', async () => {
  const siteDirectory = await copySite();
  try {
    const {requests, fetchImpl} = fakeRegistry([]);
    assert.deepEqual(await writeReferenceInstallPins({component: 'cli', releaseVersion: '1.48.3', siteDirectory,
      releaseTags: [], fetchImpl}), []);
    assert.deepEqual(requests, []);
  } finally {
    await rm(siteDirectory, {recursive: true, force: true});
  }
});
