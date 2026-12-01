// Product HTTP/SQLite, synthetic content, no model dispatch.
import { expect, test } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

test('desktop reading columns align with the Composer and details stay reachable', async ({
  browser,
}) => {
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
    ]) {
      for (const theme of ['light', 'dark']) {
        const context = await browser.newContext({ viewport });
        await context.addInitScript(
          (value) => localStorage.setItem('miniclaw-theme', value),
          theme,
        );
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
          const dock = page.locator('[data-composer-dock]');
          const content = page.locator('.conversation-transcript-content');
          await expect(content).toHaveCount(1);
          const direct = await content.evaluate((e) => ({
              x: e.getBoundingClientRect().x,
              width: e.getBoundingClientRect().width,
            })),
            d = await dock.boundingBox();
          expect(direct).not.toBeNull();
          expect(d).not.toBeNull();
          expect(Math.abs(direct!.width - d!.width)).toBeLessThanOrEqual(2);
          expect(Math.abs(direct!.x - d!.x)).toBeLessThanOrEqual(2);
          await page.screenshot({
            path: test
              .info()
              .outputPath(`private-${viewport.width}-${theme}.png`),
            animations: 'disabled',
            scale: 'css',
          });
          await page.goto(f.origin + '/bot-groups/' + group.groupId);
          const article = page
            .locator('[data-message-id]')
            .filter({ hasText: 'Geometry fixture message' });
          await expect(article).toBeVisible();
          const groupBox = await article.boundingBox(),
            groupDock = await dock.boundingBox();
          const column = await page
            .locator('[data-conversation-timeline]')
            .evaluate((e) => {
              const rect = e.getBoundingClientRect(),
                css = getComputedStyle(e);
              const left = parseFloat(css.paddingLeft),
                right = parseFloat(css.paddingRight);
              return { x: rect.x + left, width: rect.width - left - right };
            });
          expect(groupBox).not.toBeNull();
          expect(groupDock).not.toBeNull();
          expect(Math.abs(column.width - groupDock!.width)).toBeLessThanOrEqual(
            2,
          );
          expect(Math.abs(column.x - groupDock!.x)).toBeLessThanOrEqual(2);
          expect(groupBox!.x).toBeGreaterThanOrEqual(column.x - 2);
          expect(groupBox!.x + groupBox!.width).toBeLessThanOrEqual(
            column.x + column.width + 2,
          );
          await page.screenshot({
            path: test
              .info()
              .outputPath(`group-${viewport.width}-${theme}.png`),
            animations: 'disabled',
            scale: 'css',
          });
          await article.getByRole('button', { name: '消息菜单' }).click();
          await page.getByRole('menuitem', { name: '消息详情' }).click();
          await expect(
            page.getByRole('dialog', { name: '消息详情' }),
          ).toBeVisible();
          const opened = await dock.boundingBox();
          expect(opened!.y + opened!.height).toBeLessThanOrEqual(
            viewport.height,
          );
          await page.keyboard.press('Escape');
          expect(posts).toEqual([]);
          expect(f.requests).toHaveLength(0);
        } finally {
          await context.close();
        }
      }
    }
  } finally {
    await f.dispose();
  }
});
