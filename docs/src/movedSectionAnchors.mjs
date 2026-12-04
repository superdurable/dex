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
 * @property {boolean} [forwardsKeptAnchors]
 *   Forwards a moved section even though the page keeps a hidden anchor for it.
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
  'pass-services-to-the-flow': {page: '/concepts/flow/', anchor: 'pass-services-to-the-flow'},
  // The old Client page's example and operations live on Client APIs.
  'example': {page: '/reference/server/runtime-client/', anchor: 'example'},
  '示例': {page: '/reference/server/runtime-client/', anchor: 'example'},
  'start-a-flow': {page: '/reference/server/runtime-client/', anchor: 'start-a-flow'},
  '启动-flow': {page: '/reference/server/runtime-client/', anchor: 'start-a-flow'},
  'start-from-an-api-service': {page: '/reference/server/runtime-client/', anchor: 'start-a-flow'},
  'stop-a-flow': {page: '/reference/server/runtime-client/', anchor: 'stop-a-flow'},
  '停止-flow': {page: '/reference/server/runtime-client/', anchor: 'stop-a-flow'},
  'invoke-an-rpc': {page: '/reference/server/runtime-client/', anchor: 'invoke-an-rpc'},
  '调用-rpc': {page: '/reference/server/runtime-client/', anchor: 'invoke-an-rpc'},
  'read-attributes': {page: '/reference/server/runtime-client/', anchor: 'read-attributes'},
  'start-a-flow-from-a-handler': {page: '/concepts/application/', anchor: 'client'},
  'minimal-service': {page: '/reference/server/runtime-client/', anchor: 'start-a-flow'},
  'send-commands-through-rpcs': {page: '/concepts/application/', anchor: 'client'},
  // The Client page merged into this page; its command deduplication moved to Client APIs.
  'inbound-commands': {page: '/reference/server/runtime-client/', anchor: 'deduplicate-commands'},
  'deliver-without-a-worker': {page: '/reference/server/runtime-client/', anchor: 'deduplicate-commands'},
  'task-queues': {page: '/reference/server/workers/', anchor: 'named-task-queues'},
  'capacity-and-shutdown': {page: '/reference/server/workers/', anchor: 'capacity-and-shutdown'},
  '容量和关闭': {page: '/reference/server/workers/', anchor: 'capacity-and-shutdown'},
  'run-in-containers': {page: '/reference/server/workers/', anchor: 'run-in-containers'},
  'test-it': {page: '/reference/cli/', anchor: 'test-your-application'},
};

// The Quick Start dropped its stop-inside-a-Step exercise; Deploy Code Changes owns that behavior.
/** @type {Record<string, MovedSection>} */
const quickStartMovedSections = {
  '6-stop-the-worker-inside-a-step': {page: '/concepts/change-flow-code/', anchor: 'a-worker-crashes-or-stops'},
};

// Agent Quick Start, Add Dex to Your Agent, How Durable Agents Work, and the older Sessions page redirect to
// Use Dex with Agent SDKs; these of their sections moved elsewhere.
/** @type {Record<string, MovedSection>} */
const agentSdksMovedSections = {
  'complete-files': {page: '/reference/agents/frameworks/', anchor: 'complete-files'},
  'web-handler': {page: '/reference/agents/frameworks/', anchor: 'web-handler'},
  'term-map': {page: '/reference/agents/frameworks/', anchor: 'term-map'},
  'what-runs-again': {page: '/reference/agents/failures/', anchor: 'what-runs-again'},
  'latency-and-cost': {page: '/reference/agents/frameworks/', anchor: 'latency-and-cost'},
  'send-a-message-once': {page: '/reference/agents/upgrades/', anchor: 'send-a-message-once'},
  'connector-triggers': {page: '/reference/agents/connector-triggers/', anchor: 'start-and-feed-sessions'},
  'framework-support': {page: '/reference/agents/frameworks/', anchor: 'features-by-harness'},
  'features-by-harness': {page: '/reference/agents/frameworks/', anchor: 'features-by-harness'},
  'how-each-framework-runs-a-turn': {page: '/reference/agents/frameworks/', anchor: 'how-each-framework-runs-a-turn'},
  'limits': {page: '/reference/agents/frameworks/', anchor: 'limits'},
  'in-depth': {page: '/agent-frameworks/', anchor: 'pages'},
  'sessions': {page: '/agent-frameworks/agent-sdks/', anchor: 'how-it-works'},
  'tool-calls': {page: '/agent-frameworks/agent-sdks/', anchor: 'give-each-tool-a-policy'},
  'approvals': {page: '/reference/agents/approvals/'},
  'connectors': {page: '/agent-frameworks/connectors-as-tools/'},
};

