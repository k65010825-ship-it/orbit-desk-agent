import { defineConfig, devices } from '@playwright/test';

// Start a local Vite server separately for the fixture harness. The product
// test uses its own disposable HTTP server and SQLite database.
const systemChromium = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
export default defineConfig({
  testDir: './tests/e2e',
  testMatch: ['computer-read-panel.spec.ts', 'computer-read-product.spec.ts'],
  workers: 1,
  retries: 0,
  reporter: 'line',
  use: {
    ...devices['Pixel 7'],
    baseURL: process.env.OPENDOT_VERIFY_BASE_URL ?? 'http://127.0.0.1:5288',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
    launchOptions: systemChromium
      ? { executablePath: systemChromium }
      : undefined,
  },
});
