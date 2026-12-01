// Actual product HTTP/SQLite, staged local images only; no message is sent.
import { expect, test } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

test('staged image removal stays visible and usable by touch and keyboard', async ({
  browser,
}) => {
  test.setTimeout(120000);
  const f = await botHandoffHttpFixture();
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    await f.createGroup();
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZQAAAABJRU5ErkJggg==',
      'base64',
    );
    for (const mobile of [true, false]) {
      const context = await browser.newContext({
        viewport: mobile
          ? { width: 390, height: 844 }
          : { width: 1440, height: 900 },
        isMobile: mobile,
        hasTouch: mobile,
      });
      try {
        expect(
          (
            await context.request.post(f.origin + '/api/auth/login', {
              data: f.credentials,
            })
          ).status(),
        ).toBe(200);
        const page = await context.newPage();
        const posts: string[] = [];
        page.on('request', (r) => {
          if (
            r.method() === 'POST' &&
            new URL(r.url()).pathname.startsWith('/api/')
          )
            posts.push(new URL(r.url()).pathname);
        });
        await page.goto(f.origin + '/bots');
        await expect(page.getByPlaceholder('输入消息...')).toBeVisible();
        await page
          .locator('input[type=file][accept="image/*"]')
          .setInputFiles({
            name: 'fixture.png',
            mimeType: 'image/png',
            buffer: png,
          });
        const remove = page.getByRole('button', {
          name: '移除图片：fixture.png',
          exact: true,
        });
        await expect(remove).toBeVisible();
        expect(await remove.evaluate((e) => getComputedStyle(e).opacity)).toBe(
          '1',
        );
        const rect = (await remove.boundingBox())!;
        expect(rect.width).toBeGreaterThanOrEqual(44);
        expect(rect.height).toBeGreaterThanOrEqual(44);
        if (mobile) await remove.tap();
        else {
          await remove.focus();
          await expect(remove).toBeFocused();
          await page.keyboard.press('Enter');
        }
        await expect(remove).toHaveCount(0);
        await expect(page.getByText('已添加 1 张图片')).toHaveCount(0);
        expect(posts).toEqual([]);
        expect(f.requests).toHaveLength(0);
      } finally {
        await context.close();
      }
    }
  } finally {
    await f.dispose();
  }
});
