// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Super Durable Source License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Super-Durable-1.0

import assert from 'node:assert/strict';
import {access, readFile, readdir} from 'node:fs/promises';
import {dirname, join, relative, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {unified} from 'unified';
import remarkParse from 'remark-parse';
import remarkMdx from 'remark-mdx';
import remarkFrontmatter from 'remark-frontmatter';
import remarkGfm from 'remark-gfm';
import {frameworkMarkdownPath, frameworkOrder, languageMarkdownPath, prepareSource, sdkOrder} from '../plugins/markdown-export/export.mjs';
import {markdownPath} from '../src/markdownPath.mjs';
import './markdown-export.mjs';
import {readReferenceDocuments, compareVersions} from '../scripts/snapshot-reference.mjs';
import {
  apiEntryPaths, auditApiReferenceIndexPages, auditApiReferences, auditPythonGenerationLocks, isApiReferenceVersionPath,
} from './api-reference-smoke.mjs';
import './api-reference-redirect.mjs';

const siteOrigin = 'https://docs.superdurable.io';

// The generated API pages are built at deploy time, so a page below a retained version cannot be checked here.
function isRetainedApiReferencePath(pathname) {
  return [...apiEntryPaths].some((entryPath) => pathname.startsWith(entryPath));
}
const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'build');
const docsRoot = join(root, '..');
const redirectsPath = join(root, '..', 'redirects.json');
const latestReferenceVersions = JSON.parse(await readFile(join(docsRoot, 'reference/versions.json'), 'utf8'));
const referenceVersions = new Map();
for (const [component, latest] of Object.entries(latestReferenceVersions)) {
  let snapshots;
  try {
    snapshots = JSON.parse(await readFile(join(docsRoot, `reference-${component}_versions.json`), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    snapshots = [];
  }
  const archived = snapshots.filter((version) => version !== latest);
  assert.deepEqual(snapshots, [...new Set(snapshots)].sort((first, second) => compareVersions(second, first)));
  referenceVersions.set(component, ['current', ...archived]);
  for (const version of ['current', ...archived]) {
    const sourceDirectory = version === 'current' ? join(docsRoot, 'reference', component)
      : join(docsRoot, `reference-${component}_versioned_docs/version-${version}`);
    for (const document of await readReferenceDocuments(sourceDirectory)) {
      for (const localePrefix of ['', 'zh-Hans/']) {
        const versionPrefix = version === 'current' ? '' : `${version}/`;
        await access(join(root, `${localePrefix}reference/${component}/${versionPrefix}${document.slug}`, 'index.html'));
      }
    }
  }
}
const redirectRules = JSON.parse(await readFile(redirectsPath, 'utf8'));
const expectedRedirects = new Map(
  redirectRules.map(({from, to}) => [
    routeWithTrailingSlash(from),
    redirectTargetWithTrailingSlash(to),
  ]),
);
// Each normalized source appears once, and no target path is itself a source.
assert.equal(expectedRedirects.size, redirectRules.length, 'redirect sources must be unique');
for (const [from, to] of expectedRedirects) {
  const targetRoute = routeWithTrailingSlash(new URL(to).pathname);
  assert.equal(expectedRedirects.has(targetRoute), false, `${from} redirects to the redirect source ${targetRoute}`);
}

const home = await readFile(join(root, 'index.html'), 'utf8');
const cloud = await readFile(join(root, 'cloud', 'index.html'), 'utf8');
const cron = await readFile(join(root, 'design-patterns', 'durable-timer', 'cron-schedule', 'index.html'), 'utf8');
const quickStart = await readFile(join(root, 'quick-start', 'index.html'), 'utf8');
const components = await readFile(join(root, 'production-operations', 'index.html'), 'utf8');
const referenceLanding = await readFile(join(root, 'reference', 'index.html'), 'utf8');
const zhReferenceLanding = await readFile(join(root, 'zh-Hans', 'reference', 'index.html'), 'utf8');
const serverReference = await readFile(join(root, 'reference', 'server', 'workers', 'index.html'), 'utf8');
const zhServerReference = await readFile(join(root, 'zh-Hans', 'reference', 'server', 'workers', 'index.html'), 'utf8');
const serverTransition = await readFile(join(root, 'production', 'server-zd-operations', 'index.html'), 'utf8');
const zhPullWorkersTransition = await readFile(
  join(root, 'zh-Hans', 'production', 'pull-workers', 'index.html'),
  'utf8',
);
const dexSkills = await readFile(join(root, 'agent-skills', 'index.html'), 'utf8');
const connector = await readFile(join(root, 'concepts', 'connector', 'index.html'), 'utf8');
const zhCron = await readFile(join(root, 'zh-Hans', 'design-patterns', 'durable-timer', 'cron-schedule', 'index.html'), 'utf8');
const zhDexSkills = await readFile(join(root, 'zh-Hans', 'agent-skills', 'index.html'), 'utf8');
const zhConnector = await readFile(join(root, 'zh-Hans', 'concepts', 'connector', 'index.html'), 'utf8');
const zhQuickStart = await readFile(join(root, 'zh-Hans', 'quick-start', 'index.html'), 'utf8');
const zhSubflow = await readFile(join(root, 'zh-Hans', 'concepts', 'primitives', 'subflow', 'index.html'), 'utf8');
const dexSkillHostTabsSource = await readFile(join(docsRoot, 'src', 'components', 'DexSkillHostTabs.tsx'), 'utf8');
const dexSkillHostData = JSON.parse(await readFile(join(docsRoot, 'src', 'data', 'dex-skill-hosts.json'), 'utf8'));
const dexSkillSourcePaths = [
  join(docsRoot, 'content', 'build-with-ai', 'agent-skills.mdx'),
  join(
    docsRoot,
    'i18n',
    'zh-Hans',
    'docusaurus-plugin-content-docs',
    'current',
    'build-with-ai',
    'agent-skills.mdx',
  ),
];
const dexSkillSources = await Promise.all(dexSkillSourcePaths.map((filePath) => readFile(filePath, 'utf8')));

assert.doesNotMatch(home, /Toggle color theme/);
assert.doesNotMatch(home, /github-star-link|github-star-stat|Book a call|Book a demo/);
assert.doesNotMatch(home, /fonts\.googleapis\.com/);

// Row 1: the wordmark (to superdurable.io), search, icon-only links, and the Cloud sign-up button. Row 2: four section tabs.
const headerIconLinks = [
  ['Discord', 'https://discord.gg/V9cMHXts98'],
  ['GitHub', 'https://github.com/superdurable/dex'],
];
const signUpCloud = '<a class="sd-button sd-button-primary sd-button-small sd-signup" href="https://dex.superdurable.io/register">Sign up Cloud</a>';
const header = home.match(/<header class="[^"]*\bsd-header\b[\s\S]*?<\/header>/)?.[0] ?? '';
assert.doesNotMatch(header, /target=|superdurable\.ai/);
assert.doesNotMatch(header, /Dex Connectors|>Blog<|>About<|Log in|dex-cloud/);
assert.match(header, /<a class="sd-wordmark" aria-label="Super Durable home" href="https:\/\/superdurable\.io\/">[\s\S]*?<span>Super Durable<\/span><\/a>/);
assert.match(header, /<div class="sd-header-search"><div class="navbar__search[^"]*"[^>]*>[\s\S]*?<input placeholder="Search…"/);
const desktopActions = header.match(/<div class="sd-header-actions">[\s\S]*?<\/div><details class="sd-mobile-menu">/)?.[0] ?? '';
assert.match(desktopActions, /^<div class="sd-header-actions"><a class="sd-icon-link"/);
assert.doesNotMatch(desktopActions, /sd-locale/);
assert.match(desktopActions, /<button type="button" class="clean-btn sd-icon-link sd-theme-toggle" aria-label="Switch between light and dark"/);
assert.ok(desktopActions.includes(`</button>${signUpCloud}</div>`), 'the Cloud sign-up button ends the desktop actions');
assert.deepEqual(
  [...desktopActions.matchAll(/<a class="sd-icon-link" href="([^"]*)" aria-label="([^"]*)" title="\2">/g)].map((match) => [match[2], match[1]]),
  headerIconLinks,
);
const mobileMenu = header.match(/<details class="sd-mobile-menu">[\s\S]*?<\/details>/)?.[0] ?? '';
assert.match(mobileMenu, /<summary>Menu<\/summary>/);
assert.deepEqual(
  [...mobileMenu.matchAll(/<a class="sd-mobile-icon-link" href="([^"]*)">(?:<svg[\s\S]*?<\/svg>)([^<]*)<\/a>/g)].map((match) => [match[2], match[1]]),
  headerIconLinks,
);
assert.ok(mobileMenu.includes(signUpCloud), 'the mobile menu has the Cloud sign-up button');
assert.doesNotMatch(mobileMenu, /sd-locale/);
const headerTabs = header.match(/<nav class="sd-tabs" aria-label="Docs sections">[\s\S]*?<\/details><\/div><\/nav>/)?.[0] ?? '';
assert.deepEqual(
  [...headerTabs.matchAll(/<a class="sd-tab[^"]*"[^>]*? href="([^"]*)"[^>]*>(?:<svg[\s\S]*?<\/svg>)([^<]*)<\/a>/g)].map((match) => [match[2], match[1]]),
  [['Home', '/'], ['Quick Start', '/quick-start/'], ['AI Agents', '/build-ai-agents/'], ['Examples', '/examples/']],
);
assert.match(headerTabs, /<a class="sd-tab sd-tab--active" aria-current="page" href="\/">/);
// A page that no tab covers marks no tab active.
const cronTabLinks = [...(cron.match(/<nav class="sd-tabs"[\s\S]*?<\/nav>/)?.[0] ?? '').matchAll(/<a class="sd-tab[^"]*"[^>]*>/g)].map((match) => match[0]);
assert.equal(cronTabLinks.length, 4, 'the tab row has four tabs');
for (const tabLink of cronTabLinks) assert.doesNotMatch(tabLink, /sd-tab--active|aria-current/);
// The language switch sits at the end of the tab row and names the current language.
assert.match(headerTabs, /<\/div><details class="sd-locale"><summary class="sd-locale-summary" aria-label="Language: English">[\s\S]*?<span>English<\/span>/);

const footer = home.match(/<footer class="theme-layout-footer footer[\s\S]*?<\/footer>/)?.[0] ?? '';
assert.match(footer, /company-footer-brand[\s\S]*?>Super Durable</);
assert.match(footer, /company-footer-bottom/);
assert.match(footer, />Products</);
assert.match(footer, />Developers</);
assert.match(footer, />Company</);
assert.match(footer, />Legal</);
assert.match(footer, /href="https:\/\/superdurable\.io\/dex-cloud\/"[^>]*>Dex Cloud</);
assert.match(footer, /href="https:\/\/github\.com\/superdurable\/dex"[^>]*>GitHub</);
assert.match(footer, /href="\/reference\/dex-app\/manifest\/?"[^>]*>App structure</);
assert.doesNotMatch(footer, /Dex Engine|Sign up/);
assert.match(footer, /href="\/quick-start\/"/);
assert.match(footer, /href="https:\/\/superdurable\.io\/about\/#contact"/);
assert.match(footer, /Super Durable, Inc\./);
assert.doesNotMatch(footer, /superdurable\.ai|target="_blank"/);
assert.doesNotMatch(footer, /Process-centric apps|Simple, reliable|>Team<|Book a/);
assert.match(home, /English/);
assert.match(home, /简体中文/);
// The header's Quick Start tab opens the Quick Start page.
assert.doesNotMatch(home, /href="\/get-started\/"/);
assert.match(home, /href="\/quick-start\/"[^>]*>(?:(?!<\/a>)[\s\S])*Quick Start<\/a>/);
// The aria-label is translated, so the sidebar is found by its menu class.
const sidebarOf = (html) => html.match(/<nav aria-label="[^"]*" class="menu [^"]*"[\s\S]*?<\/nav>/)?.[0] ?? '';
// The sidebar's links and group header buttons of a page, in order, as [label, href, attributes].
const sidebarLinks = (html) => [...sidebarOf(html).matchAll(/<(a|button)\b([^>]*)>([\s\S]*?)<\/\1>/g)]
  .map(([, , attributes, body]) => [htmlText(body).trim(), attributeValue(`<a ${attributes}>`, 'href'), attributes]);
// Each rendered sidebar group as {label, header, links}: its header tag and its direct list's links [text, href].
function sidebarGroups(sidebarHtml) {
  const groups = [];
  // The body stops at the header's own closing tag, so a collapsed group never swallows the next header.
  const headerPattern = /(<(?:a|button)\b[^>]*menu__link--sublist[^>]*>)((?:(?!<\/?(?:a|button)\b)[\s\S])*)<\/(?:a|button)><\/div><ul class="menu__list">/g;
  for (const [match, header, body] of sidebarHtml.matchAll(headerPattern)) {
    const links = [];
    let depth = 0;
    const listHtml = sidebarHtml.slice(sidebarHtml.indexOf(match) + match.length);
    for (const [token, anchorTag, anchorBody] of listHtml.matchAll(/<ul\b[^>]*>|<\/ul>|(<a\b[^>]*>)([\s\S]*?)<\/a>/g)) {
      if (token.startsWith('</ul')) {
        if (depth === 0) break;
        depth -= 1;
      } else if (token.startsWith('<ul')) {
        depth += 1;
      } else if (depth === 0) {
        links.push([htmlText(anchorBody).trim(), attributeValue(anchorTag, 'href')]);
      }
    }
    groups.push({label: htmlText(body).trim(), header, links});
  }
  return groups;
}
const cronSidebar = sidebarOf(cron);
assert.ok(cronSidebar, 'a docs page has a sidebar menu');
assert.doesNotMatch(cronSidebar, /href="\/get-started\/"/);
// A group header only expands and collapses, even before hydration: it is a button with no href. Developer
// Reference components are groups too; each one's index page is its Overview item.
for (const page of [cron, zhCron, quickStart, zhQuickStart]) {
  const headers = sidebarLinks(page).filter(([, , attributes]) => /menu__link--sublist/.test(attributes));
  assert.ok(headers.length >= 8, 'the sidebar must render its group headers');
  for (const [label, href, attributes] of headers) {
    assert.equal(href, undefined, `the sidebar group header ${label} navigates to ${href}`);
    assert.match(attributes, /type="button"/, `the sidebar group header ${label} must be a button`);
    assert.match(attributes, /menu__link--sublist-caret/, `the sidebar group header ${label} needs its caret`);
  }
}
// An overview page's search path names its group, never its own Overview item.
for (const [page, searchPath] of [['concepts', 'Concepts'], ['zh-Hans/concepts', '概念'],
  ['design-patterns/durable-timer/cron-schedule', 'Design Patterns › Durable Timer'],
  ['zh-Hans/design-patterns/durable-timer/cron-schedule', '设计模式 › 持久化定时器']]) {
  const html = await readFile(join(root, ...page.split('/'), 'index.html'), 'utf8');
  const actual = html.match(/data-search-path="">([^<]*)</)?.[1];
  assert.equal(actual && htmlText(actual), searchPath, `${page} has the search path ${actual}`);
}
// The page a group header used to open is the group's first item, labeled Overview.
const groupFirstItems = [
  [cron, 'Design Patterns', ['Overview', '/design-patterns/']],
  // Collapsed groups render no items, so the Evaluate Dex check reads a page inside that group.
  [await readFile(join(root, 'evaluate-dex', 'limits', 'index.html'), 'utf8'), 'Evaluate Dex', ['Overview', '/evaluate-dex/']],
  [await readFile(join(root, 'zh-Hans', 'evaluate-dex', 'limits', 'index.html'), 'utf8'), '评估 Dex', ['概览', '/zh-Hans/evaluate-dex/']],
  [quickStart, 'Start here', ['Overview', '/']],
  [zhQuickStart, '从这里开始', ['概览', '/zh-Hans/']],
];
for (const [page, group, [label, href]] of groupFirstItems) {
  const links = sidebarLinks(page);
  const headerAt = links.findIndex(([text]) => text === group);
  assert.notEqual(headerAt, -1, `the sidebar lacks the ${group} group`);
  assert.deepEqual(links[headerAt + 1]?.slice(0, 2), [label, href], `${group} must start with its ${label} item`);
}
assert.deepEqual(
  sidebarLinks(quickStart).slice(1, 5).map(([text, href]) => [text, href]),
  [['Overview', '/'], ['Install', '/install/'], ['Quick Start', '/quick-start/'], ['Agent skills', '/agent-skills/']],
  'Start here lists the home page, Install, the Quick Start, and Agent skills',
);

// The top-level sidebar items, in order, in both locales. Only level-1 entries count.
const topLevelSidebarLabels = (html) => [...sidebarOf(html).matchAll(
  /<li class="[^"]*theme-doc-sidebar-item-(?:category|link)-level-1[^"]*"[^>]*>(?:<div[^>]*>)?<(a|button)\b[^>]*>([\s\S]*?)<\/\1>/g,
)].map(([, , body]) => htmlText(body).trim());
assert.deepEqual(topLevelSidebarLabels(cron), ['Start here', 'Concepts', 'Build AI Agents', 'Design Patterns',
  'Examples', 'Production operations', 'Evaluate Dex', 'Developer Reference', 'Glossary']);
assert.deepEqual(topLevelSidebarLabels(zhCron), ['从这里开始', '概念', '构建 AI Agent', '设计模式', '示例', '生产运维',
  '评估 Dex', '开发者参考', '术语表']);
for (const retiredLabel of ['Agent Skills', 'Agent Frameworks', 'Product Examples', 'Intro and Quick Start', 'Durable Agents',
  'Run Dex', 'Build workflows', 'Primitives', 'Running Dex in Depth', 'Agents in Depth', 'Dex Skills in Depth', 'Help', 'Build with AI']) {
  assert.ok(!cronSidebar.includes(`>${retiredLabel}<`), `Retired sidebar label still present: ${retiredLabel}`);
}
for (const retiredLabel of ['运行 Dex', '持久化 Agent', '帮助', '构建工作流', '使用 AI 构建']) {
  assert.ok(!sidebarOf(zhCron).includes(`>${retiredLabel}<`), `Retired sidebar label still present: ${retiredLabel}`);
}
// The renamed overview pages carry their group's name as their title.
for (const [page, title] of [['production-operations', 'Production operations'], ['zh-Hans/production-operations', '生产运维'],
  ['build-ai-agents', 'Build AI Agents'], ['zh-Hans/build-ai-agents', '构建 AI Agent']]) {
  const html = await readFile(join(root, ...page.split('/'), 'index.html'), 'utf8');
  assert.match(html, new RegExp(`<h1[^>]*>${title}</h1>`), `${page} must be titled ${title}`);
}
// The production page is titled as a checklist in both locales.
for (const [page, title] of [['production-operations/production-checklist', 'Production checklist'],
  ['zh-Hans/production-operations/production-checklist', '生产环境检查清单']]) {
  const html = await readFile(join(root, ...page.split('/'), 'index.html'), 'utf8');
  assert.match(html, new RegExp(`<h1[^>]*>${title}</h1>`), `${page} must be titled ${title}`);
}

const zhHome = await readFile(join(root, 'zh-Hans', 'index.html'), 'utf8');
for (const page of [home, zhHome, cron, zhCron]) {
  assert.match(page, /<a class="sd-icon-link" href="https:\/\/github\.com\/superdurable\/dex"/);
  assert.match(page, /<nav class="sd-tabs"/);
}
assert.match(zhHome, /<a class="sd-tab sd-tab--active" aria-current="page" href="\/zh-Hans\/">(?:<svg[\s\S]*?<\/svg>)首页<\/a>/);
// Both home pages are splash pages without a sidebar or a table of contents.
for (const splashPage of [home, zhHome]) {
  assert.doesNotMatch(splashPage, /theme-doc-sidebar-container|theme-doc-toc-(desktop|mobile)/);
}
const homeMarkdownPrompt = JSON.parse(await readFile(join(docsRoot, 'src/data/agent-onboarding-prompt.json'), 'utf8')).prompt;
for (const markdownPath of [join(root, 'index.md'), join(root, 'zh-Hans', 'index.md')]) {
  const exportedHome = await readFile(markdownPath, 'utf8');
  const promptBlocks = [...exportedHome.matchAll(/```text\n([\s\S]*?)\n```/g)].filter((match) => match[1] === homeMarkdownPrompt);
  assert.equal(promptBlocks.length, 1, `${markdownPath} has one prompt text block`);
  const promptLinks = [...exportedHome.matchAll(/\]\((https:\/\/(?:chatgpt\.com\/|claude\.ai\/new)\?q=[^)]*)\)/g)].map((match) => match[1]);
  assert.equal(promptLinks.length, 2, `${markdownPath} has two chat assistant links`);
  for (const promptLink of promptLinks) assert.equal(decodeURIComponent(new URL(promptLink).search.slice(3)), homeMarkdownPrompt);
}
assert.match(zhHome, /English/);
assert.match(zhHome, /简体中文/);
assert.doesNotMatch(zhHome, /superdurable\.ai/);
for (const label of ['首页', '菜单', '文档', '快速开始', 'AI Agents', '示例', '产品', '开发者', '公司', '引擎对比', '联系我们']) {
  assert.ok(zhHome.includes(label), `Missing Chinese shell label: ${label}`);
}
assert.match(zhHome, /href="\/zh-Hans\/quick-start\/"/);

assert.match(cloud, /Dex Cloud \/ BYOC/);
assert.match(cloud, /Coming Soon/);
assert.match(cloud, /Explore Dex OSS Docs/);
assert.match(cloud, />Managed Dex Engine <span/);
assert.doesNotMatch(cloud, /View Dex BYOC/);
assert.match(cloud, /https:\/\/superdurable\.ai\/dex-engine\//);
assert.match(cron, /docs-flow-canvas-placeholder/);
assert.match(cron, /CronScheduleFlow/);
assert.match(zhCron, /docs-flow-canvas-placeholder/);
assert.match(zhCron, /CronScheduleFlow/);
assert.match(quickStart, /docs-flow-canvas-placeholder/);
assert.match(zhQuickStart, /docs-flow-canvas-placeholder/);
// Only the refund graph's export names these Steps and its source file.
for (const [markdownPath, graphHeading] of [['quick-start.md', 'Flow graph: CustomerRefundFlow'], ['zh-Hans/quick-start.md', 'Flow 图：CustomerRefundFlow']]) {
  const quickStartMarkdown = await readFile(join(root, ...markdownPath.split('/')), 'utf8');
  assert.ok(quickStartMarkdown.includes(`**${graphHeading}**`), `${markdownPath} must export the refund graph`);
  assert.match(quickStartMarkdown, /^6\. `RequestManagerApproval`/m, `${markdownPath} must list RequestManagerApproval in the graph`);
  assert.match(quickStartMarkdown, /`IssueRefund`/, `${markdownPath} must list IssueRefund in the graph`);
  assert.match(quickStartMarkdown, /examples\/python\/dex_examples\/products\/customer_refund\/refund_flow\.py\)/);
}
// Each Quick Start GIF links to its full-size file and scales with the shared walkthrough image class.
for (const page of [quickStart, zhQuickStart]) {
  for (const gif of ['refund-waiting-for-manager', 'refund-approve-in-dex-web', 'refund-history-issue-refund']) {
    const image = page.match(new RegExp(`<a href="/img/quick-start/${gif}\\.gif"><img\\b[^>]*>`))?.[0];
    assert.ok(image, `Quick Start must link ${gif}.gif to its full-size file`);
    for (const attribute of ['class="docs-walkthrough-image"', 'loading="lazy"', 'width="', 'height="', 'alt="']) {
      assert.ok(image.includes(attribute), `Quick Start ${gif}.gif lacks ${attribute}`);
    }
  }
}
// Old Quick Start fragments that still have a home on the page stay reachable in both locales.
for (const page of [quickStart, zhQuickStart]) {
  for (const legacyId of ['1-install-dex-and-get-the-code', 'before-you-start', 'optional-build-it-with-a-coding-agent', 'what-you-will-build',
    '2-read-the-flow', '3-add-a-worker-and-a-client', '4-start-a-flow', '5-stop-the-worker', '7-see-the-run-in-dex-web', 'if-nothing-happens', 'next']) {
    assert.match(page, new RegExp(`id="${legacyId}"`), `Quick Start must keep #${legacyId}`);
  }
}
assert.match(components, /rel="canonical" href="https:\/\/docs\.superdurable\.io\/production-operations\/"/);
assert.match(referenceLanding, /rel="canonical" href="https:\/\/docs\.superdurable\.io\/reference\/"/);
assert.match(referenceLanding, /id="compatibility-matrix"/);
assert.match(zhReferenceLanding, /rel="canonical" href="https:\/\/docs\.superdurable\.io\/zh-Hans\/reference\/"/);
assert.match(zhReferenceLanding, /id="compatibility-matrix"/);
// The Developer reference is English only, so zh-Hans serves the English text at its own URL.
assert.match(serverReference, /rel="canonical" href="https:\/\/docs\.superdurable\.io\/reference\/server\/workers\/"/);
assert.match(
  zhServerReference,
  /rel="canonical" href="https:\/\/docs\.superdurable\.io\/zh-Hans\/reference\/server\/workers\/"/,
);
assert.match(zhServerReference, /id="step-task-queue"/);
assert.match(zhServerReference, /Workers and the task queue/);
// Transition pages keep every old section id so inbound anchors still resolve.
// The inventory lists the ids of the pages before they moved.
const transitionAnchors = JSON.parse(await readFile(join(docsRoot, 'tests', 'transition-anchors.json'), 'utf8'));
for (const [route, ids] of Object.entries(transitionAnchors)) {
  const html = await readFile(join(root, ...route.split('/').filter(Boolean), 'index.html'), 'utf8');
  assert.equal(metaRefreshTarget(html), undefined, `${route} must stay a transition page, not a redirect`);
  for (const id of ids) {
    assert.ok(html.includes(`id="${id}"`), `${route} lost the old anchor #${id}`);
  }
}
// Old Primitives URLs keep every section id at the page they now resolve to, or forward it to a page that has it.
const movedPrimitiveAnchors = JSON.parse(
  await readFile(join(docsRoot, 'tests', 'moved-primitive-anchors.json'), 'utf8'),
);
const {movedSectionDestination: forwardedSection} = await import(new URL('../src/movedSectionAnchors.mjs', import.meta.url));
for (const [route, ids] of Object.entries(movedPrimitiveAnchors)) {
  const redirectTarget = expectedRedirects.get(route);
  const finalRoute = redirectTarget ? new URL(redirectTarget).pathname : route;
  const html = await readFile(join(root, ...finalRoute.split('/').filter(Boolean), 'index.html'), 'utf8');
  for (const id of ids) {
    if (html.includes(`id="${id}"`)) continue;
    const forward = forwardedSection(finalRoute, `#${encodeURIComponent(id)}`);
    assert.ok(forward, `${route}#${id} does not resolve at ${finalRoute}`);
    const [forwardPath, forwardId] = forward.split('#');
    const forwardHtml = await readFile(join(root, ...forwardPath.split('/').filter(Boolean), 'index.html'), 'utf8');
    assert.ok(forwardHtml.includes(`id="${forwardId}"`), `${route}#${id} forwards to ${forward}, which lacks the anchor`);
  }
}
assert.match(serverTransition, /href="\/reference\/server\/configuration\/#history-window"/);
assert.match(zhPullWorkersTransition, /id="readiness"/);
assert.match(zhPullWorkersTransition, /id="enable-pull-mode"/);
assert.match(dexSkills, /<h1>Agent skills<\/h1>/);
assert.match(dexSkills, /superdurable\/dex-skills/);
assert.match(dexSkills, /dex-sdk/);
assert.match(dexSkills, /dex-app-builder/);
assert.match(dexSkills, /dex-connector-contributor/);
assert.match(dexSkills, /main skill/i);
assert.match(dexSkills, /https:\/\/docs\.superdurable\.io\/agent-guide\.md/);
// Agent prompts and pasted install inputs render as dark terminal blocks without prompt markers.
for (const page of [dexSkills, zhDexSkills]) {
  assert.match(page, /language-console/);
  assert.doesNotMatch(page, /language-text/);
}
assert.match(dexSkills, /writable\s+repository, file editing, and command execution/);
assert.match(dexSkills, /https:\/\/github\.com\/superdurable\/dex-skills/);

// The full install lives once, on the Agent skills page.
assertDexSkillHostTabs(dexSkills, 'Other clients', false);
assertDexSkillHostTabs(zhDexSkills, '其他客户端', true);

assert.match(dexSkillHostTabsSource, /defaultValue=\{hosts\[0\]\.id\}/);
assert.match(dexSkillHostTabsSource, /groupId="dex-skill-host"/);
assert.match(dexSkillHostTabsSource, /queryString="host"/);
assert.match(dexSkillHostTabsSource, /<TabItem key=\{host\.id\} label=\{host\.label\} value=\{host\.id\}>/);
for (const {hosts} of Object.values(dexSkillHostData.locales)) {
  assert.deepEqual(hosts.map((host) => host.id), ['claude', 'codex', 'antigravity', 'cursor', 'others']);
}
assert.doesNotMatch(dexSkillHostTabsSource, /\blazy(?:=|\s)/);
for (const source of dexSkillSources) {
  assert.match(source, /<DexSkillHostTabs skill="all" \/>/);
  assert.doesNotMatch(source, /^## (?:Install for|安装到) (?:Codex|Claude|Cursor)$/m);
  assert.doesNotMatch(source, /\[(?:installation overview|安装总览)\]/i);
}

const dexSkillsText = htmlText(dexSkills);
assert.match(dexSkillsText, /\$dex-app-builder Design and build an event-registration application\./);
assert.match(dexSkillsText, /\$dex-app-builder Diagnose why this Flow retries after the payment Step completes\./);
assert.match(dexSkillsText, /\$dex-connector-contributor Add <XYZ> to Dex official connector library/);
assert.match(dexSkillsText, /\/superdurable-dex:dex-connector-contributor Add <XYZ>/);
assert.doesNotMatch(dexSkillsText, /Add this Trigger to the official Slack Connector/);

assert.ok(dexSkills.indexOf('dex-app-builder') < dexSkills.indexOf('dex-sdk'));
assert.match(zhDexSkills, /<h1>Agent 技能<\/h1>/);
assert.match(zhDexSkills, /主 Skill/);
assert.match(zhDexSkills, /agent-guide\.md/);
assert.ok(zhDexSkills.indexOf('dex-app-builder') < zhDexSkills.indexOf('dex-sdk'));
// Each skill has one short section on the page, linking its source; the former Dex SDK keeps its anchor.
for (const [page, isChinese] of [[dexSkills, false], [zhDexSkills, true]]) {
  for (const id of ['dex-app-builder', 'dex-connector-contributor', 'dex-sdk', 'before-implementation']) {
    assert.match(page, new RegExp(`id="${id}"`), `Agent skills lacks #${id}`);
  }
  for (const skill of ['dex-app-builder', 'dex-connector-contributor']) {
    assert.ok(page.includes(`href="https://github.com/superdurable/dex-skills/tree/main/${skill}"`), `Agent skills must link the ${skill} source`);
  }
  assert.match(page, /https:\/\/github\.com\/superdurable\/dex-connectors-library\/blob\/main\/AGENTS\.md/);
  assert.match(page, isChinese ? /必须有 Go 实现/ : /needs a Go\s+implementation/);
  assert.match(page, isChinese ? /Dex App Builder 的一部分/ : /now part of Dex App Builder/);
}
assert.match(connector, /ready-made Steps/);
assert.match(connector, /the languages it supports: Go, Python, or TypeScript/);
assert.match(connector, /https:\/\/github\.com\/superdurable\/dex-connectors-library\/issues\/new/);
assert.match(connector, /rel="canonical" href="https:\/\/docs\.superdurable\.io\/concepts\/connector\/"/);
assert.match(zhConnector, /现成 Step/);
assert.match(zhConnector, /支持的语言：Go、Python 或 TypeScript/);
assert.match(zhConnector, /https:\/\/github\.com\/superdurable\/dex-connectors-library\/issues\/new/);
assert.match(zhConnector, /rel="canonical" href="https:\/\/docs\.superdurable\.io\/zh-Hans\/concepts\/connector\/"/);
assert.match(zhSubflow, /rel="canonical" href="https:\/\/docs\.superdurable\.io\/zh-Hans\/concepts\/primitives\/subflow\/"/);

await Promise.all([
  access(join(root, 'install', 'index.html')),
  access(join(root, 'install.md')),
  access(join(root, 'quick-start', 'index.html')),
  access(join(root, 'concepts', 'index.html')),
  access(join(root, 'primitives', 'connector', 'index.html')),
  access(join(root, 'concepts', 'step', 'index.html')),
  access(join(root, 'reference', 'cli', 'index.html')),
  access(join(root, 'reference', 'web', 'flow-visualization', 'index.html')),
  access(join(root, 'reference', 'go', 'workers', 'index.html')),
  access(join(root, 'reference', 'agents', 'workers', 'index.html')),
  access(join(root, 'zh-Hans', 'components', 'application', 'index.html')),
  access(join(root, 'zh-Hans', 'reference', 'rust', 'index.html')),
  access(join(root, 'agent-skills', 'index.html')),
  access(join(root, 'zh-Hans', 'install', 'index.html')),
  access(join(root, 'zh-Hans', 'install.md')),
  access(join(root, 'zh-Hans', 'quick-start', 'index.html')),
  access(join(root, 'zh-Hans', 'primitives', 'connector', 'index.html')),
  access(join(root, 'zh-Hans', 'agent-skills', 'index.html')),
]);

// Retired pages redirect straight to their successor in both locales.
const retiredPages = {
  '/intro/what-is-dex/': '/concepts/',
  '/intro/compared-to-database/': '/concepts/',
  '/intro/compared-to-other-engines/': '/evaluate-dex/dex-vs-temporal/',
  '/intro/add-to-existing-code/': '/concepts/application/#add-to-a-service',
  '/concepts/primitives/': '/concepts/',
  '/reference/running-dex-in-depth/': '/production-operations/',
  '/reference/agents-in-depth/': '/build-ai-agents/',
  '/agent-frameworks/sessions/': '/build-ai-agents/use-dex-with-agent-sdks/',
  '/agent-frameworks/approvals/': '/reference/agents/approvals/',
  '/agent-frameworks/quick-start/': '/build-ai-agents/use-dex-with-agent-sdks/',
  '/agent-frameworks/add-to-your-agent/': '/build-ai-agents/use-dex-with-agent-sdks/',
  '/agent-frameworks/how-it-works/': '/build-ai-agents/use-dex-with-agent-sdks/',
  '/agent-frameworks/tool-calls/': '/reference/agents/approvals/',
  '/agent-frameworks/built-in-agent-loop/': '/build-ai-agents/dex-agent-framework/',
  '/agent-frameworks/production/': '/production-operations/production-checklist/',
  '/agent-frameworks/framework-support/': '/reference/agents/agent-sdk-adapters/',
  '/agent-frameworks/framework-details/': '/reference/agents/agent-sdk-adapters/',
  '/components/testing/': '/reference/cli/#test-your-application',
  '/components/run-locally/': '/install/',
  '/components/application/': '/concepts/application/',
  '/components/self-host/': '/production-operations/#self-host',
  '/components/server/': '/production-operations/',
  '/components/cli/': '/production-operations/',
  '/components/web/': '/production-operations/',
  '/components/dex-components/': '/production-operations/',
  '/components/your-database/': '/concepts/step/#idempotency-keys',
  ...Object.fromEntries(['', 'dex-app-builder/', 'dex-sdk/', 'dex-connector-contributor/'].map((page) =>
    [`/build-with-ai/dex-developer-skill/${page}`, '/agent-skills/'])),
  ...Object.fromEntries(['dex-app-builder/', 'dex-sdk/', 'dex-connector-contributor/'].map((page) =>
    [`/build-with-ai/agent-skills/${page}`, '/agent-skills/'])),
  '/reference/dex-skills/': '/agent-skills/',
  ...Object.fromEntries(['parallel', 'subflows', 'durable-timer', 'external-interaction', 'responsive-update',
    'drain-channels', 'data-storage', 'failure-handling'].map((group) => [`/design-patterns/${group}/`, `/design-patterns#${group}`])),
};
for (const [route, successor] of Object.entries(retiredPages)) {
  for (const locale of ['', '/zh-Hans']) {
    assert.equal(expectedRedirects.get(`${locale}${route}`), redirectTargetWithTrailingSlash(`${locale}${successor}`),
      `${locale}${route} must redirect to ${locale}${successor}`);
  }
}
// The Install page keeps its renamed sections' old anchors and lazy-loads its three walkthrough GIFs.
for (const locale of ['', 'zh-Hans']) {
  const installPage = await readFile(join(root, locale, 'install', 'index.html'), 'utf8');
  for (const id of ['start-dex', 'check-that-dex-starts', 'run-an-example-from-the-playground', 'run-all-the-examples']) {
    assert.match(installPage, new RegExp(`id="${id}"`), `${locale}/install/ lacks #${id}`);
  }
  for (const gif of ['playground-customer-refund', 'dex-web-open-run-graph', 'dex-web-timeline-event']) {
    // Each GIF links to its full-size file and scales with the shared walkthrough image class.
    const image = installPage.match(new RegExp(`<a href="/img/install/${gif}\\.gif"><img\\b[^>]*>`))?.[0];
    assert.ok(image, `${locale}/install/ must link ${gif}.gif to its full-size file`);
    for (const attribute of ['class="docs-walkthrough-image"', 'loading="lazy"', 'width="1400"', 'alt="']) {
      assert.ok(image.includes(attribute), `${locale}/install/ ${gif}.gif lacks ${attribute}`);
    }
  }
  assert.match(installPage, /href="https:\/\/github\.com\/superdurable\/dex\/tree\/main\/examples\/playground"/);
}
// Developer Reference groups, including a current and an archived SDK sub-group, start with their Overview link,
// and an archived sub-group without an overview page starts with its first page.
for (const [page, group, firstLink] of [
  ['reference', 'Developer Reference', ['Overview', '/reference/']],
  ['zh-Hans/reference', '开发者参考', ['概览', '/zh-Hans/reference/']],
  ['reference/go/step', 'Step methods', ['Overview', '/reference/go/step/']],
  ['reference/go/1.43.x/step', 'Step', ['Overview', '/reference/go/1.43.x/step/']],
  ['reference/go/1.43.x/rpc', 'Primitives', ['Attribute', '/reference/go/1.43.x/attribute/']],
]) {
  const groups = sidebarGroups(sidebarOf(await readFile(join(root, ...page.split('/'), 'index.html'), 'utf8')));
  const found = groups.find(({label}) => label === group);
  assert.ok(found, `/${page}/ lacks the expanded ${group} group`);
  assert.match(found.header, /^<button\b[^>]*type="button"/, `/${page}/: ${group} header must be a button`);
  assert.deepEqual(found.links[0], firstLink, `/${page}/: ${group} must start with ${firstLink.join(' ')}`);
}
// The retired Client page's Markdown names its section on Application, in both locales and language files.
for (const locale of ['', 'zh-Hans']) {
  for (const suffix of ['.md', '.go.md']) {
    const moved = await readFile(join(root, locale, 'concepts', `client${suffix}`), 'utf8');
    assert.ok(moved.includes(`${locale ? '/zh-Hans' : ''}/concepts/application`) && moved.includes('#client)'),
      `${locale}/concepts/client${suffix} must name Application #client`);
  }
}
// Installed skills and prompts name the old skills Markdown; each old file names the merged Agent skills page.
for (const locale of ['', 'zh-Hans']) {
  const oldSkillsMarkdown = [
    ...['', '/dex-app-builder', '/dex-sdk', '/dex-connector-contributor'].map((page) => `build-with-ai/dex-developer-skill${page}`),
    ...['dex-app-builder', 'dex-sdk', 'dex-connector-contributor'].map((page) => `build-with-ai/agent-skills/${page}`),
    'reference/dex-skills',
  ];
  for (const page of oldSkillsMarkdown) {
    for (const suffix of ['.md', '.go.md']) {
      const moved = await readFile(join(root, locale, `${page}${suffix}`), 'utf8');
      assert.ok(moved.includes(`${locale ? '/zh-Hans' : ''}/agent-skills.md)`),
        `${locale}/${page}${suffix} must name its successor`);
    }
  }
}
// A redirect that names a section lands on a page that has that section.
for (const target of new Set(expectedRedirects.values())) {
  const {pathname, hash} = new URL(target);
  if (!hash) continue;
  const html = await readFile(join(root, ...pathname.split('/').filter(Boolean), 'index.html'), 'utf8');
  assert.ok(html.includes(`id="${hash.slice(1)}"`), `redirect target ${target} has no #${hash.slice(1)}`);
}

const outputFiles = await collectOutputFiles(root);
const outputFilePaths = new Set(outputFiles.map((filePath) => relativeOutputPath(filePath)));
const htmlIndexFiles = outputFiles.filter((filePath) =>
  filePath.endsWith(`${sep}index.html`) && !relativeOutputPath(filePath).startsWith('api/'));
await auditApiReferenceIndexPages();
await auditPythonGenerationLocks();
if (outputFiles.some((filePath) => relativeOutputPath(filePath).startsWith('api/'))) {
  await auditApiReferences(join(root, 'api'));
}
const canonicalPages = new Map();
const archivedCanonicalUrls = new Set();
const actualRedirects = new Map();

for (const filePath of htmlIndexFiles) {
  const route = routeFromIndexFile(filePath);
  const html = await readFile(filePath, 'utf8');
  const refreshTarget = metaRefreshTarget(html);
  const canonicalLinks = linkTargets(html, 'canonical');

  assert.equal(canonicalLinks.length, 1, `${route} must have exactly one canonical URL`);

  if (refreshTarget !== undefined) {
    const expectedTarget = expectedRedirects.get(route);
    assert.ok(expectedTarget, `${route} is an undeclared redirect`);
    assert.equal(redirectTargetWithTrailingSlash(refreshTarget), expectedTarget);
    assert.equal(redirectTargetWithTrailingSlash(canonicalLinks[0]), expectedTarget);
    actualRedirects.set(route, expectedTarget);
    continue;
  }

  const expectedCanonical = new URL(route, siteOrigin).href;
  assert.equal(canonicalLinks[0], expectedCanonical, `${route} has a non-self-referencing canonical URL`);
  assert.deepEqual(
    alternateLanguageLinks(html),
    expectedAlternateLanguageLinks(route),
    `${route} has incorrect alternate-language URLs`,
  );
  const referenceMatch = route.match(/^\/(?:zh-Hans\/)?reference\/(server|cli|web|go|python|java|typescript|rust|agents|dex-app)\/(?:(\d+\.\d+\.(?:x|\d+)|v\d+)\/)?/);
  const isArchivedReference = Boolean(referenceMatch?.[2]);
  const selectorMarkers = html.match(/data-reference-version-selector=/g) ?? [];
  assert.equal(selectorMarkers.length, referenceMatch ? 1 : 0, `${route} has an incorrect sidebar version selector`);
  if (referenceMatch) {
    const [, component, version] = referenceMatch;
    const sidebarHtml = html.match(/<nav aria-label="[^"]*" class="menu thin-scrollbar[\s\S]*?<\/nav>/)?.[0] ?? '';
    assert.match(sidebarHtml, route.startsWith("/zh-Hans/") ? />设计模式</ : />Design Patterns</, `${route} must show the main docs sidebar`);
    // Each group header is a button; the component's index is the first page link of its group, labeled Overview.
    const overviewLabel = route.startsWith('/zh-Hans/') ? '概览' : 'Overview';
    const componentRoot = `/${route.startsWith('/zh-Hans/') ? 'zh-Hans/' : ''}reference/${component}/${version ? `${version}/` : ''}`;
    const groups = sidebarGroups(sidebarHtml);
    for (const {label, header, links} of groups) {
      assert.match(header, /^<button\b[^>]*type="button"/, `${route}: the sidebar group header ${label} must be a button`);
      const overviewAt = links.findIndex(([text]) => text === overviewLabel);
      assert.ok(overviewAt <= 0, `${route}: ${label} lists ${overviewLabel} after another page`);
      assert.equal(links.filter(([text]) => text === overviewLabel).length, overviewAt === 0 ? 1 : 0,
        `${route}: ${label} lists ${overviewLabel} more than once`);
    }
    const componentGroups = groups.filter(({links}) => links.some(([, href]) => href === componentRoot));
    assert.equal(componentGroups.length, 1, `${route}: one sidebar group must list ${componentRoot}`);
    assert.deepEqual(componentGroups[0].links[0], [overviewLabel, componentRoot],
      `${route}: ${componentRoot} must be the first page link of ${componentGroups[0].label}, labeled ${overviewLabel}`);
    assert.equal((sidebarHtml.match(new RegExp(`href="${componentRoot}"`, 'g')) ?? []).length, 1,
      `${route}: the sidebar must link ${componentRoot} once`);
    const currentLinks = [...sidebarHtml.matchAll(/<a\b[^>]*aria-current="page"[^>]*>/g)].map(([tag]) => attributeValue(tag, 'href'));
    assert.deepEqual(currentLinks, [route], `${route} must highlight exactly its own page in the sidebar`);
    const select = html.match(/<select\b[^>]*>[\s\S]*?<\/select>/)?.[0];
    assert.ok(select, `${route} needs a native version select`);
    const versionNames = [...select.matchAll(/<option[^>]*value="([^"]+)"/g)].map((match) => match[1]);
    assert.deepEqual(versionNames, referenceVersions.get(component), `${route} must list its own versions newest first`);
    if (version) assert.ok(referenceVersions.get(component).includes(version), `${route} has an undeclared version`);
    assert.ok(html.includes(latestReferenceVersions[component]), `${route} needs the latest component version`);
    if (isArchivedReference) {
      archivedCanonicalUrls.add(expectedCanonical);
      assert.ok(select.includes(`value="${version}" selected=""`), `${route} must select its own version`);
      assert.match(html, /data-reference-version-banner/);
      const robotsMeta = htmlTags(html, 'meta').find((tag) => attributeValue(tag, 'name') === 'robots');
      assert.equal(attributeValue(robotsMeta, 'content'), 'noindex, nofollow');
    } else {
      assert.match(select, /value="current" selected=""/);
      assert.doesNotMatch(html, /data-reference-version-banner/);
    }
  }
  assert.equal(hasNoIndexOrNoFollow(html), isArchivedReference, `${route} has incorrect indexing directives`);
  assert.equal(canonicalPages.has(expectedCanonical), false, `${route} duplicates canonical ${expectedCanonical}`);
  canonicalPages.set(expectedCanonical, {html, route});
}

assert.deepEqual(
  [...actualRedirects.entries()].sort(),
  [...expectedRedirects.entries()].sort(),
  'the production build must contain every declared redirect and no undeclared redirects',
);

for (const [canonical, {html, route}] of canonicalPages) {
  for (const href of anchorTargets(html)) {
    const target = new URL(href, canonical);
    if (target.origin !== siteOrigin) {
      continue;
    }
    const isRoute = canonicalPages.has(new URL(target.pathname, siteOrigin).href) ||
      outputFilePaths.has(decodeURIComponent(target.pathname).replace(/^\//, '')) ||
      isRetainedApiReferencePath(target.pathname);
    // Archived snapshots are frozen, so their links may reach a moved page through its declared redirect.
    if (archivedCanonicalUrls.has(canonical)) {
      const redirectTarget = expectedRedirects.get(routeWithTrailingSlash(target.pathname));
      const redirectPage = redirectTarget && new URL(new URL(redirectTarget).pathname, siteOrigin).href;
      assert.ok(isRoute || canonicalPages.has(redirectPage) || isApiReferenceVersionPath(target.pathname),
        `${route} links to missing route ${target.pathname}`);
      continue;
    }
    assert.equal(expectedRedirects.has(target.pathname), false, `${route} links to redirect ${target.pathname}`);
    assert.ok(isRoute, `${route} links to missing route ${target.pathname}`);
  }
}

const sitemapFiles = outputFiles.filter((filePath) => filePath.endsWith(`${sep}sitemap.xml`));
const sitemapUrls = (
  await Promise.all(
    sitemapFiles.map(async (filePath) => {
      const sitemap = await readFile(filePath, 'utf8');
      return [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);
    }),
  )
).flat();
assert.equal(new Set(sitemapUrls).size, sitemapUrls.length, 'sitemap URLs must be unique');
assert.deepEqual(
  [...sitemapUrls].sort(),
  [...canonicalPages.keys()].filter((url) => !archivedCanonicalUrls.has(url)).sort(),
  'sitemap must contain current canonical URLs and exclude archived references, redirects, and duplicate variants',
);

const markdownParser = unified().use(remarkParse).use(remarkFrontmatter).use(remarkGfm);
const sourceParser = unified().use(remarkParse).use(remarkMdx).use(remarkFrontmatter).use(remarkGfm);
let markdownPages = 0;
const indexableMarkdownUrls = new Set();
for (const [canonical, {html, route}] of canonicalPages) {
  if (!html.includes('theme-doc-markdown')) continue;
  const locale = route.startsWith('/zh-Hans/') ? 'zh-Hans' : 'en';
  const pathname = markdownPath(route, locale === 'zh-Hans' ? '/zh-Hans/' : '/');
  const markdown = await readFile(join(root, pathname.slice(1)), 'utf8');
  const metadata = Object.fromEntries([...markdown.matchAll(/^(title|description|canonical_url|source|locale|site_locale): (.+)$/gm)]
    .map(([, key, value]) => [key, JSON.parse(value)]));
  assert.equal(metadata.canonical_url, canonical, `${pathname} has incorrect HTML canonical`);
  // A Chinese route with no translation is served from the English source: its locale names English.
  const untranslated = locale === 'zh-Hans' && !metadata.source.includes('/i18n/zh-Hans/');
  assert.equal(metadata.locale, untranslated ? 'en' : locale, `${pathname} locale must name the language of its text`);
  assert.equal(metadata.site_locale, untranslated ? 'zh-Hans' : undefined, `${pathname} site_locale is set only for untranslated pages`);
  assert.ok(metadata.title && metadata.source, `${pathname} is missing source metadata`);
  const descriptionTag = htmlTags(html, 'meta').find((tag) => attributeValue(tag, 'name') === 'description');
  const metaDescription = htmlText(attributeValue(descriptionTag ?? '', 'content') ?? '').replace(/\s+/g, ' ').trim();
  assert.equal(metadata.description ?? '', metaDescription, `${pathname} description must match the HTML meta description`);
  const markdownLinkLabel = locale === 'zh-Hans' ? '查看 Markdown（在新标签页中打开）' : 'View as Markdown (opens in a new tab)';
  const markdownLinks = [...html.matchAll(/<a [^>]*target="_blank" rel="noopener" aria-label="([^"]+)"[^>]*>/g)]
    .filter(([tag]) => tag.includes(`href="${pathname}"`));
  assert.deepEqual(markdownLinks.map(([, label]) => label), [markdownLinkLabel], `${pathname} needs one localized robot link`);
  assert.doesNotMatch(markdownLinks[0][0], /\stitle=/, `${pathname} robot link must not repeat its label in title`);
  assert.ok(html.indexOf('<h1') >= 0 && html.indexOf('<h1') < markdownLinks[0].index, `${pathname} robot link must follow the h1`);
  const auditMarkdownFile = (filePath, text) => {
    const blocks = [];
    visitMarkdown(markdownParser.parse(text), node => {
      if (node.type === 'code') blocks.push(node);
      if (node.type === 'html') assert.match(node.value, /^(?:<a id="[^"<>]+">(?:<\/a>)?|<\/a>)$/, `${filePath} contains leftover JSX/HTML`);
      if (node.type === 'text') assert.doesNotMatch(node.value, /^\s*:::/m, `${filePath} contains a leftover admonition fence`);
      if (['link', 'definition', 'image'].includes(node.type)) {
        assert.match(node.url, /^(?:https?:\/\/|mailto:)/, `${filePath} contains non-absolute URL ${node.url}`);
        const target = new URL(node.url);
        if (target.origin === siteOrigin) {
          assert.ok(canonicalPages.has(new URL(target.pathname, siteOrigin).href) ||
            outputFilePaths.has(decodeURIComponent(target.pathname).slice(1)) || isRetainedApiReferencePath(target.pathname) ||
            (archivedCanonicalUrls.has(canonical) && isApiReferenceVersionPath(target.pathname)),
            `${filePath} links to missing ${target.pathname}`);
        }
      }
    });
    return blocks;
  };
  const codeBlocks = auditMarkdownFile(pathname, markdown);
  const source = await readFile(join(docsRoot, '..', metadata.source), 'utf8');
  const sourceTree = sourceParser.parse(prepareSource(source, {headingIds: new Map(), locale, sourcePath: metadata.source}));
  const groups = [];
  // SdkTabs inside a FrameworkTab belong to that framework's Markdown files only.
  const markFramework = (node, framework) => {
    const own = node.name === 'FrameworkTab' ? node.attributes.find(attribute => attribute.name === 'framework')?.value : framework;
    if (own) node.framework = own;
    node.children?.forEach(child => markFramework(child, own));
  };
  markFramework(sourceTree, undefined);
  visitMarkdown(sourceTree, node => {
    if (node.name !== 'SdkTabs' && !(node.name === 'SdkSnippet' && !node.isInsideSdkTabs)) return;
    const snippets = node.name === 'SdkSnippet' ? [node] : node.children.filter(child => child.name === 'SdkSnippet');
    snippets.forEach(snippet => { snippet.isInsideSdkTabs = node.name === 'SdkTabs'; });
    groups.push(Object.assign(new Map(snippets.map(snippet => {
      const language = snippet.attributes.find(attribute => attribute.name === 'lang')?.value;
      return [language, snippet.children.filter(child => child.type === 'code')
        .map(block => ({lang: block.lang === 'console' ? 'text' : block.lang || language, value: block.value}))];
    })), {framework: node.framework}));
  });
  const assertBlocksInOrder = (filePath, blocks, expectedBlocks) => {
    let codeCursor = 0;
    for (const expected of expectedBlocks) {
      while (codeCursor < blocks.length && !(blocks[codeCursor].lang === expected.lang && blocks[codeCursor].value === expected.value)) codeCursor++;
      assert.ok(codeCursor < blocks.length, `${filePath} lost or reordered the ${expected.lang} SDK snippet`);
      codeCursor++;
    }
  };
  // Prop-only SdkTabs have no SdkSnippet children here, so the exporter's own test covers them.
  const pageFrameworks = frameworkOrder.filter(framework => groups.some(group => group.framework === framework));
  for (const framework of pageFrameworks.length > 0 ? pageFrameworks : [undefined]) {
    const isDefaultFramework = framework === undefined || framework === pageFrameworks[0];
    const frameworkGroups = groups.filter(group => !group.framework || group.framework === framework);
    // A framework's files follow the languages of its own tabs, as the exporter does.
    const ownGroups = frameworkGroups.filter(group => framework && group.framework === framework);
    const languageGroups = ownGroups.some(group => group.size > 0) ? ownGroups : frameworkGroups;
    const pageLanguages = sdkOrder.filter(language => languageGroups.some(group => group.has(language)));
    const filePath = language => {
      const first = language === undefined || language === pageLanguages[0];
      if (isDefaultFramework) return first ? pathname : languageMarkdownPath(pathname, language);
      return first ? frameworkMarkdownPath(pathname, framework) : frameworkMarkdownPath(pathname, framework, language);
    };
    const readFileFor = async language => {
      if (filePath(language) === pathname) return {text: markdown, blocks: codeBlocks};
      const text = await readFile(join(root, filePath(language).slice(1)), 'utf8');
      assert.equal(JSON.parse(text.match(/^canonical_url: (.+)$/m)?.[1] ?? 'null'), canonical,
        `${filePath(language)} has incorrect HTML canonical`);
      if (framework) assert.match(text, new RegExp(`^framework: "${framework}"$`, 'm'), `${filePath(language)} must name its framework`);
      return {text, blocks: auditMarkdownFile(filePath(language), text)};
    };
    // A group without the file's language becomes a one-line note instead of code.
    const blocksFor = language => frameworkGroups.flatMap(group => group.get(language) ?? []);
    if (pageLanguages.length > 1) {
      // The first language is the framework's own file; every other language gets its own file.
      for (const language of pageLanguages) {
        const {text, blocks} = await readFileFor(language);
        assert.match(text, new RegExp(`^language: "${language}"$`, 'm'), `${filePath(language)} must name its language`);
        assertBlocksInOrder(filePath(language), blocks, blocksFor(language));
      }
    } else {
      const {blocks} = await readFileFor(pageLanguages[0]);
      const expected = pageLanguages.length === 1 ? blocksFor(pageLanguages[0])
        : frameworkGroups.flatMap(group => [...group.values()].flat());
      assertBlocksInOrder(filePath(pageLanguages[0]), blocks, expected);
    }
  }
  markdownPages++;
  // A page that only says it moved stays out of llms.txt.
  const isMovedNotice = /\n# [^\n]+\n\n(?:This page moved|本页已经?移)/.test(markdown);
  if (!archivedCanonicalUrls.has(canonical) && !isMovedNotice) indexableMarkdownUrls.add(new URL(pathname, siteOrigin).href);
}
const indexedMarkdown = new Set();
for (const localeRoot of ['', 'zh-Hans/']) {
  const index = await readFile(join(root, localeRoot, 'llms.txt'), 'utf8');
  for (const [, href] of index.matchAll(/\]\((https?:[^)]+\.md)\)/g)) {
    const target = new URL(href);
    assert.equal(target.origin, siteOrigin);
    assert.ok(outputFilePaths.has(decodeURIComponent(target.pathname).slice(1)), `llms.txt links to missing ${href}`);
  }
  // Every llms-full file llms.txt names exists, and each page with framework files answers to its default
  // framework's name too, so a reader can build any file name the index describes.
  for (const [name] of index.matchAll(/llms-full(?:\.[a-z]+)?\.txt/g)) {
    assert.ok(outputFilePaths.has(`${localeRoot}${name}`), `llms.txt names missing ${localeRoot}${name}`);
  }
  for (const [, href] of index.matchAll(/^- \[[^\n]*?\]\((https?:[^)]+\.md)\)[^\n]*(?:By framework: |按框架：)/gm)) {
    const filePath = decodeURIComponent(new URL(href).pathname).slice(1);
    const framework = (await readFile(join(root, filePath), 'utf8')).match(/^framework: "([^"]+)"$/m)?.[1];
    assert.ok(framework, `${filePath} must name its framework`);
    const alias = filePath.replace(/\.md$/, `.${framework}.md`);
    assert.ok(outputFilePaths.has(alias), `${filePath} needs its default-framework alias ${alias}`);
  }
  // Each entry's first link is the page; per-framework links after it point at that page's other files.
  for (const [, href] of index.matchAll(/^- \[[^\n]*?\]\((https?:[^)]+\.md)\)/gm)) {
    assert.equal(indexedMarkdown.has(href), false, `llms.txt duplicates ${href}`);
    indexedMarkdown.add(href);
  }
}
assert.deepEqual([...indexedMarkdown].sort(), [...indexableMarkdownUrls].sort(),
  'llms.txt indexes must cover every indexable docs page exactly once and omit archived versions');
