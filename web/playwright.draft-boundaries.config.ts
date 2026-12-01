import { defineConfig, devices } from '@playwright/test';

const systemChromium = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'composer-draft-boundaries-http.spec.ts',
  workers: 1,
  retries: 0,
  reporter: 'line',
  use: {
    ...devices['Pixel 7'],
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
    launchOptions: systemChromium
      ? { executablePath: systemChromium }
      : undefined,
  },
});
