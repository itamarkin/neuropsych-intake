import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests',
  testMatch: 'summary-browser.spec.js',
  fullyParallel: true,
  workers: process.env.CI ? 6 : undefined,
  timeout: 60000,
  expect: { timeout: 5000 },
  use: { browserName: 'chromium' },
  webServer: {
    command: 'node tests/serve.mjs',
    url: 'http://127.0.0.1:4173/index.html',
    reuseExistingServer: !process.env.CI,
    timeout: 10000
  }
});