assert.ok(sitemapUrls.every(href => !new URL(href).pathname.endsWith('.md')), 'Markdown twins must stay outside sitemaps');
// Published Markdown of a moved page still answers, and names the successor's file for the same language.
for (const localeRoot of ['', 'zh-Hans/']) {
  for (const language of [undefined, ...sdkOrder]) {
    const suffix = language ? `.${language}.md` : '.md';
    const oldPath = `${localeRoot}intro/compared-to-durable-execution${suffix}`;
    const successor = `${siteOrigin}/${localeRoot}evaluate-dex/${language ? 'dex-vs-temporal/programming-model' : 'dex-vs-temporal'}${suffix}`;
    const text = await readFile(join(root, oldPath), 'utf8');
    assert.ok(text.includes(`](${successor})`), `${oldPath} must link ${successor}`);
    assert.ok(outputFilePaths.has(new URL(successor).pathname.slice(1)), `${oldPath} links missing ${successor}`);
    assert.equal(indexedMarkdown.has(`${siteOrigin}/${oldPath}`), false, `llms.txt must not list ${oldPath}`);
  }
}
// Published Markdown of each retired page names the same successor as its HTML redirect.
for (const localeRoot of ['', 'zh-Hans/']) {
  for (const [route, successor] of Object.entries(retiredPages)) {
    const [successorRoute, fragment] = successor.split('#');
    for (const language of [undefined, ...sdkOrder]) {
      const suffix = language ? `.${language}.md` : '.md';
      const oldPath = `${localeRoot}${route.slice(1, -1)}${suffix}`;
      const text = await readFile(join(root, oldPath), 'utf8');
      const link = text.match(/\]\((https:[^)]+)\)/)?.[1];
      assert.ok(link, `${oldPath} must link its successor`);
      const target = new URL(link);
      assert.equal(target.hash, fragment ? `#${fragment}` : '', `${oldPath} must keep the successor's section`);
      assert.ok(target.pathname.startsWith(`/${localeRoot}${successorRoute.replace(/^\/|\/$/g, '')}.`), `${oldPath} links ${link}, not ${successor}`);
      assert.ok(outputFilePaths.has(target.pathname.slice(1)), `${oldPath} links missing ${link}`);
      assert.equal(indexedMarkdown.has(`${siteOrigin}/${oldPath}`), false, `llms.txt must not list ${oldPath}`);
    }
  }
}
// Each section that moved off the old Dex vs. Temporal page lands on a page and anchor that exist.
{
  const movedSource = await readFile(join(docsRoot, 'src/movedSectionAnchors.mjs'), 'utf8');
  const movedEntries = (block) => [...movedSource.split(`const ${block}`)[1].split('};')[0]
    .matchAll(/'([\w-]+)':\s*\{\s*page: '([\w/-]+)'(?:,\s*anchor: '([\w-]+)')?,?\s*\}/g)];
  const movedTargets = movedEntries('movedSections');
  assert.ok(movedTargets.length >= 3, 'movedSectionAnchors.mjs must list the moved sections');
  for (const localeRoot of ['', 'zh-Hans/']) {
    const overview = await readFile(join(root, localeRoot, 'evaluate-dex', 'dex-vs-temporal', 'index.html'), 'utf8');
    for (const [, oldId, page, anchor] of movedTargets) {
      assert.doesNotMatch(overview, new RegExp(`id="${oldId}"`), `${localeRoot}evaluate-dex/dex-vs-temporal keeps #${oldId}, so the move never runs`);
      const target = await readFile(join(root, localeRoot, 'evaluate-dex', ...page.split('/'), 'index.html'), 'utf8');
      if (anchor) assert.match(target, new RegExp(`id="${anchor}"`), `${localeRoot}evaluate-dex/${page} must have #${anchor}`);
    }
  }
  // Moved sections land on an existing page and anchor in the same locale.
  for (const [block, oldPage] of [['installMovedSections', 'install'],
    ['quickStartMovedSections', 'quick-start'],
    ['changeFlowCodeMovedSections', 'production-operations/deploy-code-changes'],
    ['componentsMovedSections', 'production-operations'],
    ['failoverMovedSections', 'production-operations/server-failover'],
    ['timerMovedSections', 'concepts/primitives/timer'],
    ['decisionWithDeadlineMovedSections', 'design-patterns/external-interaction/decision-with-deadline'],
    ['agentSkillsMovedSections', 'agent-skills'],
    ['stepMovedSections', 'concepts/step'],
    ['agentSdksMovedSections', 'build-ai-agents/use-dex-with-agent-sdks'],
    ['toolCallsMovedSections', 'reference/agents/approvals'],
    ['agentProductionMovedSections', 'production-operations/production-checklist'],
    ['builtInAgentLoopMovedSections', 'build-ai-agents/dex-agent-framework']]) {
    const targets = movedEntries(block);
    assert.ok(targets.length >= 1, `movedSectionAnchors.mjs must list the sections of ${oldPage}`);
    for (const localeRoot of ['', 'zh-Hans/']) {
      const oldHtml = await readFile(join(root, localeRoot, ...oldPage.split('/'), 'index.html'), 'utf8');
      for (const [, oldId, page, anchor] of targets) {
        assert.doesNotMatch(oldHtml, new RegExp(`id="${oldId}"`), `${localeRoot}${oldPage} keeps #${oldId}, so the move never runs`);
        const target = await readFile(join(root, localeRoot, ...page.split('/').filter(Boolean), 'index.html'), 'utf8');
        if (anchor) assert.match(target, new RegExp(`id="${anchor}"`), `${localeRoot}${page} must have #${anchor}`);
      }
    }
  }
  // The agents reference keeps each moved anchor on a fallback link, in HTML and Markdown, under both prefixes.
  for (const [block, oldPage] of [['agentsCliMovedSections', 'reference/agents/cli'],
    ['frameworksMovedSections', 'reference/agents/agent-sdk-adapters']]) {
    const targets = movedEntries(block);
    assert.ok(targets.length >= 1, `movedSectionAnchors.mjs must list the sections of ${oldPage}`);
    for (const localeRoot of ['', 'zh-Hans/']) {
      const oldHtml = await readFile(join(root, localeRoot, ...oldPage.split('/'), 'index.html'), 'utf8');
      for (const [, oldId, page, anchor] of targets) {
        const fallback = `${localeRoot ? '/zh-Hans' : ''}${page}${anchor ? `#${anchor}` : ''}`;
        assert.match(oldHtml, new RegExp(`<li id="${oldId}"><a href="${fallback}"`),
          `${localeRoot}${oldPage} must keep #${oldId} on a link to ${fallback}`);
        const target = await readFile(join(root, localeRoot, ...page.split('/').filter(Boolean), 'index.html'), 'utf8');
        if (anchor) assert.match(target, new RegExp(`id="${anchor}"`), `${localeRoot}${page} must have #${anchor}`);
      }
    }
    const oldMarkdown = await readFile(join(root, `${oldPage}.md`), 'utf8');
    for (const [, oldId, page, anchor] of targets) {
      const fallback = `https://docs.superdurable.io${page.replace(/\/$/, '')}.md${anchor ? `#${anchor}` : ''}`;
      assert.ok(oldMarkdown.includes(`<a id="${oldId}"></a>[`) && oldMarkdown.includes(`](${fallback})`),
        `${oldPage}.md must keep #${oldId} beside a link to ${fallback}`);
      await access(join(root, `${page.replace(/\/$/, '')}.md`));
    }
  }
}
// The route callback sends each published old fragment to its exact destination and leaves others alone.
{
  const {onRouteDidUpdate} = await import(new URL('../src/movedSectionAnchors.mjs', import.meta.url));
  const routeDestination = (pathname, hash, existingIds = [], search = '') => {
    let replacedWith;
    const saved = {document: globalThis.document, window: globalThis.window};
    globalThis.document = {getElementById: (id) => (existingIds.includes(id) ? {} : null)};
    globalThis.window = {location: {replace: (url) => { replacedWith = url; }}};
    try {
      onRouteDidUpdate({location: {pathname, hash, search}});
    } finally {
      Object.assign(globalThis, saved);
    }
    return replacedWith;
  };
  for (const locale of ['', '/zh-Hans']) {
    for (const slash of ['', '/']) {
      const expected = [
        [`/evaluate-dex/dex-vs-temporal${slash}`, '#run-the-server', `${locale}/evaluate-dex/dex-vs-temporal/operations/#run-the-server`],
        [`/evaluate-dex/dex-vs-temporal${slash}`, '#the-same-process-in-both-models',
          `${locale}/evaluate-dex/dex-vs-temporal/programming-model/#complete-code`],
        [`/install${slash}`, '#install-the-sdk', `${locale}/concepts/application/#add-to-a-service`],
        [`/install${slash}`, '#run-a-server-for-tests', `${locale}/reference/cli/#test-your-application`],
        [`/install${slash}`, '#reference', `${locale}/reference/cli/#test-your-application`],
        // Application kept its concept sections; its setup and operations sections moved to their single homes.
        [`/concepts/application${slash}`, '#start-a-new-project', `${locale}/quick-start/`],
        [`/concepts/application${slash}`, '#api-only-process', `${locale}/reference/server/client-apis/#start-a-flow`],
        [`/concepts/application${slash}`, '#pass-services-to-the-flow', `${locale}/concepts/flow/#pass-services-to-the-flow`],
        // The old Client page's example and operations forward to Client APIs.
        [`/concepts/application${slash}`, '#example', `${locale}/reference/server/client-apis/#example`],
        [`/concepts/application${slash}`, '#start-from-an-api-service', `${locale}/reference/server/client-apis/#start-a-flow`],
        [`/concepts/application${slash}`, '#%E5%90%AF%E5%8A%A8-flow', `${locale}/reference/server/client-apis/#start-a-flow`],
        [`/concepts/application${slash}`, '#read-attributes', `${locale}/reference/server/client-apis/#read-attributes`],
        [`/production-operations${slash}`, '#next', `${locale}/production-operations/#run-in-production`],
        [`/concepts/application${slash}`, '#start-a-flow-from-a-handler', `${locale}/concepts/application/#client`],
        [`/concepts/application${slash}`, '#minimal-service', `${locale}/reference/server/client-apis/#start-a-flow`],
        [`/concepts/application${slash}`, '#send-commands-through-rpcs', `${locale}/concepts/application/#client`],
        [`/concepts/application${slash}`, '#task-queues', `${locale}/reference/server/workers/#named-task-queues`],
        [`/concepts/application${slash}`, '#capacity-and-shutdown', `${locale}/reference/server/workers/#capacity-and-shutdown`],
        [`/concepts/application${slash}`, '#%E5%AE%B9%E9%87%8F%E5%92%8C%E5%85%B3%E9%97%AD', `${locale}/reference/server/workers/#capacity-and-shutdown`],
        [`/concepts/application${slash}`, '#run-in-containers', `${locale}/reference/server/workers/#run-in-containers`],
        [`/concepts/application${slash}`, '#test-it', `${locale}/reference/cli/#test-your-application`],
        [`/quick-start${slash}`, '#6-stop-the-worker-inside-a-step', `${locale}/production-operations/deploy-code-changes/#a-worker-crashes-or-stops`],
        // Old agent guide pages redirect here with their fragments; the reference is served under both prefixes.
        [`/build-ai-agents/use-dex-with-agent-sdks${slash}`, '#send-a-message-once', `${locale}/reference/agents/upgrades/#send-a-message-once`],
        [`/build-ai-agents/use-dex-with-agent-sdks${slash}`, '#connector-triggers',
          `${locale}/reference/agents/connector-triggers/#start-and-feed-sessions`],
        [`/build-ai-agents/use-dex-with-agent-sdks${slash}`, '#web-handler', `${locale}/reference/agents/agent-sdk-adapters/#web-handler`],
        [`/build-ai-agents/use-dex-with-agent-sdks${slash}`, '#what-runs-again', `${locale}/reference/agents/failures/#what-runs-again`],
        [`/build-ai-agents/use-dex-with-agent-sdks${slash}`, '#tool-calls',
          `${locale}/build-ai-agents/use-dex-with-agent-sdks/#give-each-tool-a-policy`],
        [`/reference/agents/approvals${slash}`, '#effect-classes', `${locale}/build-ai-agents/use-dex-with-agent-sdks/#give-each-tool-a-policy`],
        [`/reference/agents/approvals${slash}`, '#reconcile-outcome-unknown', `${locale}/reference/agents/failures/#reconcile-outcome-unknown`],
        [`/build-ai-agents/dex-agent-framework${slash}`, '#session-access', `${locale}/reference/agents/dex-agent-framework/#session-access`],
        [`/build-ai-agents/dex-agent-framework${slash}`, '#approve-in-dex-web', `${locale}/reference/agents/approvals/#approve-in-dex-web`],
        [`/production-operations/production-checklist${slash}`, '#rpcs-during-a-deploy',
          `${locale}/reference/agents/upgrades/#rpcs-during-a-deploy`],
        [`/build-ai-agents/connectors-as-tools${slash}`, '#connector-tools-crashes', `${locale}/reference/agents/connector-tools/#crashes`],
        [`/production-operations/deploy-code-changes${slash}`, '#time-travel', `${locale}/production-operations/operate-and-debug/#time-travel`],
        [`/production-operations/server-failover${slash}`, '#a-worker-crashes-or-stops',
          `${locale}/production-operations/deploy-code-changes/#a-worker-crashes-or-stops`],
        [`/production-operations/server-failover${slash}`, '#you-deploy-new-code', `${locale}/production-operations/deploy-code-changes/#you-deploy-new-code`],
        [`/production-operations/server-failover${slash}`, '#you-change-waitfor-code',
          `${locale}/production-operations/deploy-code-changes/#apply-new-waitfor-code`],
        [`/production-operations/server-failover${slash}`, '#you-run-time-travel', `${locale}/production-operations/operate-and-debug/#time-travel`],
        [`/concepts/primitives/timer${slash}`, '#anchor-a-deadline-to-a-business-time',
          `${locale}/reference/server/data-primitive-semantics/#timer-business-deadline`],
        [`/concepts/step${slash}`, '#keyless-api-calls', `${locale}/design-patterns/failure-handling/execute-failure-recovery/#keyless-api-calls`],
        // Decision with Deadline moved its response window and locked rounds to their own pages.
        [`/design-patterns/external-interaction/decision-with-deadline${slash}`, '#close-the-response-window', `${locale}/design-patterns/external-interaction/response-window/#how-it-works`],
        [`/design-patterns/external-interaction/decision-with-deadline${slash}`, '#arbitrate-by-business-priority', `${locale}/design-patterns/external-interaction/locked-decision-rounds/#arbitrate-by-business-priority`],
        [`/design-patterns/external-interaction/decision-with-deadline${slash}`, '#locked-round', `${locale}/design-patterns/external-interaction/locked-decision-rounds/#how-it-works`],
        // The four skill pages redirect to Agent skills with their fragments; each old section lands on its skill.
        [`/agent-skills${slash}`, '#sdk-work', `${locale}/agent-skills/#dex-app-builder`],
        [`/agent-skills${slash}`, '#where-the-former-sections-moved', `${locale}/agent-skills/#dex-app-builder`],
        [`/agent-skills${slash}`, '#how-connector-gaps-are-handled', `${locale}/agent-skills/#dex-connector-contributor`],
        [`/agent-skills${slash}`, '#repository-and-fork-workflow', `${locale}/agent-skills/#dex-connector-contributor`],
        [`/agent-skills${slash}`, '#install-and-use', `${locale}/agent-skills/#install-and-use-dex-skills`],        // The Client page redirects to Application with its fragment; command deduplication moved to Client APIs.
        [`/concepts/application${slash}`, '#inbound-commands', `${locale}/reference/server/client-apis/#deduplicate-commands`],
        [`/concepts/application${slash}`, '#deliver-without-a-worker', `${locale}/reference/server/client-apis/#deduplicate-commands`],
      ];
      for (const [path, hash, destination] of expected) {
        assert.equal(routeDestination(`${locale}${path}`, hash), destination, `${locale}${path}${hash}`);
      }
      assert.equal(routeDestination(`${locale}/install${slash}`, '#install-the-sdk', ['install-the-sdk']), undefined,
        'a fragment that still exists on the page stays');
      for (const hash of ['#not-a-section', '#constructor', '#__proto__', '#%', '']) {
        assert.equal(routeDestination(`${locale}/install${slash}`, hash), undefined, `unknown fragment ${hash} stays`);
      }
      assert.equal(routeDestination(`${locale}/production-operations/production-checklist${slash}`, '#install-the-sdk'), undefined,
        'other pages stay');
      assert.equal(routeDestination(`${locale}/production-operations/production-checklist${slash}`, '#deployment-shape'), undefined,
        'the production checklist has its own Agent deployment section');
      for (const hash of ['#registry', '#enable-pull-mode', '#add-to-a-service']) {
        assert.equal(routeDestination(`${locale}/concepts/application${slash}`, hash), undefined, `Application keeps ${hash}`);
      }
    }
  }
  // The agents reference is served under both prefixes; its split pages forward within the prefix of the old URL.
  // An English URL with a Chinese language preference first gains /zh-Hans with its hash (docusaurus.config.ts).
  for (const locale of ['', '/zh-Hans']) {
    for (const slash of ['', '/']) {
      for (const [path, hash, destination] of [
        [`/reference/agents/cli${slash}`, '#images', '/reference/agents/cli-tools/#images'],
        [`/reference/agents/cli${slash}`, '#resume', '/reference/agents/cli-chat/#resume'],
        [`/reference/agents/cli${slash}`, '#remote-server', '/reference/agents/cli-first-run/#remote-server'],
        [`/reference/agents/cli${slash}`, '#payload-key-file-care', '/reference/agents/cli-payload-encryption/#payload-key-file-care'],
        [`/reference/agents/cli${slash}`, '#model-and-effort', '/reference/agents/cli-configuration/#model-and-effort'],
        [`/reference/agents/cli${slash}`, '#one-terminal-per-session', '/reference/agents/cli-chat/#one-terminal-per-session'],
        [`/reference/agents/agent-sdk-adapters${slash}`, '#built-in-agent-loop', '/reference/agents/dex-agent-framework/'],
      ]) {
        assert.equal(routeDestination(`${locale}${path}`, hash), `${locale}${destination}`, `${locale}${path}${hash}`);
        assert.equal(routeDestination(`${locale}${path}`, hash, [hash.slice(1)]), `${locale}${destination}`,
          `the kept copy of ${locale}${path}${hash} still forwards`);
      }
      assert.equal(routeDestination(`${locale}/reference/agents/cli${slash}`, '#commands', ['commands']), undefined,
        'the CLI page keeps #commands');
    }
  }
  const docusaurusConfig = await readFile(join(docsRoot, 'docusaurus.config.ts'), 'utf8');
  assert.match(docusaurusConfig, /location\.replace\([^)]*location\.hash\)/,
    'the language preference redirect must keep the hash, so the forward above runs on the /zh-Hans URL');
  // A forward keeps the reader's SDK choice, and the agent SDK choice where the destination has FrameworkTabs.
  assert.equal(routeDestination('/build-ai-agents/use-dex-with-agent-sdks/', '#complete-files', [], '?framework=eino'),
    '/reference/agents/agent-sdk-adapters/?framework=eino#complete-files');
  assert.equal(routeDestination('/build-ai-agents/use-dex-with-agent-sdks/', '#what-runs-again', [], '?framework=eino&sdk=go'),
    '/reference/agents/failures/?sdk=go#what-runs-again');
  assert.equal(routeDestination('/zh-Hans/reference/agents/approvals/', '#effect-classes', [], '?framework=mastra'),
    '/zh-Hans/build-ai-agents/use-dex-with-agent-sdks/?framework=mastra#give-each-tool-a-policy');
  assert.equal(routeDestination('/reference/agents/approvals/', '#next'), '/build-ai-agents/use-dex-with-agent-sdks/#next',
    'the old Tool Calls page Next section lands on the guide Next section');
}
// The old agent guide pages' framework files name the same framework's file of Use Dex with Agent SDKs.
for (const [localeRoot, prefix] of [['', ''], ['zh-Hans/', '/zh-Hans']]) {
  for (const [oldFile, newFile] of [
    ['quick-start.claude-agent-sdk.md', 'use-dex-with-agent-sdks.claude-agent-sdk.md'],
    ['quick-start.mastra.md', 'use-dex-with-agent-sdks.mastra.md'],
    ['add-to-your-agent.openai-agents-sdk.typescript.md', 'use-dex-with-agent-sdks.openai-agents-sdk.typescript.md'],
    // The renamed page's own old framework files.
    ['agent-sdks.claude-agent-sdk.md', 'use-dex-with-agent-sdks.claude-agent-sdk.md'],
    ['agent-sdks.openai-agents-sdk.python.md', 'use-dex-with-agent-sdks.openai-agents-sdk.python.md'],
    ['connectors-as-tools.mastra.md', 'connectors-as-tools.mastra.md'],
  ]) {
    const notice = await readFile(join(root, localeRoot, 'agent-frameworks', oldFile), 'utf8');
    const newPath = `build-ai-agents/${newFile}`;
    assert.ok(notice.includes(`](https://docs.superdurable.io${prefix}/${newPath})`),
      `${localeRoot}agent-frameworks/${oldFile} must link ${newPath}`);
    await access(join(root, localeRoot, ...newPath.split('/')));
  }
}
// Every renamed page: its old URL redirects straight to the new one in both locales, the new URL is canonical
// and in the sitemap, the old one is not, and its old Markdown file names the new Markdown file.
{
  const renamedPages = JSON.parse(await readFile(join(docsRoot, 'renamed-pages.json'), 'utf8'));
  assert.equal(renamedPages.length, 57, 'renamed-pages.json lists every renamed page');
  for (const {from, to, languages = [], frameworks = {}} of renamedPages) {
    for (const locale of ['', '/zh-Hans']) {
      const oldRoute = routeWithTrailingSlash(`${locale}${from}`);
      const newRoute = routeWithTrailingSlash(`${locale}${to}`);
      assert.equal(expectedRedirects.get(oldRoute), redirectTargetWithTrailingSlash(newRoute), `${oldRoute} must redirect to ${newRoute}`);
      assert.equal(actualRedirects.get(oldRoute), redirectTargetWithTrailingSlash(newRoute), `the build must redirect ${oldRoute}`);
      assert.ok(canonicalPages.has(new URL(newRoute, siteOrigin).href), `${newRoute} must be a canonical page`);
      assert.ok(sitemapUrls.includes(new URL(newRoute, siteOrigin).href), `${newRoute} must be in the sitemap`);
      assert.equal(sitemapUrls.includes(new URL(oldRoute, siteOrigin).href), false, `${oldRoute} must leave the sitemap`);
      const oldMarkdown = await readFile(join(root, `${oldRoute.slice(1, -1)}.md`), 'utf8');
      assert.ok(oldMarkdown.includes(`](${siteOrigin}${newRoute.slice(0, -1)}.md)`), `${oldRoute.slice(0, -1)}.md must name ${newRoute.slice(0, -1)}.md`);
      // Notices cover exactly the language and framework files the old page published.
      const oldFile = oldRoute.slice(1, -1);
      const oldName = oldFile.split('/').at(-1);
      const expectedFiles = [oldName, ...languages.map(language => `${oldName}.${language}`),
        ...Object.entries(frameworks).flatMap(([framework, frameworkLanguages]) =>
          [framework, ...frameworkLanguages.map(language => `${framework}.${language}`)].map(variant => `${oldName}.${variant}`))]
        .map(name => `${name}.md`);
      const writtenFiles = (await readdir(join(root, oldFile, '..')))
        .filter(name => name.startsWith(`${oldName}.`) && name.endsWith('.md'));
      assert.deepEqual(writtenFiles.sort(), expectedFiles.sort(), `${oldFile} Markdown notices`);
    }
  }
  // Old fragment links still land on their section: the redirect keeps the hash, then the section forward runs.
  const {movedSectionDestination: forwardOldFragment} = await import(new URL('../src/movedSectionAnchors.mjs', import.meta.url));
  for (const [oldUrl, finalUrl] of [
    ['/components/#next', '/production-operations/#run-in-production'],
    ['/zh-Hans/concepts/change-flow-code/#time-travel', '/zh-Hans/production-operations/operate-and-debug/#time-travel'],
    ['/agent-frameworks/agent-sdks/#web-handler', '/reference/agents/agent-sdk-adapters/#web-handler'],
    ['/intro/compared-to-temporal/#run-the-server', '/evaluate-dex/dex-vs-temporal/operations/#run-the-server'],
    ['/reference/agents/frameworks/#built-in-agent-loop', '/reference/agents/dex-agent-framework/'],
    ['/build-with-ai/agent-skills/#install-and-use', '/agent-skills/#install-and-use-dex-skills'],
    // A Chinese reader stays under /zh-Hans on the reference, from the old and the new guide URL.
    ['/zh-Hans/agent-frameworks/agent-sdks/#web-handler', '/zh-Hans/reference/agents/agent-sdk-adapters/#web-handler'],
    ['/zh-Hans/build-ai-agents/use-dex-with-agent-sdks/#connector-triggers',
      '/zh-Hans/reference/agents/connector-triggers/#start-and-feed-sessions'],
  ]) {
    const {pathname, hash} = new URL(oldUrl, siteOrigin);
    const redirect = expectedRedirects.get(routeWithTrailingSlash(pathname));
    const landing = redirect ? new URL(redirect).pathname : pathname;
    assert.equal(forwardOldFragment(landing, hash), finalUrl, `${oldUrl} must end at ${finalUrl}`);
    const [finalPath, finalId] = finalUrl.split('#');
    const finalHtml = await readFile(join(root, ...finalPath.split('/').filter(Boolean), 'index.html'), 'utf8');
    if (finalId) assert.ok(finalHtml.includes(`id="${finalId}"`), `${finalUrl} lacks its section`);
  }
  // A section that kept its id on the renamed page lands there directly through the hash-keeping redirect.
  for (const [oldUrl, id] of [['/concepts/failover-and-deploys/', 'next'], ['/zh-Hans/use-cases/customer-refund/', 'next']]) {
    const landing = new URL(expectedRedirects.get(oldUrl)).pathname;
    const html = await readFile(join(root, ...landing.split('/').filter(Boolean), 'index.html'), 'utf8');
    assert.ok(html.includes(`id="${id}"`), `${oldUrl}#${id} must land on ${landing}#${id}`);
  }
}
// A concept page's Go file links the Go reference, and the note about the Python reference stays in the Python file.
{
  const stepGo = await readFile(join(root, 'concepts/step.go.md'), 'utf8');
  assert.match(stepGo, /\]\(https:\/\/docs\.superdurable\.io\/reference\/go\/step\.md\)/);
  assert.doesNotMatch(stepGo, /reference\/python\/step\.md|The links below open the Python reference/);
  const stepPython = await readFile(join(root, 'concepts/step.md'), 'utf8');
  assert.match(stepPython, /The links below open the Python reference/);
  assert.equal(await readFile(join(root, 'concepts/step.python.md'), 'utf8'), stepPython);
  assert.match(stepPython, /^---\n[\s\S]*?\n---\n\n> Index of every page for AI agents: https:\/\/docs\.superdurable\.io\/llms\.txt\n/);
}
console.log(`Markdown audit passed for ${markdownPages} docs pages in both locales, SDK snippets, and llms.txt indexes.`);

