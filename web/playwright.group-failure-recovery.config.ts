import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'group-failure-recovery.spec.ts',
  workers: 1,
  retries: 0,
  reporter: 'line',
  outputDir: '/tmp/rakazo-172-group-failure-recovery',
  use: {
    browserName: 'chromium',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
