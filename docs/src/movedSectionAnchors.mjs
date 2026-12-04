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

// The Install page dropped its SDK section; Application links the install commands.
// Run Locally redirects here with its hash, so its testing sections continue to the CLI reference.
/** @type {Record<string, MovedSection>} */
const installMovedSections = {
  'install-the-sdk': {page: '/concepts/application/', anchor: 'add-to-a-service'},
  'run-a-server-for-tests': {page: '/reference/cli/', anchor: 'test-your-application'},
  'reference': {page: '/reference/cli/', anchor: 'test-your-application'},
};

// Application became a short concept page; its setup and operations sections moved to their single homes.
/** @type {Record<string, MovedSection>} */
const applicationMovedSections = {
  'start-a-new-project': {page: '/quick-start/'},
  'api-only-process': {page: '/reference/server/runtime-client/', anchor: 'start-a-flow'},
  'blob-cache': {page: '/reference/server/workers/', anchor: 'blob-cache'},
  'pass-services-to-the-flow': {page: '/concepts/flow/', anchor: 'implement-a-flow'},
  'start-a-flow-from-a-handler': {page: '/concepts/client/', anchor: 'flow-owns-decisions'},
  'minimal-service': {page: '/reference/server/runtime-client/', anchor: 'start-a-flow'},
  'send-commands-through-rpcs': {page: '/concepts/client/', anchor: 'when-to-use-a-client'},
  'task-queues': {page: '/reference/server/workers/', anchor: 'named-task-queues'},
  'capacity-and-shutdown': {page: '/reference/server/workers/', anchor: 'capacity-and-shutdown'},
  '容量和关闭': {page: '/reference/server/workers/', anchor: 'capacity-and-shutdown'},
  'run-in-containers': {page: '/reference/server/workers/', anchor: 'run-in-containers'},
  'test-it': {page: '/reference/cli/', anchor: 'test-your-application'},
};

// The Quick Start dropped its stop-inside-a-Step exercise; Failover and Deploys owns that behavior.
/** @type {Record<string, MovedSection>} */
const quickStartMovedSections = {
  '6-stop-the-worker-inside-a-step': {page: '/concepts/failover-and-deploys/', anchor: 'a-worker-crashes-or-stops'},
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
  'in-depth': {page: '/agent-frameworks/', anchor: 'pages'},
  sessions: {page: '/agent-frameworks/how-it-works/', anchor: 'a-durable-agent-session'},
  'tool-calls': {page: '/agent-frameworks/tool-calls/'},
  approvals: {page: '/agent-frameworks/tool-calls/', anchor: 'approvals'},
  connectors: {page: '/agent-frameworks/connectors-as-tools/'},
};

// Agent Quick Start sections that moved to Add Dex to Your Agent.
/** @type {Record<string, MovedSection>} */
const agentQuickStartMovedSections = {
  'use-it-in-your-own-agent': {page: '/agent-frameworks/add-to-your-agent/', anchor: 'use-it-in-your-own-agent'},
  'complete-files': {page: '/agent-frameworks/add-to-your-agent/', anchor: 'complete-files'},
  'wire-it-into-your-app': {page: '/agent-frameworks/add-to-your-agent/', anchor: 'wire-it-into-your-app'},
  'web-handler': {page: '/agent-frameworks/add-to-your-agent/', anchor: 'web-handler'},
};

// Connectors as Tools sections whose detail moved to the Connector tools reference.
/** @type {Record<string, MovedSection>} */
const connectorToolsMovedSections = {
  'connector-tools-offered': {page: '/reference/agents/connector-tools/', anchor: 'connector-tools-offered'},
  'connector-tools-crashes': {page: '/reference/agents/connector-tools/', anchor: 'crashes'},
  'slack-connector-tool': {page: '/reference/agents/connector-tools/', anchor: 'slack-example'},
  'connector-tool-calls': {page: '/reference/agents/connector-tools/', anchor: 'framework-adapters'},
  'configure-connector-connection': {page: '/reference/agents/connector-tools/', anchor: 'connector-tools-connection'},
};

