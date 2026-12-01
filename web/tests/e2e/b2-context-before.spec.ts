import { expect, test } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';
test('capture private context baseline', async ({ browser }) => {
  test.setTimeout(120000);
  const f = await botHandoffHttpFixture();
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    await f.createGroup();
    for (const viewport of [
      { width: 1280, height: 800 },
      { width: 1440, height: 900 },
      { width: 1920, height: 1080 },
    ])
      for (const theme of ['light', 'dark']) {
        const context = await browser.newContext({ viewport });
        try {
          await context.addInitScript(
            (value) => localStorage.setItem('miniclaw-theme', value),
            theme,
          );
          expect(
            (
              await context.request.post(f.origin + '/api/auth/login', {
                data: f.credentials,
              })
            ).status(),
          ).toBe(200);
          const page = await context.newPage();
          await page.goto(f.origin + '/bots');
          await expect(page.getByPlaceholder('输入消息...')).toBeVisible();
          await page
            .getByRole('button', { name: '展开上下文面板', exact: true })
            .click();
          await expect(
            page.locator('.private-context[aria-hidden="false"]'),
          ).toBeVisible();
          await page.screenshot({
            path: test
              .info()
              .outputPath(`context-${viewport.width}-${theme}.png`),
            animations: 'disabled',
            scale: 'css',
          });
          expect(f.requests).toHaveLength(0);
        } finally {
          await context.close();
        }
      }
  } finally {
    await f.dispose();
  }
});
