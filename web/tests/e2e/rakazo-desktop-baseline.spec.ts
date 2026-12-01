// Actual HTTP/SQLite product fixture; no model call is needed for navigation.
import { expect, test } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

test('desktop baseline: authorized entry and dock geometry across sizes and themes', async ({
  browser,
}) => {
  test.setTimeout(180000);
  const f = await botHandoffHttpFixture();
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    const group = await f.createGroup();
    const entry = await f.json<{ destination: { folder: string } }>(
      await f.call(`/api/agent-profiles/${group.profileId}/chat-entry`),
    );
    for (const viewport of [
      { width: 1280, height: 800 },
      { width: 1440, height: 900 },
      { width: 1920, height: 1080 },
    ]) {
      for (const theme of ['light', 'dark']) {
        const context = await browser.newContext({ viewport });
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
          await page.evaluate(
            (value) => localStorage.setItem('miniclaw-theme', value),
            theme,
          );
          await page.reload();
          await expect(page).toHaveURL(
            new RegExp('/chat/' + entry.destination.folder),
          );
          await expect(page.getByPlaceholder('输入消息...')).toBeVisible();
          await expect(page.locator('[data-primary-rail]:visible')).toHaveCount(
            1,
          );
          await expect(
            page.locator('[data-shell-variant="rakazo"]'),
          ).toBeVisible();
          const search = page.getByRole('textbox', { name: '搜索 Dot 和对话' });
          await search.fill('no matching conversation 172');
          await expect(
            page
              .getByRole('navigation', { name: '桌面导航' })
              .getByRole('link', { name: 'Native fault team', exact: true }),
          ).toHaveCount(0);
          await page.getByRole('button', { name: '清除搜索' }).click();
          await expect(
            page
              .getByRole('navigation', { name: '桌面导航' })
              .getByRole('link', { name: 'Native fault team', exact: true }),
          ).toBeVisible();
          const dock = page.locator('[data-composer-dock]');
          const canvas = page.locator('[data-conversation-canvas]');
          const timeline = page.locator('[data-conversation-timeline]');
          await expect
            .poll(async () => {
              const d = await dock.boundingBox();
              const c = await canvas.boundingBox();
              if (!d || !c) return false;
              const padding = await timeline.evaluate((e) =>
                parseFloat(getComputedStyle(e).paddingBottom),
              );
              return (
                c.y + c.height - (d.y + d.height) >= 0 &&
                c.y + c.height - (d.y + d.height) <= 16 &&
                padding >= d.height
              );
            })
            .toBe(true);
          await page.screenshot({
            path: test
              .info()
              .outputPath(`${viewport.width}-${theme}-expanded.png`),
            animations: 'disabled',
            scale: 'css',
          });
          await page
            .getByRole('button', { name: '收起侧栏', exact: true })
            .click();
          await expect(page.locator('[data-primary-rail]:visible')).toHaveCount(
            1,
          );
          await page.screenshot({
            path: test
              .info()
              .outputPath(`${viewport.width}-${theme}-collapsed.png`),
            animations: 'disabled',
            scale: 'css',
          });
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
