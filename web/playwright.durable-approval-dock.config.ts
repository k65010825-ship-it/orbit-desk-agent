import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'durable-approval-dock.spec.ts',
  workers: 1,
  retries: 0,
  reporter: 'line',
  outputDir: '/tmp/rakazo-172-durable-approval',
  use: {
    browserName: 'chromium',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
