// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Super Durable Source License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Super-Durable-1.0

// Plain JavaScript, so tests/shared-docs-sidebar.test.mjs loads it on any supported Node.

/** @typedef {import('@docusaurus/plugin-content-docs').PropSidebar} PropSidebar */
/** @typedef {import('@docusaurus/plugin-content-docs').PropSidebarItem} PropSidebarItem */
/** @typedef {Record<string, Record<string, PropSidebar>>} ReferenceSidebars */

const referencePluginPrefix = 'reference-';

/**
 * @param {string} component
 * @returns {PropSidebarItem}
 */
function versionSelectorItem(component) {
  return {
    type: 'html',
    value: '',
    className: 'reference-version-selector-item',
    defaultStyle: false,
    customProps: {referencePluginId: `${referencePluginPrefix}${component}`},
  };
}

/**
 * @param {PropSidebarItem} item
 * @param {string} href
 * @returns {boolean}
 */
function isLinkTo(item, href) {
  return item.type === 'link' && item.href === href;
}

/**
 * Returns the items with the page at href first, labeled as the overview, and listed once. An existing link to
 * that page is moved and relabeled, so it keeps its doc metadata; otherwise a plain link is added.
 *
 * @param {PropSidebar} items
 * @param {string} href
 * @param {string} overviewLabel
 * @returns {PropSidebar}
 */
function putOverviewFirst(items, href, overviewLabel) {
  const existing = items.find((child) => isLinkTo(child, href));
  /** @type {PropSidebarItem} */
  const overview = existing ? {...existing, label: overviewLabel} : {type: 'link', label: overviewLabel, href};
  return [overview, ...items.filter((child) => !isLinkTo(child, href))];
}

// Group headers only expand and collapse: a header that opens a page becomes that page's Overview item.
/**
 * @param {PropSidebar} items
 * @param {string} overviewLabel
 * @returns {PropSidebar}
 */
function moveReferenceHeaderLinks(items, overviewLabel) {
  return items.map((item) => {
    if (item.type !== 'category') {
      return item;
    }
    const children = moveReferenceHeaderLinks(item.items, overviewLabel);
    if (!item.href) {
      return {...item, items: children};
    }
    const {href, linkUnlisted: _linkUnlisted, ...category} = item;
    return {...category, items: putOverviewFirst(children, href, overviewLabel)};
  });
}

/**
 * Returns the main sidebar with each Developer Reference component entry expanded into a group: the version
 * selector, then the component's index page as its Overview item, then that version's other pages. The active
 * component shows its active version; the others show their current version.
 *
 * @param {PropSidebar} items The main docs sidebar.
 * @param {ReferenceSidebars} references Each component's sidebar, by version name.
 * @param {string | undefined} activeComponent The component of the current page, if it is a reference page.
 * @param {string | undefined} activeVersionName The version of the current reference page.
 * @param {string} overviewLabel The locale's Overview label.
 * @returns {PropSidebar} The sidebar to render.
 */
export function expandReferenceEntries(items, references, activeComponent, activeVersionName, overviewLabel) {
  return items.map((item) => {
    if (item.type === 'category') {
      return {
        ...item,
        items: expandReferenceEntries(item.items, references, activeComponent, activeVersionName, overviewLabel),
      };
    }
    const component = item.customProps?.referenceComponent;
    if (item.type !== 'link' || typeof component !== 'string') {
      return item;
    }
    const versions = references[component];
    if (!versions) {
      return item;
    }
    const isActiveVersion = component === activeComponent && activeVersionName && versions[activeVersionName];
    const versionName = isActiveVersion ? activeVersionName : 'current';
    const versionItems = moveReferenceHeaderLinks(versions[versionName] ?? [], overviewLabel);
    const index = versionItems.find((child) => child.type === 'link' && child.docId === 'index');
    // The main sidebar entry opens the current index; an archived version without an index gets no Overview.
    const overviewHref = index?.type === 'link' ? index.href : versionName === 'current' ? item.href : undefined;
    const pages = overviewHref ? putOverviewFirst(versionItems, overviewHref, overviewLabel) : versionItems;
    return {
      type: 'category',
      label: item.label,
      collapsible: true,
      collapsed: true,
      customProps: item.customProps,
      items: [versionSelectorItem(component), ...pages],
    };
  });
}
