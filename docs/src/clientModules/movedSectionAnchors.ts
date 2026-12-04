/*
 * Copyright (c) 2026 Super Durable, Inc.
 *
 * Licensed under the Super Durable Source License 1.0.
 * You may not use this file except in compliance with the License.
 * See the LICENSE file in the repository root.
 *
 * SPDX-License-Identifier: LicenseRef-Super-Durable-1.0
 */

type MovedSection = {page: string; anchor?: string};

type PageWithMovedSections = {
  path: RegExp;
  sections: Record<string, MovedSection>;
  // Builds the destination path from the matched page path and the moved section.
  destinationPath: (match: RegExpExecArray, moved: MovedSection) => string;
};

// Sections of the old Dex vs. Temporal page that moved to other pages. The page redirect keeps the hash,
// so an old link such as /intro/compared-to-durable-execution/#run-the-server arrives here.
const movedSections: Record<string, {page: string; anchor?: string}> = {
  'run-the-server': {page: 'compared-to-temporal/operations', anchor: 'run-the-server'},
  'concurrency-defaults': {page: 'compared-to-temporal/operations', anchor: 'concurrency-defaults'},
  'the-same-process-in-both-models': {page: 'compared-to-temporal/programming-model', anchor: 'complete-code'},
};

// Attribute Store sync details moved from the database page to the server reference.
const yourDatabaseMovedSections: Record<string, MovedSection> = {
  'dropped-entries': {page: '/reference/server/attribute-store-sync/', anchor: 'repair-dropped-entry'},
};

// The Install page dropped its SDK section; Your Application has the install commands.
const installMovedSections: Record<string, MovedSection> = {
  'install-the-sdk': {page: '/components/application/', anchor: 'add-to-a-service'},
};

// Deploy Code Changes dropped its Time Travel introduction; Operate and Debug has it.
const changeFlowCodeMovedSections: Record<string, MovedSection> = {
  'time-travel': {page: '/components/operate-and-debug/', anchor: 'time-travel'},
};

// Failover and Deploys turned two link-only sections into table rows that link to the owning pages.
const failoverMovedSections: Record<string, MovedSection> = {
  'you-change-waitfor-code': {page: '/concepts/change-flow-code/', anchor: 'apply-new-waitfor-code'},
  'you-run-time-travel': {page: '/components/operate-and-debug/', anchor: 'time-travel'},
};

const pagesWithMovedSections: PageWithMovedSections[] = [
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
  {
    path: /^(\/zh-Hans)?\/concepts\/change-flow-code\/?$/,
    sections: changeFlowCodeMovedSections,
    destinationPath: (match, moved) => `${match[1] ?? ''}${moved.page}`,
  },
  {
    path: /^(\/zh-Hans)?\/concepts\/failover-and-deploys\/?$/,
    sections: failoverMovedSections,
    destinationPath: (match, moved) => `${match[1] ?? ''}${moved.page}`,
  },
];

/**
 * Returns where a link to a moved section should go.
 *
 * @returns The destination path with its fragment, or undefined when the route or fragment has no move.
 */
export function movedSectionDestination(pathname: string, hash: string): string | undefined {
  for (const page of pagesWithMovedSections) {
    const match = page.path.exec(pathname);
    if (!match) continue;
    let id: string;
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

export function onRouteDidUpdate({location}: {location: {pathname: string; hash: string}}): void {
  const destination = movedSectionDestination(location.pathname, location.hash);
  // A section that still exists on this page keeps its own anchor.
  if (!destination || document.getElementById(decodeURIComponent(location.hash.slice(1)))) return;
  window.location.replace(destination);
}
