// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Super Durable Source License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Super-Durable-1.0

import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import test from 'node:test';
import {
  newestPublishedRelease, publishedCheck, registryVersionParsers, RegistryRateLimitError, waitForPublishedCheck,
  waitUntilPublished,
} from '../scripts/reference-release-registries.mjs';

const publishedIn = (versions) => async (version) => versions.includes(version);

// A fake clock: sleep advances time and records each delay.
function fakeClock() {
  let time = 0;
  const sleeps = [];
  return {sleeps, now: () => time, sleep: async (ms) => {
    sleeps.push(ms);
    time += ms;
  }};
}

// A fake fetch that answers each call with the next response.
function fetchSequence(...responses) {
  let index = 0;
  return async () => {
    const [body, status = 200, headers = {}] = responses[Math.min(index, responses.length - 1)];
    index += 1;
    return new Response(body, {status, headers});
  };
}

const mavenMetadata = (...versions) => `<metadata><versioning><versions>${
  versions.map((version) => `<version>${version}</version>`).join('')}</versions></versioning></metadata>`;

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

test('waits for a same-minor patch that reaches its registry late', async () => {
  const clock = fakeClock();
  const fetchImpl = fetchSequence([mavenMetadata('1.45.2')], [mavenMetadata('1.45.2')], [mavenMetadata('1.45.2', '1.45.4')]);
  await waitUntilPublished('java 1.45.4', () => publishedCheck('java', {fetchImpl})('1.45.4'), clock);
  assert.deepEqual(clock.sleeps, [30_000, 30_000]);
});

test('waits for the first release of a new minor, which has no older patch to fall back to', async () => {
  const clock = fakeClock();
  const published = mavenMetadata('1.45.2', '1.46.0');
  const fetchImpl = fetchSequence([mavenMetadata('1.45.2')], [published]);
  await waitUntilPublished('java 1.46.0', () => publishedCheck('java', {fetchImpl})('1.46.0'), clock);
  assert.equal(await newestPublishedRelease('java 1.46', ['1.46.0'], publishedCheck('java', {fetchImpl})), '1.46.0');
  assert.deepEqual(clock.sleeps, [30_000]);
});

test('fails when the release is still missing after the wait', async () => {
  const clock = fakeClock();
  const fetchImpl = fetchSequence([mavenMetadata('1.45.2')]);
  await assert.rejects(waitUntilPublished('java 1.46.0', () => publishedCheck('java', {fetchImpl})('1.46.0'), clock),
    /java 1\.46\.0 is still not published after 20 minutes/);
  assert.ok(clock.now() <= 20 * 60_000);
});

test('honours Retry-After on a rate limit while waiting', async () => {
  const clock = fakeClock();
  const fetchImpl = fetchSequence(['', 429, {'Retry-After': '120'}], ['{}']);
  await waitUntilPublished('go 1.45.18', () => publishedCheck('go', {fetchImpl})('1.45.18'), clock);
  assert.deepEqual(clock.sleeps, [120_000]);
});

test('never retries faster than the poll interval after Retry-After: 0', async () => {
  const clock = fakeClock();
  const fetchImpl = fetchSequence(['', 429, {'Retry-After': '0'}], ['{}']);
  await waitUntilPublished('go 1.45.18', () => publishedCheck('go', {fetchImpl})('1.45.18'), clock);
  assert.deepEqual(clock.sleeps, [30_000]);
});

test('Maven Central waits 60 minutes and the other registries 20', async () => {
  const missingJava = fetchSequence([mavenMetadata('1.45.2')]);
  await assert.rejects(waitForPublishedCheck('java', '1.46.0', {fetchImpl: missingJava, ...fakeClock()}),
    /java 1\.46\.0 is still not published after 60 minutes/);
  const missingGo = fetchSequence(['', 404]);
  await assert.rejects(waitForPublishedCheck('go', '1.46.0', {fetchImpl: missingGo, ...fakeClock()}),
    /go 1\.46\.0 is still not published after 20 minutes/);
});

test('pins the confirmed release even when a later registry read is staler', async () => {
  const clock = fakeClock();
  const javaReads = fetchSequence([mavenMetadata('1.45.2', '1.45.4')], [mavenMetadata('1.45.2')]);
  const javaCheck = await waitForPublishedCheck('java', '1.45.4', {fetchImpl: javaReads, ...clock});
  assert.equal(await newestPublishedRelease('java 1.45', ['1.45.4', '1.45.2'], javaCheck), '1.45.4');
  const goReads = fetchSequence(['{}'], ['', 404]);
  const goCheck = await waitForPublishedCheck('go', '1.46.0', {fetchImpl: goReads, ...clock});
  assert.equal(await newestPublishedRelease('go 1.46', ['1.46.0'], goCheck), '1.46.0');
});