const robots = await readFile(join(root, 'robots.txt'), 'utf8');
assert.match(robots, /^User-agent: \*$/m);
assert.match(robots, /^Allow: \/$/m);
assert.doesNotMatch(robots, /^Disallow:\s*\/$/m);
assert.match(robots, /^Sitemap: https:\/\/docs\.superdurable\.io\/sitemap\.xml$/m);
assert.match(robots, /^Sitemap: https:\/\/docs\.superdurable\.io\/zh-Hans\/sitemap\.xml$/m);

console.log(
  `Docs shell and SEO audit passed for ${canonicalPages.size} canonical routes and ${actualRedirects.size} redirects.`,
);

function assertDexSkillHostTabs(html, otherClientsLabel, isChinese) {
  const tabLabels = [...html.matchAll(/role="tab"[^>]*>([^<]+)<\/li>/g)].map((match) => match[1]);
  // One tab per vendor: Claude, Codex, and Antigravity first; each tab covers the CLI, then the desktop app.
  assert.deepEqual(tabLabels, ['Claude', 'Codex', 'Antigravity', 'Cursor', otherClientsLabel]);
  assert.match(html, /role="tab"[^>]*aria-selected="true"[^>]*>Claude<\/li>/);
  assert.equal((html.match(/role="tabpanel"/g) ?? []).length, 5);
  for (const client of ['Claude Code CLI', 'Claude Desktop', 'Codex CLI', 'Codex Desktop']) {
    assert.match(html, new RegExp(`<h3[^>]*>${client}</h3>`), `the host tabs need a ${client} section`);
  }
  // Only string CodeBlock children render the theme-code-block container with its copy button.
  const codeBlocks = (html.match(/class="[^"]*\btheme-code-block\b/g) ?? []).length;
  assert.ok(codeBlocks >= 8, 'skill host code blocks must render as highlighted CodeBlocks');
  assert.equal((html.match(/<pre\b/g) ?? []).length, codeBlocks, 'every skill host code block needs CodeBlock highlighting and a copy button');

  const text = htmlText(html);
  assert.match(text, /@Dex /);
  assert.match(text, /\/superdurable-dex:(?:dex-app-builder|dex-sdk|dex-connector-contributor) /);
  assert.match(text, /codex plugin marketplace add superdurable\/dex-skills/);
  assert.match(text, /codex plugin add superdurable-dex@superdurable/);
  assert.match(text, /npx skills add superdurable\/dex-skills --skill '\*' --agent codex --global/);
  assert.match(text, /claude plugin marketplace add superdurable\/dex-skills/);
  assert.match(text, /claude plugin install superdurable-dex@superdurable/);
  assert.match(text, /npx skills add superdurable\/dex-skills --skill '\*' --agent claude-code --global/);
  assert.match(text, /cursor-agent/);
  assert.match(text, /npx skills add superdurable\/dex-skills --skill '\*' --agent cursor --global/);
  // Antigravity loads the Plugin from the repository URL; it has no marketplace add command.
  assert.match(text, /agy plugin install https:\/\/github\.com\/superdurable\/dex-skills/);
  assert.match(text, /npx skills add superdurable\/dex-skills --skill '\*' --agent antigravity --global/);
  assert.match(text, /npx skills add superdurable\/dex-skills --skill '\*' --global/);
  assert.match(text, /npx skills add superdurable\/dex-skills --skill '\*' --agent <agent-id> --global/);
  assert.match(text, /npx skills update dex-app-builder dex-sdk dex-connector-contributor --global/);
  assert.match(text, isChinese ? /Plugin（推荐）/ : /Plugin \(recommended\)/);
  assert.match(text, isChinese ? /独立 Skill（Standalone）/ : /Standalone Skills/);
  assert.match(text, isChinese ? /安装.*使用.*更新/s : /Install.*Use.*Update/s);
}