// Tool Calls and Approvals redirects to the Approvals reference; its policy and outcome sections moved elsewhere.
/** @type {Record<string, MovedSection>} */
const toolCallsMovedSections = {
  'tool-policies-and-approvals': {page: '/agent-frameworks/agent-sdks/', anchor: 'give-each-tool-a-policy'},
  'effect-classes': {page: '/agent-frameworks/agent-sdks/', anchor: 'give-each-tool-a-policy'},
  'tool-call-outcomes': {page: '/reference/agents/failures/', anchor: 'tool-call-outcomes'},
  'tool-runs-twice': {page: '/reference/agents/failures/', anchor: 'tool-runs-twice'},
  'reconcile-outcome-unknown': {page: '/reference/agents/failures/', anchor: 'reconcile-outcome-unknown'},
  'next': {page: '/agent-frameworks/agent-sdks/', anchor: 'next'},
};

// Run Agents in Production redirects to the Production checklist; its other sections moved elsewhere.
/** @type {Record<string, MovedSection>} */
const agentProductionMovedSections = {
  'rpcs-during-a-deploy': {page: '/reference/agents/upgrades/', anchor: 'rpcs-during-a-deploy'},
  'send-a-message-once': {page: '/reference/agents/upgrades/', anchor: 'send-a-message-once'},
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

// Built-in Agent Loop redirects to Dex Agent Framework; these of its sections moved to the reference.
/** @type {Record<string, MovedSection>} */
const builtInAgentLoopMovedSections = {
  'approve-in-dex-web': {page: '/reference/agents/approvals/', anchor: 'approve-in-dex-web'},
  'session-access': {page: '/reference/agents/dex-agent-framework/', anchor: 'session-access'},
  'limits': {page: '/reference/agents/dex-agent-framework/', anchor: 'limits'},
  'offer-connector-tools': {page: '/agent-frameworks/connectors-as-tools/', anchor: 'connect-connectors'},
  'connector-tool-calls': {page: '/reference/agents/connector-tools/', anchor: 'framework-adapters'},
  'configure-connector-connection': {page: '/reference/agents/connector-tools/', anchor: 'connector-tools-connection'},
};

// The Agents CLI reference split into pages; these sections left its first page.
/** @type {Record<string, MovedSection>} */
const agentsCliMovedSections = {
  'first-run': {page: '/reference/agents/cli-first-run/'},
  'dex-server': {page: '/reference/agents/cli-first-run/', anchor: 'dex-server'},
  'remote-server': {page: '/reference/agents/cli-first-run/', anchor: 'remote-server'},
  'payload-encryption': {page: '/reference/agents/cli-payload-encryption/'},
  'payload-key-file-care': {page: '/reference/agents/cli-payload-encryption/', anchor: 'payload-key-file-care'},
  'payload-encryption-effects': {page: '/reference/agents/cli-payload-encryption/', anchor: 'payload-encryption-effects'},
  'payload-encryption-errors': {page: '/reference/agents/cli-payload-encryption/', anchor: 'payload-encryption-errors'},
  'configuration': {page: '/reference/agents/cli-configuration/', anchor: 'configuration'},
  'harness-options': {page: '/reference/agents/cli-configuration/', anchor: 'harness-options'},
  'session-settings': {page: '/reference/agents/cli-configuration/', anchor: 'session-settings'},
  'model-and-effort': {page: '/reference/agents/cli-configuration/', anchor: 'model-and-effort'},
  'chat': {page: '/reference/agents/cli-chat/', anchor: 'chat'},
  'terminal-ui': {page: '/reference/agents/cli-chat/', anchor: 'terminal-ui'},
  'plain-chat': {page: '/reference/agents/cli-chat/', anchor: 'plain-chat'},
  'resume': {page: '/reference/agents/cli-chat/', anchor: 'resume'},
  'other-environments': {page: '/reference/agents/cli-chat/', anchor: 'other-environments'},
  'one-terminal-per-session': {page: '/reference/agents/cli-chat/', anchor: 'one-terminal-per-session'},
  'fork': {page: '/reference/agents/cli-chat/', anchor: 'fork'},
  'local-tools': {page: '/reference/agents/cli-tools/', anchor: 'local-tools'},
  'approval-modes': {page: '/reference/agents/cli-tools/', anchor: 'approval-modes'},
  'harness-tools': {page: '/reference/agents/cli-tools/', anchor: 'harness-tools'},
  'connectors': {page: '/reference/agents/cli-tools/', anchor: 'connectors'},
  'mcp-servers': {page: '/reference/agents/cli-tools/', anchor: 'mcp-servers'},
  'images': {page: '/reference/agents/cli-tools/', anchor: 'images'},
};

// Link text for the fallback links that a page with kept anchors shows for each moved section.
/** @type {Record<string, string>} */
const agentsCliMovedSectionTitles = {
  'first-run': 'First run',
  'dex-server': 'First run: The local Dex server',
  'remote-server': 'First run: Run against a remote Dex server',
  'payload-encryption': 'Payload encryption',
  'payload-key-file-care': 'Payload encryption: Key file care',
  'payload-encryption-effects': 'Payload encryption: What encryption changes',
  'payload-encryption-errors': 'Payload encryption: Errors',
  'configuration': 'Configuration: The configuration file',
  'harness-options': 'Configuration: Harness options',
  'session-settings': 'Configuration: Session settings',
  'model-and-effort': 'Configuration: Model and reasoning effort',
  'chat': 'Chat and resume: The chat',
  'terminal-ui': 'Chat and resume: The terminal UI',
  'plain-chat': 'Chat and resume: The plain chat',
  'resume': 'Chat and resume: Resume a session',
  'other-environments': 'Chat and resume: Sessions in other environments',
  'one-terminal-per-session': 'Chat and resume: One terminal per session',
  'fork': 'Chat and resume: Fork a session',
  'local-tools': 'Tools: Workspace and local tools',
  'approval-modes': 'Tools: Approval modes',
  'harness-tools': 'Tools: Harnesses with their own tools',
  'connectors': 'Tools: Connectors',
  'mcp-servers': 'Tools: Remote MCP servers',
  'images': 'Tools: Images',
};

// The Framework adapters page's Dex Agent Framework section is its own reference page.
/** @type {Record<string, MovedSection>} */
const frameworksMovedSections = {
  'built-in-agent-loop': {page: '/reference/agents/dex-agent-framework/'},
};

/**
 * The moved sections that a reference page keeps anchors for, by the `page` prop of KeptSectionAnchors.
 *
 * @type {Record<string, {sections: Record<string, MovedSection>; titles: Record<string, string>}>}
 */
export const keptSectionAnchors = {
  'agents-cli': {sections: agentsCliMovedSections, titles: agentsCliMovedSectionTitles},
  'agents-frameworks': {
    sections: frameworksMovedSections,
    titles: {'built-in-agent-loop': 'Dex Agent Framework reference'},
  },
};

// Destination pages whose FrameworkTabs read ?framework=, so a forward keeps the reader's agent SDK.
const pagesWithFrameworkTabs = new Set([
  '/agent-frameworks/agent-sdks/',
  '/agent-frameworks/connectors-as-tools/',
  '/reference/agents/frameworks/',
  '/reference/agents/connector-tools/',
  '/use-cases/order-support-agent/',
]);

/**
 * Builds a moved section's path on the same locale prefix as the old page; the reference is served under both.
 *
 * @param {RegExpExecArray} match
 * @param {MovedSection} moved
 * @returns {string} The destination path without its fragment.
 */
function samePrefixDestinationPath(match, moved) {
  return `${match[1] ?? ''}${moved.page}`;
}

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
  // Server Failover kept the server events; Worker stops and deploys moved to Deploy Code Changes.
  'a-worker-crashes-or-stops': {page: '/concepts/change-flow-code/', anchor: 'a-worker-crashes-or-stops'},
  'you-deploy-new-code': {page: '/concepts/change-flow-code/', anchor: 'you-deploy-new-code'},
  'you-change-waitfor-code': {page: '/concepts/change-flow-code/', anchor: 'apply-new-waitfor-code'},
  'you-run-time-travel': {page: '/components/operate-and-debug/', anchor: 'time-travel'},
};

