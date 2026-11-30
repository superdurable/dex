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
// A release job passes --wait-for <component>=<version> to wait until that release reaches its registry.
//
// The current page and the snapshot of the current line get both the pin and the table.
// Older snapshots keep their table as it was and only pin the newest patch of their own line.

import {execFileSync} from 'node:child_process';
import {existsSync, readdirSync, readFileSync, writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {newestPublishedRelease, publishedCheck, waitUntilPublished} from './reference-release-registries.mjs';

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

const releaseTags = execFileSync('git', ['tag', '-l', 'sdk-*/v*', 'web/v*', 'server-zd/v*'], {cwd: repositoryRoot, encoding: 'utf8'})
  .split('\n')
  .filter(Boolean);

// The newest patch of one line that its registry serves, from the sdk-<component>/vX.Y.Z tags.
async function newestRelease(component, line, tagPrefix = `sdk-${component}`) {
  const prefix = `${tagPrefix}/v${line}.`;
  const patches = releaseTags
    .filter((tag) => tag.startsWith(prefix) && /^\d+$/.test(tag.slice(prefix.length)))
    .map((tag) => Number(tag.slice(prefix.length)))
    .sort((first, second) => second - first)
    .map((patch) => `${line}.${patch}`);
  if (patches.length === 0) throw new Error(`no ${prefix}N release tag exists; fetch tags first (git fetch --tags)`);
  registryChecks[component] ??= publishedCheck(component);
  return newestPublishedRelease(`${component} ${line}`, patches, registryChecks[component]);
}

// One lookup per component, created after any wait so it sees the newest registry state.
const registryChecks = {};

const versions = readJson(`${docsRoot}reference/versions.json`);
const exactServerLabel = /^\d+\.\d+\.\d+$/.test(versions.server);
const waitArguments = process.argv.slice(2);
for (let index = 0; index < waitArguments.length; index += 2) {
  const expected = waitArguments[index + 1]?.match(/^([a-z-]+)=v?(\d+\.\d+\.\d+)$/);
  if (waitArguments[index] !== '--wait-for' || !expected) {
    throw new Error('Usage: node scripts/generate-reference-install.mjs [--wait-for <component>=<version>]...');
  }
  const [, component, version] = expected;
  const pinnedFromRegistry = [...sdkComponents, 'web'].includes(component) || (component === 'server' && !exactServerLabel);
  if (pinnedFromRegistry) {
    await waitUntilPublished(`${component} ${version}`, () => publishedCheck(component)(version));
  }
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

function supportedVersions(component, requirement) {
  const lines = readJson(`${docsRoot}reference-${component}_versions.json`).map(minorLine);
  return `| SDK minor | Server requirement |
| --- | --- |
| ${lines.join(', ')} | server-zd ${requirement.firstServer} or newer (protocol version ${requirement.protocol}) |

The [compatibility matrix](/reference/#compatibility-matrix) lists every component.
`;
}

async function rewrite(path, component, line, withTable, requirement) {
  let page = readFileSync(path, 'utf8');
  const release = await newestRelease(component, line);
  for (const [pattern, replacement] of pinRules[component]) {
    if (!pattern.test(page)) throw new Error(`${path} has no install pin matching ${pattern}`);
    page = page.replace(pattern, replacement(release));
  }
  if (withTable) {
    const start = page.indexOf('## Supported versions\n');
    const end = page.indexOf('\nMinor numbers follow', start);
    if (start === -1 || end === -1) throw new Error(`${path} lost its Supported versions section`);
    const heading = '## Supported versions\n\n';
    page = `${page.slice(0, start)}${heading}${supportedVersions(component, requirement)}${page.slice(end)}`;
  }
  writeFileSync(path, page);
  return release;
}

const requirement = requiredServerProtocol();
const written = [];
for (const component of sdkComponents) {
  const current = minorLine(versions[component]);
  written.push(`${component} ${await rewrite(`${docsRoot}reference/${component}/index.mdx`, component, current, true, requirement)}`);
  const snapshots = `${docsRoot}reference-${component}_versioned_docs`;
  if (!existsSync(snapshots)) continue;
  for (const folder of readdirSync(snapshots)) {
    const line = folder.match(/^version-(\d+\.\d+)\.x$/)?.[1];
    const page = `${snapshots}/${folder}/index.mdx`;
    if (!line || !existsSync(page)) continue;
    await rewrite(page, component, line, line === current, requirement);
  }
}

// Rewrites every match of one pattern on a current page, failing if the page lost the pin.
function rewritePin(relativePath, pattern, replacement) {
  const path = `${docsRoot}${relativePath}`;
  const page = readFileSync(path, 'utf8');
  if (!pattern.test(page)) throw new Error(`${relativePath} has no pin matching ${pattern}`);
  writeFileSync(path, page.replace(pattern, replacement));
}

// The generated API reference names the version it is built for, from api-reference-versions.json.
const apiVersions = readJson(`${docsRoot}api-reference-versions.json`);
for (const [component, releases] of Object.entries(apiVersions)) {
  rewritePin(`reference/${component}/index.mdx`,
    new RegExp(`(\\(pathname:///api/${component}/latest/\\))[^\\n]*`),
    (_, link) => `${link}, built for ${releases[0]}.`);
}

// Exact server releases retain their image tag while Docker Hub publishes it.
const serverImage = exactServerLabel
  ? versions.server : await newestRelease('server', minorLine(versions.server), 'server-zd');
rewritePin('reference/server/kubernetes.mdx', /dex-server-zd:\d+\.\d+\.\d+/g, `dex-server-zd:${serverImage}`);

// Embed Dex Web pins the newest release of the current Dex Web line.
const webRelease = await newestRelease('web', minorLine(versions.web), 'web');
rewritePin('reference/web/embed-dex-web.mdx', /web\/embedded@v\d+\.\d+\.\d+/g, `web/embedded@v${webRelease}`);

console.log(`Reference install pins written: ${written.join(', ')}; server image ${serverImage}; Dex Web ${webRelease}.`);
