import { defineConfig } from '@playwright/test';

if (process.env.OUTVEXA_BROWSER_E2E !== '1') throw new Error('Start this suite with scripts/browser-e2e-env.mjs.');

const api = 'http://127.0.0.1:4138';
const web = 'http://127.0.0.1:3138';
const env = { APP_URL: web, API_PORT: '4138', EMN_API_INTERNAL_URL: api, NEXT_DIST_DIR: '.next-e2e/drafts' };

export default defineConfig({
  testDir: './e2e',
  testMatch: 'draft-preparation.spec.ts',
  timeout: 120_000,
  workers: 1,
  reporter: 'list',
  use: { baseURL: web, channel: 'chrome', actionTimeout: 15_000, screenshot: 'only-on-failure' },
  webServer: [
    { command: 'node --import tsx backend/src/main.ts', url: `${api}/healthz`, env, timeout: 60_000 },
    { command: 'node --import tsx worker/src/browser-e2e.ts', wait: { stdout: /draft worker ready/ }, env, timeout: 60_000 },
    { command: 'node node_modules/next/dist/bin/next dev -p 3138 -H 127.0.0.1', cwd: 'frontend', url: `${web}/login`, env, timeout: 90_000 },
  ],
});
