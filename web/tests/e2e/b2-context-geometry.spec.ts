// Actual HTTP/SQLite product fixture, synthetic data and no model dispatch.
import { expect, test } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

test('desktop context does not cover the Composer or send control', async ({
  browser,
}) => {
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
          await page
            .getByRole('button', { name: '展开上下文面板', exact: true })
            .click();
          const panel = page.locator('.private-context[aria-hidden="false"]'),
            dock = page.locator('[data-composer-dock]');
          await expect(panel).toBeVisible();
          await expect
            .poll(async () => {
              const p = await panel.boundingBox(),
                d = await dock.boundingBox();
              return !!p && !!d && d.x + d.width <= p.x + 1;
            })
            .toBe(true);
          const send = page.getByRole('button', {
            name: '发送消息',
            exact: true,
          });
          const hit = await send.evaluate((e) => {
            const r = e.getBoundingClientRect(),
              hit = document.elementFromPoint(
                r.x + r.width / 2,
                r.y + r.height / 2,
              );
            return hit === e || e.contains(hit);
          });
          expect(hit).toBe(true);
          const box = (await dock.boundingBox())!;
          expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
          await page.screenshot({
            path: test
              .info()
              .outputPath(`context-${viewport.width}-${theme}.png`),
            animations: 'disabled',
            scale: 'css',
          });
          await page
            .getByRole('button', { name: '收起上下文面板', exact: true })
            .click();
          await expect(page.getByPlaceholder('输入消息...')).toBeVisible();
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