// The Timer page's business-deadline rule moved to the server data reference.
/** @type {Record<string, MovedSection>} */
const timerMovedSections = {
  'anchor-a-deadline-to-a-business-time': {page: '/reference/server/runtime-data/', anchor: 'timer-business-deadline'},
};
// The Components page merged into the Production operations overview.
/** @type {Record<string, MovedSection>} */
const componentsMovedSections = {
  'next': {page: '/components/', anchor: 'run-in-production'},
};

// The Step page's keyless API rules moved to the Execute failure recovery pattern.
/** @type {Record<string, MovedSection>} */
const stepMovedSections = {
  'keyless-api-calls': {page: '/design-patterns/failure-handling/execute-failure-recovery/', anchor: 'keyless-api-calls'},
};

// Decision with Deadline split its response window and locked rounds into their own pages.
/** @type {Record<string, MovedSection>} */
const decisionWithDeadlineMovedSections = {
  'close-the-response-window': {page: '/design-patterns/external-interaction/response-window/', anchor: 'how-it-works'},
  'arbitrate-by-business-priority': {page: '/design-patterns/external-interaction/locked-decision-rounds/', anchor: 'arbitrate-by-business-priority'},
  'locked-round': {page: '/design-patterns/external-interaction/locked-decision-rounds/', anchor: 'how-it-works'},
};
// The four skill pages merged into Agent skills; their redirects keep the hash and land here.
/** @type {Record<string, MovedSection>} */
const agentSkillsMovedSections = {
  'install-and-use': {page: '/build-with-ai/agent-skills/', anchor: 'install-and-use-dex-skills'},
  'relationship-to-the-other-skills': {page: '/build-with-ai/agent-skills/', anchor: 'whats-included'},
  'when-to-use-it': {page: '/build-with-ai/agent-skills/', anchor: 'dex-app-builder'},
  'get-started-with-dex': {page: '/build-with-ai/agent-skills/', anchor: 'dex-app-builder'},
  'workflow': {page: '/build-with-ai/agent-skills/', anchor: 'dex-app-builder'},
  '1-confirm-the-business-process': {page: '/build-with-ai/agent-skills/', anchor: 'dex-app-builder'},
  '2-design-and-implement-the-backend': {page: '/build-with-ai/agent-skills/', anchor: 'dex-app-builder'},
  '3-design-and-implement-the-flow': {page: '/build-with-ai/agent-skills/', anchor: 'dex-app-builder'},
  '3-verify-and-hand-off': {page: '/build-with-ai/agent-skills/', anchor: 'dex-app-builder'},
  '4-verify-and-hand-off': {page: '/build-with-ai/agent-skills/', anchor: 'dex-app-builder'},
  '2-choose-the-application-surface': {page: '/build-with-ai/agent-skills/', anchor: 'dex-app-builder'},
  'ui-and-connectors-are-optional': {page: '/build-with-ai/agent-skills/', anchor: 'dex-app-builder'},
  'sdk-work': {page: '/build-with-ai/agent-skills/', anchor: 'dex-app-builder'},
  'version-and-source-authority': {page: '/build-with-ai/agent-skills/', anchor: 'dex-app-builder'},
  'model-implement-and-verify': {page: '/build-with-ai/agent-skills/', anchor: 'dex-app-builder'},
  'diagnostics-and-operations': {page: '/build-with-ai/agent-skills/', anchor: 'dex-app-builder'},
  'expected-result': {page: '/build-with-ai/agent-skills/', anchor: 'dex-app-builder'},
  'where-the-former-sections-moved': {page: '/build-with-ai/agent-skills/', anchor: 'dex-app-builder'},
  'model-before-implementation': {page: '/build-with-ai/agent-skills/', anchor: 'dex-app-builder'},
  'implementation-and-verification': {page: '/build-with-ai/agent-skills/', anchor: 'dex-app-builder'},
  'how-connector-gaps-are-handled': {page: '/build-with-ai/agent-skills/', anchor: 'dex-connector-contributor'},
  'scope-and-source-requirements': {page: '/build-with-ai/agent-skills/', anchor: 'dex-connector-contributor'},
  'repository-and-fork-workflow': {page: '/build-with-ai/agent-skills/', anchor: 'dex-connector-contributor'},
  'contribution-workflow': {page: '/build-with-ai/agent-skills/', anchor: 'dex-connector-contributor'},
  'durability-and-security-boundaries': {page: '/build-with-ai/agent-skills/', anchor: 'dex-connector-contributor'},
  'example-and-verification-gates': {page: '/build-with-ai/agent-skills/', anchor: 'dex-connector-contributor'},
  'relationship-to-app-builder': {page: '/build-with-ai/agent-skills/', anchor: 'dex-connector-contributor'},
};
/** @type {PageWithMovedSections[]} */
const pagesWithMovedSections = [
  {
    path: /^(\/zh-Hans)?\/components\/?$/,
    sections: componentsMovedSections,
    destinationPath: (match, moved) => `${match[1] ?? ''}${moved.page}`,
  },
  {
    path: /^(\/zh-Hans)?\/concepts\/step\/?$/,
    sections: stepMovedSections,
    destinationPath: (match, moved) => `${match[1] ?? ''}${moved.page}`,
  },
  {
    path: /^(\/zh-Hans)?\/build-with-ai\/agent-skills\/?$/,
    sections: agentSkillsMovedSections,
    destinationPath: (match, moved) => `${match[1] ?? ''}${moved.page}`,
  },
  {
    path: /^(\/zh-Hans)?\/agent-frameworks\/agent-sdks\/?$/,
    sections: agentSdksMovedSections,
    destinationPath: agentPageDestinationPath,
  },
  {
    path: /^(\/zh-Hans)?\/reference\/agents\/approvals\/?$/,
    sections: toolCallsMovedSections,
    destinationPath: agentPageDestinationPath,
  },
  {
    path: /^(\/zh-Hans)?\/components\/production\/?$/,
    sections: agentProductionMovedSections,
    destinationPath: agentPageDestinationPath,
  },
  {
    path: /^(\/zh-Hans)?\/agent-frameworks\/connectors-as-tools\/?$/,
    sections: connectorToolsMovedSections,
    destinationPath: agentPageDestinationPath,
  },
  {
    path: /^(\/zh-Hans)?\/agent-frameworks\/dex-agent-framework\/?$/,
    sections: builtInAgentLoopMovedSections,
    destinationPath: agentPageDestinationPath,
  },
  {
    path: /^(\/zh-Hans)?\/reference\/agents\/cli\/?$/,
    sections: agentsCliMovedSections,
    destinationPath: samePrefixDestinationPath,
    // Released change logs still link these anchors, so the page keeps them with fallback links.
    forwardsKeptAnchors: true,
  },
  {
    path: /^(\/zh-Hans)?\/reference\/agents\/frameworks\/?$/,
    sections: frameworksMovedSections,
    destinationPath: samePrefixDestinationPath,
    forwardsKeptAnchors: true,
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
    path: /^(\/zh-Hans)?\/design-patterns\/external-interaction\/decision-with-deadline\/?$/,
    sections: decisionWithDeadlineMovedSections,
    destinationPath: (match, moved) => `${match[1] ?? ''}${moved.page}`,
  },
];

