// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Super Durable Source License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Super-Durable-1.0

// Registry lookups for the reference install pins. A release tag can exist before its package is published.

/**
 * Returns the newest of the tagged patches that its registry already serves.
 *
 * @param {string} name The component or line, used in messages.
 * @param {string[]} patches Tagged versions of one line, newest first.
 * @param {(version: string) => Promise<boolean>} isPublished The registry lookup; it throws when the registry fails.
 * @returns {Promise<string>} The newest published version. It prints a line when it holds back a newer tag.
 */
export async function newestPublishedRelease(name, patches, isPublished) {
  for (const version of patches) {
    if (await isPublished(version)) {
      if (version !== patches[0]) {
        console.log(`Held back ${name} at ${version}: ${patches[0]} is tagged but not yet published.`);
      }
      return version;
    }
  }
  throw new Error(`no tagged ${name} release is published: ${patches.join(', ')}`);
}

/** A registry answered 429; retryAfterMs is its Retry-After delay, or null. */
export class RegistryRateLimitError extends Error {
  constructor(url, retryAfterMs) {
    super(`registry lookup ${url} failed: HTTP 429`);
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Polls one registry until it serves a version that was just released.
 *
 * @param {string} name The component and version, used in messages.
 * @param {() => Promise<boolean>} lookup A fresh registry lookup for that version.
 * @param {{timeoutMs?: number, intervalMs?: number, now?: () => number, sleep?: (ms: number) => Promise<void>}} options
 *   The wait bound, the poll interval, and an injectable clock.
 * @returns {Promise<void>} Resolves once the version is published. It rejects after the timeout, or at once on a
 *   registry failure other than a rate limit.
 */
export async function waitUntilPublished(name, lookup, {
  timeoutMs = 20 * 60_000,
  intervalMs = 30_000,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const deadline = now() + timeoutMs;
  for (;;) {
    let delayMs = intervalMs;
    try {
      if (await lookup()) {
        return;
      }
    } catch (error) {
      if (!(error instanceof RegistryRateLimitError)) {
        throw error;
      }
      delayMs = error.retryAfterMs ?? intervalMs;
    }
    if (now() + delayMs > deadline) {
      throw new Error(`${name} is still not published after ${Math.round(timeoutMs / 60_000)} minutes`);
    }
    console.log(`Waiting for ${name} to be published; checking again in ${Math.round(delayMs / 1000)} seconds.`);
    await sleep(delayMs);
  }
}

function retryAfterMs(header) {
  if (header === null) {
    return null;
  }
  const seconds = Number(header);
  if (Number.isFinite(seconds)) {
    return seconds * 1000;
  }
  const date = Date.parse(header);
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

async function fetchRegistry(url, {fetchImpl, headers = {}, missingStatuses = []}) {
  let response;
  try {
    response = await fetchImpl(url, {headers: {'User-Agent': 'dex-docs-reference-install', ...headers}});
  } catch (error) {
    throw new Error(`registry lookup ${url} failed: ${error.message}`, {cause: error});
  }
  if (missingStatuses.includes(response.status)) {
    return null;
  }
  if (response.status === 429) {
    throw new RegistryRateLimitError(url, retryAfterMs(response.headers.get('retry-after')));
  }
  if (!response.ok) {
    throw new Error(`registry lookup ${url} failed: HTTP ${response.status}`);
  }
  return response.text();
}

// Registries that list every version in one document; one check fetches the list once.
function versionListCheck(url, parseVersions, {fetchImpl, headers}) {
  let published;
  return async (version) => {
    published ??= fetchRegistry(url, {fetchImpl, headers}).then((body) => new Set(parseVersions(body)));
    return (await published).has(version);
  };
}

// Registries that answer per version, such as the Go module proxy.
function versionUrlCheck(versionUrl, missingStatuses, {fetchImpl}) {
  return async (version) => (await fetchRegistry(versionUrl(version), {fetchImpl, missingStatuses})) !== null;
}

/** Parsers of the registries that list every version, keyed by component. */
export const registryVersionParsers = {
  // A release with no files, or only yanked files, cannot be installed.
  python: (body) => Object.entries(JSON.parse(body).releases)
    .filter(([, files]) => files.some((file) => !file.yanked))
    .map(([version]) => version),
  java: (body) => [...body.matchAll(/<version>([^<]+)<\/version>/g)].map((match) => match[1]),
  typescript: (body) => Object.keys(JSON.parse(body).versions),
  // The crates.io sparse index has one JSON line per version.
  rust: (body) => body.split('\n').filter(Boolean).map((line) => JSON.parse(line))
    .filter((entry) => !entry.yanked).map((entry) => entry.vers),
};

const goModuleCheck = (module, options) => versionUrlCheck(
  (version) => `https://proxy.golang.org/${module}/@v/v${version}.info`, [404, 410], options);

const publishedCheckFactories = {
  go: (options) => goModuleCheck('github.com/superdurable/dex/sdk-go', options),
  python: (options) => versionListCheck('https://pypi.org/pypi/dex-python-sdk/json',
    registryVersionParsers.python, options),
  java: (options) => versionListCheck('https://repo1.maven.org/maven2/io/superdurable/dex-sdk/maven-metadata.xml',
    registryVersionParsers.java, options),
  typescript: (options) => versionListCheck('https://registry.npmjs.org/@superdurable%2Fdex',
    registryVersionParsers.typescript, {...options, headers: {Accept: 'application/vnd.npm.install-v1+json'}}),
  rust: (options) => versionListCheck('https://index.crates.io/de/x-/dex-sdk', registryVersionParsers.rust, options),
  web: (options) => goModuleCheck('github.com/superdurable/dex/web/embedded', options),
  server: (options) => versionUrlCheck(
    (version) => `https://hub.docker.com/v2/repositories/superdurable/dex-server-zd/tags/${version}`, [404], options),
};

/**
 * Creates a registry lookup for one component's install pin. Each call starts with no cached version list.
 *
 * @param {string} component An SDK name, web, or server.
 * @param {{fetchImpl?: typeof fetch}} options An injectable fetch for tests.
 * @returns {(version: string) => Promise<boolean>} Whether the registry serves that exact version. It returns
 *   false for a missing version and throws when the registry fails or rate-limits the lookup.
 */
export function publishedCheck(component, {fetchImpl = fetch} = {}) {
  const factory = publishedCheckFactories[component];
  if (!factory) {
    throw new Error(`no registry lookup for ${component}`);
  }
  return factory({fetchImpl});
}