// Built-in Agent Loop sections that now live on Tool Calls and Approvals.
/** @type {Record<string, MovedSection>} */
const builtInAgentLoopMovedSections = {
  'approve-in-dex-web': {page: '/agent-frameworks/tool-calls/', anchor: 'approve-in-dex-web'},
};

/**
 * Builds a moved section's path for an agent page, keeping the Chinese prefix except for the English-only reference.
 *
 * @param {RegExpExecArray} match
 * @param {MovedSection} moved
 * @returns {string} The destination path without its fragment.
 */
function agentPageDestinationPath(match, moved) {
  return `${moved.page.startsWith('/reference/') ? '' : match[1] ?? ''}${moved.page}`;
}

// Deploy Code Changes dropped its Time Travel introduction; Operate and Debug has it.
/** @type {Record<string, MovedSection>} */
const changeFlowCodeMovedSections = {
  'time-travel': {page: '/components/operate-and-debug/', anchor: 'time-travel'},
};

// Failover and Deploys turned two link-only sections into table rows that link to the owning pages.
/** @type {Record<string, MovedSection>} */
const failoverMovedSections = {
  'you-change-waitfor-code': {page: '/concepts/change-flow-code/', anchor: 'apply-new-waitfor-code'},
  'you-run-time-travel': {page: '/components/operate-and-debug/', anchor: 'time-travel'},
};

// The Timer page's business-deadline rule moved to the server data reference.
/** @type {Record<string, MovedSection>} */
const timerMovedSections = {
  'anchor-a-deadline-to-a-business-time': {page: '/reference/server/runtime-data/', anchor: 'timer-business-deadline'},
};

// The Client page kept its concept sections; command deduplication and API detail moved to Client APIs.
/** @type {Record<string, MovedSection>} */
const clientMovedSections = {
  'start-from-an-api-service': {page: '/reference/server/runtime-client/', anchor: 'start-a-flow'},
  'inbound-commands': {page: '/reference/server/runtime-client/', anchor: 'deduplicate-commands'},
  'deliver-without-a-worker': {page: '/reference/server/runtime-client/', anchor: 'deduplicate-commands'},
  'related-primitives': {page: '/concepts/client/', anchor: 'when-to-use-a-client'},
};

/** @type {PageWithMovedSections[]} */
const pagesWithMovedSections = [
  {
    path: /^(\/zh-Hans)?\/agent-frameworks\/how-it-works\/?$/,
    sections: agentSessionsMovedSections,
    destinationPath: agentPageDestinationPath,
  },
  {
    path: /^(\/zh-Hans)?\/agent-frameworks\/quick-start\/?$/,
    sections: agentQuickStartMovedSections,
    destinationPath: agentPageDestinationPath,
  },
  {
    path: /^(\/zh-Hans)?\/agent-frameworks\/connectors-as-tools\/?$/,
    sections: connectorToolsMovedSections,
    destinationPath: agentPageDestinationPath,
  },
  {
    path: /^(\/zh-Hans)?\/agent-frameworks\/built-in-agent-loop\/?$/,
    sections: builtInAgentLoopMovedSections,
    destinationPath: agentPageDestinationPath,
  },
  {
    path: /^(.*\/intro\/)compared-to-temporal\/?$/,
    sections: movedSections,
    destinationPath: (match, moved) => `${match[1]}${moved.page}/`,
  },
  {
    path: /^(\/zh-Hans)?\/install\/?$/,
    sections: installMovedSections,
    destinationPath: (match, moved) => `${match[1] ?? ''}${moved.page}`,
  },
  {
    path: /^(\/zh-Hans)?\/concepts\/application\/?$/,
    sections: applicationMovedSections,
    destinationPath: (match, moved) => `${match[1] ?? ''}${moved.page}`,
  },
  {
    path: /^(\/zh-Hans)?\/quick-start\/?$/,
    sections: quickStartMovedSections,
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
  {
    path: /^(\/zh-Hans)?\/concepts\/primitives\/timer\/?$/,
    sections: timerMovedSections,
    destinationPath: (match, moved) => `${match[1] ?? ''}${moved.page}`,
  },
  {
    path: /^(\/zh-Hans)?\/concepts\/client\/?$/,
    sections: clientMovedSections,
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
