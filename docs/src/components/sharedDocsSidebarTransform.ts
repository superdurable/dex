/*
 * Copyright (c) 2026 Super Durable, Inc.
 *
 * Licensed under the Super Durable Source License 1.0.
 * You may not use this file except in compliance with the License.
 * See the LICENSE file in the repository root.
 *
 * SPDX-License-Identifier: LicenseRef-Super-Durable-1.0
 */

// Only type imports, so tests/shared-docs-sidebar.test.mjs can load this file with Node's type stripping.
import type {PropSidebar, PropSidebarItem, PropSidebarItemLink} from '@docusaurus/plugin-content-docs';

export type ReferenceSidebars = Record<string, Record<string, PropSidebar>>;

const referencePluginPrefix = 'reference-';

function versionSelectorItem(component: string): PropSidebarItem {
  return {
    type: 'html',
    value: '',
    className: 'reference-version-selector-item',
    defaultStyle: false,
    customProps: {referencePluginId: `${referencePluginPrefix}${component}`},
  };
}

function isLinkTo(item: PropSidebarItem, href: string): item is PropSidebarItemLink {
  return item.type === 'link' && item.href === href;
}

/**
 * Returns the items with the page at href first, labeled as the overview, and listed once. An existing link to
 * that page is moved and relabeled, so it keeps its doc metadata; otherwise a plain link is added.
 */
function putOverviewFirst(items: PropSidebar, href: string, overviewLabel: string): PropSidebar {
  const existing = items.find((child) => isLinkTo(child, href));
  const overview: PropSidebarItem = existing ? {...existing, label: overviewLabel} : {type: 'link', label: overviewLabel, href};
  return [overview, ...items.filter((child) => !isLinkTo(child, href))];
}

// Group headers only expand and collapse: a header that opens a page becomes that page's Overview item.
function moveReferenceHeaderLinks(items: PropSidebar, overviewLabel: string): PropSidebar {
  return items.map((item): PropSidebarItem => {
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
 */
export function expandReferenceEntries(
  items: PropSidebar,
  references: ReferenceSidebars,
  activeComponent: string | undefined,
  activeVersionName: string | undefined,
  overviewLabel: string,
): PropSidebar {
  return items.map((item): PropSidebarItem => {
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
