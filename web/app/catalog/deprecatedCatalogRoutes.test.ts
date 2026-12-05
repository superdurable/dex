// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const webRoot = fileURLToPath(new URL('../..', import.meta.url));

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

describe('whole-catalog routes', () => {
  it('are read by no frontend code; pages use the Flow type list and per-type reads', () => {
    // The route name is followed by a quote or backtick only where code requests the whole catalog.
    const deprecated = /\/api\/v2\/catalog|\/api\/flow-definitions['"`?]/;
    const readers = ['app', 'lib']
      .flatMap((directory) => sourceFiles(join(webRoot, directory)))
      .filter((path) => deprecated.test(readFileSync(path, 'utf8')))
      .map((path) => path.slice(webRoot.length));
    expect(readers).toEqual([]);
  });
});