test('a registry that stops mid-body fails within the wait budget', async () => {
  // The server sends headers and part of the body, then hangs, so the body read must time out.
  const server = createServer((_request, response) => {
    response.writeHead(200, {'Content-Type': 'application/json'});
    response.write('{"releases": {');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const serverUrl = `http://127.0.0.1:${server.address().port}/`;
  try {
    await assert.rejects(waitForPublishedCheck('python', '1.45.18', {
      fetchImpl: (_url, init) => fetch(serverUrl, init),
      timeoutMs: 300,
    }), /registry lookup .* failed: .*(timeout|aborted)/i);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('each uncached request gets its own timeout', async () => {
  const timeouts = [];
  const originalTimeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => {
    timeouts.push(ms);
    return originalTimeout.call(AbortSignal, ms);
  };
  try {
    const clock = fakeClock();
    const goCheck = await waitForPublishedCheck('go', '1.45.18', {fetchImpl: fetchSequence(['{}']), ...clock});
    assert.equal(await goCheck('1.45.18'), true);
    assert.equal(await goCheck('1.46.0'), true);
    assert.deepEqual(timeouts, [20 * 60_000, 60_000]);
  } finally {
    AbortSignal.timeout = originalTimeout;
  }
});

test('stops waiting at once on a registry failure other than a rate limit', async () => {
  const clock = fakeClock();
  const fetchImpl = fetchSequence(['', 503]);
  await assert.rejects(waitUntilPublished('go 1.45.18', () => publishedCheck('go', {fetchImpl})('1.45.18'), clock), /HTTP 503/);
  assert.deepEqual(clock.sleeps, []);
});

test('reads 404 and 410 from a per-version registry as not published', async () => {
  assert.equal(await publishedCheck('go', {fetchImpl: fetchSequence(['{}'])})('1.45.18'), true);
  assert.equal(await publishedCheck('go', {fetchImpl: fetchSequence(['', 404])})('1.45.18'), false);
  assert.equal(await publishedCheck('web', {fetchImpl: fetchSequence(['', 410])})('1.45.19'), false);
  assert.equal(await publishedCheck('server', {fetchImpl: fetchSequence(['', 404])})('1.0.0'), false);
});

test('throws on 429 and 5xx instead of reading them as not published', async () => {
  await assert.rejects(publishedCheck('go', {fetchImpl: fetchSequence(['', 429])})('1.45.18'), RegistryRateLimitError);
  await assert.rejects(publishedCheck('server', {fetchImpl: fetchSequence(['', 500])})('1.0.0'), /HTTP 500/);
  await assert.rejects(publishedCheck('java', {fetchImpl: fetchSequence(['', 404])})('1.45.2'), /HTTP 404/);
});

test('reads only installable PyPI releases', async () => {
  const body = JSON.stringify({releases: {
    '1.45.16': [{yanked: false}],
    '1.45.17': [],
    '1.45.18': [{yanked: true}, {yanked: true}],
    '1.45.19': [{yanked: true}, {yanked: false}],
  }});
  assert.deepEqual(registryVersionParsers.python(body), ['1.45.16', '1.45.19']);
  const check = publishedCheck('python', {fetchImpl: fetchSequence([body])});
  assert.equal(await check('1.45.17'), false);
  assert.equal(await check('1.45.18'), false);
  assert.equal(await check('1.45.19'), true);
});

test('reads the Maven, npm, and crates.io version lists', () => {
  assert.deepEqual(registryVersionParsers.java(mavenMetadata('1.45.1', '1.45.2')), ['1.45.1', '1.45.2']);
  assert.deepEqual(registryVersionParsers.typescript(JSON.stringify({versions: {'1.45.16': {}, '1.45.17': {}}})),
    ['1.45.16', '1.45.17']);
  const crates = [{vers: '1.45.8', yanked: false}, {vers: '1.45.9', yanked: true}].map((entry) => JSON.stringify(entry));
  assert.deepEqual(registryVersionParsers.rust(`${crates.join('\n')}\n`), ['1.45.8']);
});