function headerLinks(html) {
  return [...html.matchAll(/<a\b[^>]*\bhref="([^"]*)"[^>]*>([^<]*)<\/a>/g)].map((match) => [match[2], match[1]]);
}

function htmlText(html) {
  return html
    .replace(/<[^>]*>/g, '')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&#x27;', "'")
    .replaceAll('&quot;', '"')
    .replaceAll('&amp;', '&');
}

async function collectOutputFiles(directory) {
  const entries = await readdir(directory, {withFileTypes: true});
  const files = await Promise.all(
    entries.map((entry) => {
      const entryPath = join(directory, entry.name);
      return entry.isDirectory() ? collectOutputFiles(entryPath) : [entryPath];
    }),
  );
  return files.flat();
}

function relativeOutputPath(filePath) {
  return relative(root, filePath).split(sep).join('/');
}

function routeFromIndexFile(filePath) {
  const outputPath = relativeOutputPath(filePath);
  if (outputPath === 'index.html') {
    return '/';
  }
  return `/${outputPath.slice(0, -'index.html'.length)}`;
}

function routeWithTrailingSlash(pathname) {
  const route = new URL(pathname, siteOrigin).pathname.replace(/\/+$/, '');
  return route === '' ? '/' : `${route}/`;
}

// The absolute redirect target with the trailing-slash rule applied to its path only; search and hash stay.
function redirectTargetWithTrailingSlash(target) {
  const url = new URL(target, siteOrigin);
  return new URL(`${routeWithTrailingSlash(url.pathname)}${url.search}${url.hash}`, siteOrigin).href;
}

