/*
 * Copyright (c) 2026 Super Durable, Inc.
 *
 * Licensed under the Super Durable Source License 1.0.
 * You may not use this file except in compliance with the License.
 * See the LICENSE file in the repository root.
 *
 * SPDX-License-Identifier: LicenseRef-Super-Durable-1.0
 */

import {useMemo} from 'react';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import {usePluginData} from '@docusaurus/useGlobalData';
import {useActiveDocContext, useActivePlugin} from '@docusaurus/plugin-content-docs/client';
import type {PropSidebar} from '@docusaurus/plugin-content-docs';
import {expandReferenceEntries} from '@site/src/sharedDocsSidebarTransform.mjs';

type ReferenceSidebars = Record<string, Record<string, PropSidebar>>;

const referencePluginPrefix = 'reference-';

/**
 * Returns the main docs sidebar with the Developer Reference components expanded for the current page. Every
 * sidebar the site renders, including the home page's phone drawer, uses it.
 */
export function useSharedDocsSidebar(): PropSidebar {
  const {mainSidebar, references} = usePluginData('shared-docs-sidebar') as {
    mainSidebar: PropSidebar;
    references: ReferenceSidebars;
  };
  const {pluginId} = useActivePlugin({failfast: true})!;
  const {activeVersion} = useActiveDocContext(pluginId);
  const activeComponent = pluginId.startsWith(referencePluginPrefix)
    ? pluginId.slice(referencePluginPrefix.length)
    : undefined;
  const activeVersionName = activeComponent ? activeVersion?.name : undefined;
  const {i18n} = useDocusaurusContext();
  const overviewLabel = i18n.currentLocale === 'zh-Hans' ? '概览' : 'Overview';
  return useMemo(
    () => expandReferenceEntries(mainSidebar, references, activeComponent, activeVersionName, overviewLabel),
    [mainSidebar, references, activeComponent, activeVersionName, overviewLabel],
  );
}
