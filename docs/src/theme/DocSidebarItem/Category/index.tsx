/**
 * Copyright (c) Facebook, Inc. and its affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

import React, {
  type ComponentProps,
  type ReactNode,
  useEffect,
} from 'react';
import clsx from 'clsx';
import {
  ThemeClassNames,
  Collapsible,
  useCollapsible,
} from '@docusaurus/theme-common';
import {isSamePath} from '@docusaurus/theme-common/internal';
import {isActiveSidebarItem} from '@docusaurus/plugin-content-docs/client';
import Link from '@docusaurus/Link';
import {translate} from '@docusaurus/Translate';
import DocSidebarItems from '@theme/DocSidebarItems';
import type {Props} from '@theme/DocSidebarItem/Category';
import {docsSectionIcons, isDocsSectionKey} from '@site/src/components/docsSections';

function SidebarSectionIcon({section}: {section: unknown}): ReactNode {
  if (!isDocsSectionKey(section)) {
    return null;
  }
  const Icon = docsSectionIcons[section];
  return (
    <span className="sidebar-section-icon" data-docs-section={section} aria-hidden="true">
      <Icon size={15} strokeWidth={2.25} />
    </span>
  );
}

function CollapseButton({
  collapsed,
  categoryLabel,
  onClick,
}: {
  collapsed: boolean;
  categoryLabel: string;
  onClick: ComponentProps<'button'>['onClick'];
}) {
  return (
    <button
      aria-label={
        collapsed
          ? translate(
              {
                id: 'theme.DocSidebarItem.expandCategoryAriaLabel',
                message: "Expand sidebar category '{label}'",
                description: 'The ARIA label to expand the sidebar category',
              },
              {label: categoryLabel},
            )
          : translate(
              {
                id: 'theme.DocSidebarItem.collapseCategoryAriaLabel',
                message: "Collapse sidebar category '{label}'",
                description: 'The ARIA label to collapse the sidebar category',
              },
              {label: categoryLabel},
            )
      }
      aria-expanded={!collapsed}
      type="button"
      className="clean-btn menu__caret"
      onClick={onClick}
    />
  );
}

export default function DocSidebarItemCategory({
  item,
  onItemClick,
  activePath,
  level,
  ...props
}: Props): ReactNode {
  const {items, label, collapsible, className, href} = item;
  const listedHref = href && !item.linkUnlisted ? href : undefined;
  const isActive = isActiveSidebarItem(item, activePath);
  const isCurrentPage = isSamePath(href, activePath);
  // Categories start collapsed; only the path to the current page opens.
  const {collapsed, setCollapsed} = useCollapsible({
    initialState: () => collapsible && !isActive && (item.collapsed ?? true),
  });

  // Opening a page inside a collapsed category reveals it.
  useEffect(() => {
    if (isActive) {
      setCollapsed(false);
    }
  }, [isActive, activePath, setCollapsed]);

  const updateCollapsed = (toCollapsed: boolean = !collapsed) => {
    setCollapsed(toCollapsed);
  };

  return (
    <li
      className={clsx(
        ThemeClassNames.docs.docSidebarItemCategory,
        ThemeClassNames.docs.docSidebarItemCategoryLevel(level),
        'menu__list-item',
        {
          'menu__list-item--collapsed': collapsed,
        },
        className,
      )}>
      <div
        className={clsx('menu__list-item-collapsible', {
          'menu__list-item-collapsible--active': isCurrentPage,
        })}>
        {collapsible && !href ? (
          // A group without its own page is a button, so it never navigates, even before hydration.
          <button
            type="button"
            className="clean-btn menu__link menu__link--sublist menu__link--sublist-caret"
            onClick={() => {
              onItemClick?.(item);
              updateCollapsed();
            }}
            aria-expanded={!collapsed}>
            <SidebarSectionIcon section={item.customProps?.section} />
            {label}
          </button>
        ) : (
          <Link
            className={clsx('menu__link', {
              'menu__link--sublist': collapsible,
              'menu__link--active': isCurrentPage,
            })}
            onClick={(event) => {
              onItemClick?.(item);
              if (collapsible && isCurrentPage) {
                event.preventDefault();
                updateCollapsed();
              }
            }}
            aria-current={isCurrentPage ? 'page' : undefined}
            href={listedHref}
            {...props}>
            <SidebarSectionIcon section={item.customProps?.section} />
            {label}
          </Link>
        )}
        {href && collapsible && (
          <CollapseButton
            collapsed={collapsed}
            categoryLabel={label}
            onClick={(event) => {
              event.preventDefault();
              updateCollapsed();
            }}
          />
        )}
      </div>

      <Collapsible lazy as="ul" className="menu__list" collapsed={collapsed}>
        <DocSidebarItems
          items={items}
          tabIndex={collapsed ? -1 : 0}
          onItemClick={onItemClick}
          activePath={activePath}
          level={level + 1}
        />
      </Collapsible>
    </li>
  );
}