function htmlTags(html, tagName) {
  return html.match(new RegExp(`<${tagName}\\b[^>]*>`, 'gi')) ?? [];
}

function attributeValue(tag, attributeName) {
  const match = tag.match(new RegExp(`\\b${attributeName}=(['"])(.*?)\\1`, 'i'));
  return match?.[2];
}

function linkTargets(html, relationship) {
  return htmlTags(html, 'link')
    .filter((tag) => attributeValue(tag, 'rel')?.split(/\s+/).includes(relationship))
    .map((tag) => attributeValue(tag, 'href'))
    .filter((href) => href !== undefined);
}

function anchorTargets(html) {
  return htmlTags(html, 'a')
    .map((tag) => attributeValue(tag, 'href'))
    .filter((href) => href !== undefined && !/^(?:mailto:|tel:|javascript:)/i.test(href));
}

function alternateLanguageLinks(html) {
  const entries = htmlTags(html, 'link')
    .filter((tag) => attributeValue(tag, 'rel')?.split(/\s+/).includes('alternate'))
    .map((tag) => [attributeValue(tag, 'hreflang'), attributeValue(tag, 'href')]);
  assert.equal(
    new Set(entries.map(([language]) => language)).size,
    entries.length,
    'alternate-language declarations must be unique',
  );
  return Object.fromEntries(entries);
}

