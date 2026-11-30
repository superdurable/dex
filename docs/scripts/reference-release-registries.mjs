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

async function fetchRegistry(url, {headers = {}, missingStatuses = []} = {}) {
  let response;
  try {
    response = await fetch(url, {headers: {'User-Agent': 'dex-docs-reference-install', ...headers}});
  } catch (error) {
    throw new Error(`registry lookup ${url} failed: ${error.message}`, {cause: error});
  }
  if (missingStatuses.includes(response.status)) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`registry lookup ${url} failed: HTTP ${response.status}`);
  }
  return response.text();
}

// Registries that list every version in one document; the list is fetched once.
function versionListCheck(url, parseVersions, headers) {
  let published;
  return async (version) => {
    published ??= fetchRegistry(url, {headers}).then((body) => new Set(parseVersions(body)));
    return (await published).has(version);
  };
}

// Registries that answer per version, such as the Go module proxy.
function versionUrlCheck(versionUrl, missingStatuses) {
  return async (version) => (await fetchRegistry(versionUrl(version), {missingStatuses})) !== null;
}

const goModuleCheck = (module) => versionUrlCheck(
  (version) => `https://proxy.golang.org/${module}/@v/v${version}.info`, [404, 410]);

const publishedChecks = {
  go: goModuleCheck('github.com/superdurable/dex/sdk-go'),
  python: versionListCheck('https://pypi.org/pypi/dex-python-sdk/json',
    (body) => Object.keys(JSON.parse(body).releases)),
  java: versionListCheck('https://repo1.maven.org/maven2/io/superdurable/dex-sdk/maven-metadata.xml',
    (body) => [...body.matchAll(/<version>([^<]+)<\/version>/g)].map((match) => match[1])),
  typescript: versionListCheck('https://registry.npmjs.org/@superdurable%2Fdex',
    (body) => Object.keys(JSON.parse(body).versions), {Accept: 'application/vnd.npm.install-v1+json'}),
  // The crates.io sparse index has one JSON line per version.
  rust: versionListCheck('https://index.crates.io/de/x-/dex-sdk',
    (body) => body.split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((entry) => !entry.yanked)
      .map((entry) => entry.vers)),
  web: goModuleCheck('github.com/superdurable/dex/web/embedded'),
  server: versionUrlCheck(
    (version) => `https://hub.docker.com/v2/repositories/superdurable/dex-server-zd/tags/${version}`, [404]),
};

/**
 * Returns the registry lookup for one component's install pin.
 *
 * @param {string} component An SDK name, web, or server.
 * @returns {(version: string) => Promise<boolean>} Whether the registry serves that exact version.
 */
export function publishedCheck(component) {
  const check = publishedChecks[component];
  if (!check) {
    throw new Error(`no registry lookup for ${component}`);
  }
  return check;
}
