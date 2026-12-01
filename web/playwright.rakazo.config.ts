import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'rakazo-desktop-baseline.spec.ts',
  workers: 1,
  retries: 0,
  reporter: 'line',
  outputDir: process.env.RAKAZO_EVIDENCE_DIR || '/tmp/rakazo-172-after',
  use: {
    browserName: 'chromium',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