function expectedAlternateLanguageLinks(route) {
  const unlocalizedRoute = route.startsWith('/zh-Hans/')
    ? route.slice('/zh-Hans'.length)
    : route;
  const englishUrl = new URL(unlocalizedRoute, siteOrigin).href;
  const chineseUrl = new URL(`/zh-Hans${unlocalizedRoute}`, siteOrigin).href;
  return {
    en: englishUrl,
    'zh-Hans': chineseUrl,
    'x-default': englishUrl,
  };
}

function metaRefreshTarget(html) {
  const refreshTag = htmlTags(html, 'meta').find(
    (tag) => attributeValue(tag, 'http-equiv')?.toLowerCase() === 'refresh',
  );
  if (refreshTag === undefined) {
    return undefined;
  }
  const content = attributeValue(refreshTag, 'content') ?? '';
  return content.match(/^\s*0\s*;\s*url=(.+)\s*$/i)?.[1];
}

function hasNoIndexOrNoFollow(html) {
  return htmlTags(html, 'meta').some((tag) => {
    if (attributeValue(tag, 'name')?.toLowerCase() !== 'robots') {
      return false;
    }
    return /(?:^|[,\s])(noindex|nofollow)(?:$|[,\s])/i.test(attributeValue(tag, 'content') ?? '');
  });
}

function visitMarkdown(node, visitor) {
  visitor(node);
  node.children?.forEach(child => visitMarkdown(child, visitor));
}