/**
 * Returns where a link to a moved section should go.
 *
 * @param {string} pathname
 * @param {string} hash
 * @param {string} [search] The old URL's query; its SDK choice is kept, and its framework choice when the
 *   destination reads it.
 * @returns {string | undefined} The destination path with its query and fragment, or undefined when the route or
 *   fragment has no move.
 */
export function movedSectionDestination(pathname, hash, search = '') {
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
    const destinationPath = page.destinationPath(match, moved);
    const oldQuery = new URLSearchParams(search);
    const keptQuery = new URLSearchParams();
    // Every page reads ?sdk= (clientModules/sdkFromQuery.ts); only some read ?framework=.
    const sdk = oldQuery.get('sdk');
    if (sdk) keptQuery.set('sdk', sdk);
    const framework = oldQuery.get('framework');
    if (framework && pagesWithFrameworkTabs.has(destinationPath.replace(/^\/zh-Hans/, ''))) {
      keptQuery.set('framework', framework);
    }
    const query = keptQuery.toString() ? `?${keptQuery}` : '';
    return `${destinationPath}${query}${moved.anchor ? `#${moved.anchor}` : ''}`;
  }
  return undefined;
}

/**
 * Sends a link to a moved section to its new page and anchor.
 *
 * @param {{location: {pathname: string; hash: string; search?: string}}} route
 * @returns {void}
 */
export function onRouteDidUpdate({location}) {
  const destination = movedSectionDestination(location.pathname, location.hash, location.search);
  if (!destination) return;
  const forwardsKeptAnchors = pagesWithMovedSections.some(
    (page) => page.forwardsKeptAnchors && page.path.test(location.pathname));
  // A section that still exists on this page keeps its own anchor.
  if (!forwardsKeptAnchors && document.getElementById(decodeURIComponent(location.hash.slice(1)))) return;
  window.location.replace(destination);
}
