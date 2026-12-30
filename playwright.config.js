import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests',
  testMatch: 'summary-browser.spec.js',
  timeout: 60000,
  use: { browserName: 'chromium' },
  webServer: {
    command: 'node tests/serve.mjs',
    url: 'http://127.0.0.1:4173/index.html',
    reuseExistingServer: !process.env.CI,
    timeout: 10000
  }
});
