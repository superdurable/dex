// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

/// <reference types="vitest/config" />

import { fileURLToPath, URL } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  // Relative asset URLs let the Go server mount Dex Web under any base path; it rewrites index.html per request.
  base: './',
  plugins: [react()],
  resolve: {
    preserveSymlinks: true,
    alias: {
      '@': fileURLToPath(new URL('.', import.meta.url)),
    },
  },
  server: {
    proxy: {
      '/api': process.env.DEX_WEB_PROXY ?? 'http://127.0.0.1:8902',
      '/healthz': process.env.DEX_WEB_PROXY ?? 'http://127.0.0.1:8902',
			'/readyz': process.env.DEX_WEB_PROXY ?? 'http://127.0.0.1:8902',
    },
  },
  build: {
    outDir: 'assets/dist',
    emptyOutDir: true,
  },
  test: {
    // Vitest blanks CSS imports; tests must read the stylesheet Dex Web sends to Studio frames.
    css: { include: [/\/connectorStudio\.css\?raw$/] },
    setupFiles: ['./vitest.setup.ts'],
  },
});
