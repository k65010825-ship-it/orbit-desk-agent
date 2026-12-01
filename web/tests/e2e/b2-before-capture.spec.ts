import { expect, test } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';
test('capture baseline reading surfaces', async ({ browser }) => {
  test.setTimeout(120000);
  const f = await botHandoffHttpFixture();
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    const group = await f.createGroup();
    await f.json(
      await f.call(`/api/bot-groups/${group.groupId}/messages`, 'POST', {
        content: 'Geometry fixture message',
        mentions: [],
        dispatch: false,
      }),
    );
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
          await page.screenshot({
            path: test
              .info()
              .outputPath(`private-${viewport.width}-${theme}.png`),
            animations: 'disabled',
            scale: 'css',
          });
          await page.goto(f.origin + '/bot-groups/' + group.groupId);
          await expect(
            page.getByText('Geometry fixture message', { exact: true }),
          ).toBeVisible();
          await page.screenshot({
            path: test
              .info()
              .outputPath(`group-${viewport.width}-${theme}.png`),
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
