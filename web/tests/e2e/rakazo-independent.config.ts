import { defineConfig } from '@playwright/test';

const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
if (!executablePath) throw new Error('Set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH');

export default defineConfig({
  testDir: '.',
  workers: 1,
  retries: 0,
  timeout: 240000,
  reporter: 'line',
  outputDir: process.env.RAKAZO_EVIDENCE_DIR || '/tmp/opendot-rakazo-independent',
  use: {
    browserName: 'chromium',
    launchOptions: {
      executablePath,
      args: process.env.RAKAZO_CHROMIUM_NO_SANDBOX === '1' ? ['--no-sandbox'] : [],
    },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
