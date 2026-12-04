// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Super Durable Source License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Super-Durable-1.0

// Plain JavaScript, so tests/site-smoke.mjs loads it on any supported Node; clientModules/movedSectionAnchors.ts
// registers it with the site.

/** @typedef {{page: string; anchor?: string}} MovedSection */

/**
 * @typedef {object} PageWithMovedSections
 * @property {RegExp} path
 * @property {Record<string, MovedSection>} sections
 * @property {(match: RegExpExecArray, moved: MovedSection) => string} destinationPath
 *   Builds the destination path from the matched page path and the moved section.
 */

// Sections of the old Dex vs. Temporal page that moved to other pages. The page redirect keeps the hash,
// so an old link such as /intro/compared-to-durable-execution/#run-the-server arrives here.
/** @type {Record<string, MovedSection>} */
const movedSections = {
  'run-the-server': {page: 'compared-to-temporal/operations', anchor: 'run-the-server'},
  'concurrency-defaults': {page: 'compared-to-temporal/operations', anchor: 'concurrency-defaults'},
  'the-same-process-in-both-models': {page: 'compared-to-temporal/programming-model', anchor: 'complete-code'},
};

// Attribute Store sync details moved from the database page to the server reference.
/** @type {Record<string, MovedSection>} */
const yourDatabaseMovedSections = {
  'dropped-entries': {page: '/reference/server/attribute-store-sync/', anchor: 'repair-dropped-entry'},
};

// The Install page dropped its SDK section; Your Application has the install commands.
/** @type {Record<string, MovedSection>} */
const installMovedSections = {
  'install-the-sdk': {page: '/components/application/', anchor: 'add-to-a-service'},
};

// The Sessions page redirects to How Durable Agents Work; these sections moved elsewhere.
/** @type {Record<string, MovedSection>} */
const agentSessionsMovedSections = {
  'send-a-message-once': {page: '/agent-frameworks/production/', anchor: 'send-a-message-once'},
  'connector-triggers': {page: '/reference/agents/connector-triggers/', anchor: 'start-and-feed-sessions'},
  'framework-support': {page: '/reference/agents/frameworks/', anchor: 'features-by-harness'},
  'features-by-harness': {page: '/reference/agents/frameworks/', anchor: 'features-by-harness'},
  'how-each-framework-runs-a-turn': {page: '/reference/agents/frameworks/', anchor: 'how-each-framework-runs-a-turn'},
  limits: {page: '/reference/agents/frameworks/', anchor: 'limits'},
};

/** @type {PageWithMovedSections[]} */
const pagesWithMovedSections = [
  {
    path: /^(\/zh-Hans)?\/agent-frameworks\/how-it-works\/?$/,
    sections: agentSessionsMovedSections,
    // The Developer reference is English only, so only group pages keep the locale.
    destinationPath: (match, moved) => `${moved.page.startsWith('/reference/') ? '' : match[1] ?? ''}${moved.page}`,
  },
  {
    path: /^(.*\/intro\/)compared-to-temporal\/?$/,
    sections: movedSections,
    destinationPath: (match, moved) => `${match[1]}${moved.page}/`,
  },
  {
    path: /^(\/zh-Hans)?\/components\/your-database\/?$/,
    sections: yourDatabaseMovedSections,
    destinationPath: (match, moved) => `${match[1] ?? ''}${moved.page}`,
  },
  {
    path: /^(\/zh-Hans)?\/install\/?$/,
    sections: installMovedSections,
    destinationPath: (match, moved) => `${match[1] ?? ''}${moved.page}`,
  },
];

/**
 * Returns where a link to a moved section should go.
 *
 * @param {string} pathname
 * @param {string} hash
 * @returns {string | undefined} The destination path with its fragment, or undefined when the route or fragment has no move.
 */
export function movedSectionDestination(pathname, hash) {
  for (const page of pagesWithMovedSections) {
    const match = page.path.exec(pathname);
    if (!match) continue;
    /** @type {string} */
    let id;
    try {
      id = decodeURIComponent(hash.slice(1));
    } catch (error) {
      if (error instanceof URIError) return undefined;
      throw error;
    }
    if (!Object.hasOwn(page.sections, id)) return undefined;
    const moved = page.sections[id];
    return `${page.destinationPath(match, moved)}${moved.anchor ? `#${moved.anchor}` : ''}`;
  }
  return undefined;
}

/**
 * Sends a link to a moved section to its new page and anchor.
 *
 * @param {{location: {pathname: string; hash: string}}} route
 * @returns {void}
 */
export function onRouteDidUpdate({location}) {
  const destination = movedSectionDestination(location.pathname, location.hash);
  // A section that still exists on this page keeps its own anchor.
  if (!destination || document.getElementById(decodeURIComponent(location.hash.slice(1)))) return;
  window.location.replace(destination);
}
