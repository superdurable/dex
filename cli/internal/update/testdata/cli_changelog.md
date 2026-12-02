---
title: "Change log"
description: "This page lists user-visible changes to dexcli, newest first. Each section covers one release."
canonical_url: "https://docs.superdurable.io/reference/cli/changelog/"
source: "docs/reference/cli/changelog.mdx"
locale: "en"
---

> Index of every page for AI agents: https://docs.superdurable.io/llms.txt

# Change log

This page lists user-visible changes to dexcli, newest first. Each section covers one release.

<a id="v1-48"></a>

## 1.48

| Version                                                                   | Released   | Changes                        | Release                                                                     |
| ------------------------------------------------------------------------- | ---------- | ------------------------------ | --------------------------------------------------------------------------- |
| [1.48.2](https://docs.superdurable.io/reference/cli/changelog.md#v1-48-2) | 2026-12-01 | 1 added, 1 changed             | [cli-v1.48.2](https://github.com/superdurable/dex/releases/tag/cli-v1.48.2) |
| [1.48.1](https://docs.superdurable.io/reference/cli/changelog.md#v1-48-1) | 2026-11-29 | 6 added, 4 changed, 5 fixed    | [cli-v1.48.1](https://github.com/superdurable/dex/releases/tag/cli-v1.48.1) |
| [1.48.0](https://docs.superdurable.io/reference/cli/changelog.md#v1-48-0) | 2026-11-23 | 1 breaking, 4 added, 4 changed | [cli-v1.48.0](https://github.com/superdurable/dex/releases/tag/cli-v1.48.0) |

<a id="v1-48-2"></a>

### 1.48.2 (2026-12-01)

**Added**

- **dexcli agents-tui** reads and writes encrypted agent sessions. It takes the payload key file's path from the launch document's **dex.payload_codec**, lists the **payload_codec** capability in **--describe**, and names a key file that cannot decrypt the session.

**Changed**

- **dexcli dev** and **dexcli web** bundle **Dex Web** 1.45.20. See the [Dex Web change log](https://docs.superdurable.io/reference/web/changelog.md#v1-45).

<a id="v1-48-1"></a>

### 1.48.1 (2026-11-29)

**Added**

- **dexcli dev** adds flags to test how applications handle lost Worker results and requires server-zd 0.1.38 or later. [Reference](https://docs.superdurable.io/reference/cli.md#start-locally)

**Changed**

- The Flow Definition Graph schema accepts the diagnostic severity **info**. Diagnostics sort as error, warning, then info.

**Fixed**

- **dexcli visualize** accepts a TypeScript **Wait.allOf** or **Wait.anyOf** argument that spreads a map of **SubFlow\.run** calls, as in the Parallel SubFlows example, and draws one SubFlow condition for it, as for Python, instead of reporting **dynamic_wait_condition**.

<a id="v1-48-0"></a>

### 1.48.0 (2026-11-23)

**Breaking**

- **dexcli visualize** generates only Flow Definition Graph 2.0. Remove **--schema-version 1.0** from scripts to avoid a usage error.

**Added**

- Use **dexcli visualize --flow** to select a Flow by its registered type when a source file defines multiple Flows.

**Changed**

- **dexcli dev** and **dexcli web** bundle **Dex Web** 1.45.19. See the [Dex Web change log](https://docs.superdurable.io/reference/web/changelog.md#v1-45).

<a id="v1-47"></a>

## 1.47

| Version                                                                     | Released   | Changes                     | Release                                                                       |
| --------------------------------------------------------------------------- | ---------- | --------------------------- | ----------------------------------------------------------------------------- |
| [1.47.19](https://docs.superdurable.io/reference/cli/changelog.md#v1-47-19) | 2026-11-20 | no user-visible changes     | [cli-v1.47.19](https://github.com/superdurable/dex/releases/tag/cli-v1.47.19) |
| [1.47.10](https://docs.superdurable.io/reference/cli/changelog.md#v1-47-10) | 2026-11-16 | 1 added, 1 changed          | [cli-v1.47.10](https://github.com/superdurable/dex/releases/tag/cli-v1.47.10) |

<a id="v1-47-19"></a>

### 1.47.19 (2026-11-20)

No user-visible changes.

<a id="v1-47-10"></a>

### 1.47.10 (2026-11-16)

**Added**

- **dexcli version check** also reports **serverEngine**, and **dexcli dev**
  prints the **Server version** line with the version and protocol range of
  server-zd once it is ready. See
  [Check protocol compatibility](https://docs.superdurable.io/reference/cli.md#check-protocol-compatibility).

**Changed**

- **dexcli dev** opens Dex Web by default only when stdout is a terminal and **CI** is empty or unset. Set **--open=true** to always open it or **--open=false** to keep it closed. [Reference](https://docs.superdurable.io/reference/cli.md#start-locally).

<a id="v1-33"></a>

## 1.33

| Version                                                                   | Released   | Changes   | Release                                                                     |
| ------------------------------------------------------------------------- | ---------- | --------- | --------------------------------------------------------------------------- |
| [1.33.0](https://docs.superdurable.io/reference/cli/changelog.md#v1-33-0) | 2026-11-02 | 1 changed | [cli-v1.33.0](https://github.com/superdurable/dex/releases/tag/cli-v1.33.0) |

Reference: [1.33.x](https://docs.superdurable.io/reference/cli.md).

<a id="v1-33-0"></a>

### 1.33.0 (2026-11-02)

**Changed**

- **dexcli dev** now bundles server-zd 0.1.15, which supports hot standby takeover and administrative step-down. [Reference](https://docs.superdurable.io/reference/cli.md#start-locally).

Older releases: [GitHub releases](https://github.com/superdurable/dex/releases?q=cli-v\&expanded=true).
