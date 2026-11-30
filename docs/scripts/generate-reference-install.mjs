// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Super Durable Source License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Super-Durable-1.0

// Rewrites the Install pin and the Supported versions table on each SDK reference landing page,
// the line naming the version the generated API reference is built for, the Dex Server image tag
// in the Kubernetes manifest, and the Dex Web module pin in Embed Dex Web.
// Versions come from reference/versions.json, the reference-<sdk>_versions.json files,
// api-reference-versions.json, and the repository's sdk-<sdk>/vX.Y.Z, web/vX.Y.Z, and server-zd/vX.Y.Z
// release tags, of which only versions already on their registries are pinned, so no version is typed by hand.
// Run it after a release snapshots the reference: node scripts/generate-reference-install.mjs
//
// The current page and the snapshot of the current line get both the pin and the table.
// Older snapshots keep their table as it was and only pin the newest patch of their own line.

import {execFileSync} from 'node:child_process';
import {existsSync, readdirSync, readFileSync, writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {newestPublishedRelease, publishedCheck, waitForPublishedCheck} from './reference-release-registries.mjs';

const docsRoot = fileURLToPath(new URL('..', import.meta.url));
const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));
const sdkComponents = ['go', 'python', 'java', 'typescript', 'rust'];

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

// "1.45.x" becomes "1.45".
function minorLine(version) {
  return version.replace(/\.x$/, '');
}

function readReleaseTags() {
  return execFileSync('git', ['tag', '-l', 'sdk-*/v*', 'web/v*', 'server-zd/v*'], {cwd: repositoryRoot, encoding: 'utf8'})
    .split('\n')
    .filter(Boolean);
}

// The newest patch of one line that its registry serves, from the sdk-<component>/vX.Y.Z tags.
async function newestRelease(context, component, line, tagPrefix = `sdk-${component}`) {
  const prefix = `${tagPrefix}/v${line}.`;
  const patches = context.releaseTags
    .filter((tag) => tag.startsWith(prefix) && /^\d+$/.test(tag.slice(prefix.length)))
    .map((tag) => Number(tag.slice(prefix.length)))
    .sort((first, second) => second - first)
    .map((patch) => `${line}.${patch}`);
  if (patches.length === 0) throw new Error(`no ${prefix}N release tag exists; fetch tags first (git fetch --tags)`);
  context.registryChecks[component] ??= publishedCheck(component, {fetchImpl: context.fetchImpl});
  return newestPublishedRelease(`${component} ${line}`, patches, context.registryChecks[component]);
}

function requiredServerProtocol() {
  const source = readFileSync(`${repositoryRoot}sdk-go/dex/server_protocol.go`, 'utf8');
  const minimum = source.match(/minimumSupportedServerProtocolVersion uint32 = (\d+)/)?.[1];
  const firstRelease = source.match(/minimumSupportedServerZDRelease = "server-zd newer than v(\d+\.\d+\.\d+)"/)?.[1];
  if (!minimum || !firstRelease) throw new Error('sdk-go/dex/server_protocol.go no longer states the required server protocol');
  const [major, minor, patch] = firstRelease.split('.').map(Number);
  return {protocol: minimum, firstServer: `${major}.${minor}.${patch + 1}`};
}

// Each SDK's install pin, as its package manager spells it.
const pinRules = {
  python: [[/dex-python-sdk==\d+\.\d+\.\d+/g, (v) => `dex-python-sdk==${v}`]],
  typescript: [[/@superdurable\/dex@\d+\.\d+\.\d+/g, (v) => `@superdurable/dex@${v}`]],
  go: [[/sdk-go@v\d+\.\d+\.\d+/g, (v) => `sdk-go@v${v}`]],
  java: [[/io\.superdurable:dex-sdk:\d+\.\d+\.\d+/g, (v) => `io.superdurable:dex-sdk:${v}`]],
  rust: [
    [/dex-sdk = "=\d+\.\d+\.\d+"/g, (v) => `dex-sdk = "=${v}"`],
    [/\[SDK \d+\.\d+\.\d+ API reference\]\(https:\/\/docs\.rs\/dex-sdk\/\d+\.\d+\.\d+\/dex_sdk\/\)/g, (v) => `[SDK ${v} API reference](https://docs.rs/dex-sdk/${v}/dex_sdk/)`],
  ],
};

function supportedVersions(context, component, requirement) {
  const lines = readJson(`${context.siteDirectory}reference-${component}_versions.json`).map(minorLine);
  return `| SDK minor | Server requirement |
| --- | --- |
| ${lines.join(', ')} | server-zd ${requirement.firstServer} or newer (protocol version ${requirement.protocol}) |

The [compatibility matrix](/reference/#compatibility-matrix) lists every component.
`;
}

async function rewrite(context, path, component, line, withTable, requirement) {
  let page = readFileSync(path, 'utf8');
  const release = await newestRelease(context, component, line);
  for (const [pattern, replacement] of pinRules[component]) {
    if (!pattern.test(page)) throw new Error(`${path} has no install pin matching ${pattern}`);
    page = page.replace(pattern, replacement(release));
  }
  if (withTable) {
    const start = page.indexOf('## Supported versions\n');
    const end = page.indexOf('\nMinor numbers follow', start);
    if (start === -1 || end === -1) throw new Error(`${path} lost its Supported versions section`);
    const heading = '## Supported versions\n\n';
    page = `${page.slice(0, start)}${heading}${supportedVersions(context, component, requirement)}${page.slice(end)}`;
  }
  writeFileSync(path, page);
  return release;
}

