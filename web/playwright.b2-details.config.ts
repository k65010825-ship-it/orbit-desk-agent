import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'b2-message-details.spec.ts',
  workers: 1,
  retries: 0,
  reporter: 'line',
  outputDir: '/tmp/rakazo-172-b2-details',
  use: {
    browserName: 'chromium',
    baseURL: 'http://127.0.0.1:5179',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'npm run dev -- --host 127.0.0.1 --port 5179 --strictPort',
    url: 'http://127.0.0.1:5179/tests/e2e/b2-message-details-harness.html',
    reuseExistingServer: false,
    timeout: 120000,
  },
});