// Rewrites every match of one pattern on a current page, failing if the page lost the pin.
function rewritePin(path, pattern, replacement) {
  const page = readFileSync(path, 'utf8');
  if (!pattern.test(page)) throw new Error(`${path} has no pin matching ${pattern}`);
  writeFileSync(path, page.replace(pattern, replacement));
}

/**
 * Rewrites the install pins of one component, or of every component.
 *
 * @param {{component?: string | null, releaseVersion?: string | null, siteDirectory?: string,
 *   releaseTags?: string[], fetchImpl?: typeof fetch}} options The component scope; null means every component.
 *   With releaseVersion, it first waits until that exact release reaches the component's registry. The other
 *   options let tests use a copied site, fixed tags, and a fake registry.
 * @returns {Promise<string[]>} One "<component> <version>" entry per written pin.
 */
export async function writeReferenceInstallPins({
  component = null,
  releaseVersion = null,
  siteDirectory = docsRoot,
  releaseTags = readReleaseTags(),
  fetchImpl = fetch,
} = {}) {
  const versions = readJson(`${siteDirectory}reference/versions.json`);
  if (component !== null && !Object.hasOwn(versions, component)) {
    throw new Error(`Unknown reference component: ${component}`);
  }
  const inScope = (name) => component === null || component === name;
  const exactServerLabel = /^\d+\.\d+\.\d+$/.test(versions.server);
  // One lookup per component; a wait stores the lookup that confirmed its release.
  const context = {siteDirectory, releaseTags, fetchImpl, registryChecks: {}};
  const pinnedFromRegistry = [...sdkComponents, 'web'].includes(component) || (component === 'server' && !exactServerLabel);
  if (releaseVersion !== null && pinnedFromRegistry) {
    context.registryChecks[component] = await waitForPublishedCheck(component, releaseVersion, {fetchImpl});
  }

  const written = [];
  const scopedSdkComponents = sdkComponents.filter(inScope);
  const requirement = scopedSdkComponents.length > 0 ? requiredServerProtocol() : null;
  for (const sdk of scopedSdkComponents) {
    const current = minorLine(versions[sdk]);
    written.push(`${sdk} ${await rewrite(context, `${siteDirectory}reference/${sdk}/index.mdx`, sdk, current, true, requirement)}`);
    const snapshots = `${siteDirectory}reference-${sdk}_versioned_docs`;
    if (!existsSync(snapshots)) continue;
    for (const folder of readdirSync(snapshots)) {
      const line = folder.match(/^version-(\d+\.\d+)\.x$/)?.[1];
      const page = `${snapshots}/${folder}/index.mdx`;
      if (!line || !existsSync(page)) continue;
      await rewrite(context, page, sdk, line, line === current, requirement);
    }
  }

  // The generated API reference names the version it is built for, from api-reference-versions.json.
  const apiVersions = readJson(`${siteDirectory}api-reference-versions.json`);
  for (const [apiComponent, releases] of Object.entries(apiVersions).filter(([name]) => inScope(name))) {
    rewritePin(`${siteDirectory}reference/${apiComponent}/index.mdx`,
      new RegExp(`(\\(pathname:///api/${apiComponent}/latest/\\))[^\\n]*`),
      (_, link) => `${link}, built for ${releases[0]}.`);
  }

  if (inScope('server')) {
    // Exact server releases retain their image tag while Docker Hub publishes it.
    const serverImage = exactServerLabel
      ? versions.server : await newestRelease(context, 'server', minorLine(versions.server), 'server-zd');
    rewritePin(`${siteDirectory}reference/server/kubernetes.mdx`, /dex-server-zd:\d+\.\d+\.\d+/g, `dex-server-zd:${serverImage}`);
    written.push(`server image ${serverImage}`);
  }

  if (inScope('web')) {
    // Embed Dex Web pins the newest release of the current Dex Web line.
    const webRelease = await newestRelease(context, 'web', minorLine(versions.web), 'web');
    const webPin = [/web\/embedded@v\d+\.\d+\.\d+/g, `web/embedded@v${webRelease}`];
    rewritePin(`${siteDirectory}reference/web/embed-dex-web.mdx`, ...webPin);
    const webSnapshotPage = `${siteDirectory}reference-web_versioned_docs/version-${versions.web}/embed-dex-web.mdx`;
    if (existsSync(webSnapshotPage)) {
      rewritePin(webSnapshotPage, ...webPin);
    }
    written.push(`web ${webRelease}`);
  }
  return written;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fileURLToPath(new URL(process.argv[1], 'file:///'))) {
  // A release snapshot passes its component and exact release, so it waits for and rewrites only that component.
  const [component = null, releaseVersion = null, ...extraArguments] = process.argv.slice(2);
  if (extraArguments.length > 0 || (releaseVersion !== null && !/^v?\d+\.\d+\.\d+$/.test(releaseVersion))) {
    throw new Error('Usage: node scripts/generate-reference-install.mjs [<component> [<exact release version>]]');
  }
  const written = await writeReferenceInstallPins({component, releaseVersion: releaseVersion?.replace(/^v/, '') ?? null});
  console.log(`Reference install pins written: ${written.length > 0 ? written.join(', ') : 'none for this component'}.`);
}
