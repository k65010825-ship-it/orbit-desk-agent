// Real HTTP/SQLite fixture. Navigation must not start a model or create a task.
import { test, expect } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

test('tablet rail toggles and retains navigation and composer geometry', async ({
  browser,
}) => {
  test.setTimeout(120000);
  const f = await botHandoffHttpFixture();
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    const group = await f.createGroup();
    for (const width of [768, 1024]) {
      const context = await browser.newContext({
        viewport: { width, height: 800 },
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
        const rail = page.locator('[data-primary-rail]:visible');
        await expect(rail).toHaveCount(1);
        const dock = page.locator('[data-composer-dock]');
        const canvas = page.locator('[data-conversation-canvas]');
        const checkGeometry = async () => {
          const d = await dock.boundingBox(),
            c = await canvas.boundingBox();
          expect(d).not.toBeNull();
          expect(c).not.toBeNull();
          expect(c!.y + c!.height - (d!.y + d!.height)).toBeGreaterThanOrEqual(
            0,
          );
          expect(c!.y + c!.height - (d!.y + d!.height)).toBeLessThanOrEqual(16);
          expect(d!.x).toBeGreaterThanOrEqual(c!.x);
          expect(d!.x + d!.width).toBeLessThanOrEqual(c!.x + c!.width);
        };
        await checkGeometry();
        await rail.getByRole('button', { name: '收起侧栏' }).click();
        await expect(rail).toHaveClass(/is-rail/);
        await expect(
          rail.getByRole('button', { name: '展开侧栏' }),
        ).toHaveAttribute('aria-expanded', 'false');
        await checkGeometry();
        await rail
          .getByRole('button', { name: 'Dot 和对话', exact: true })
          .click();
        await expect(page.getByRole('dialog')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog')).toHaveCount(0);
        await rail
          .getByRole('button', { name: '新建 Dot', exact: true })
          .click();
        await expect(page.getByRole('dialog')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog')).toHaveCount(0);
        await rail.getByRole('button', { name: '展开侧栏' }).click();
        await expect(rail).not.toHaveClass(/is-rail/);
        await expect(
          rail.getByRole('button', { name: '收起侧栏' }),
        ).toHaveAttribute('aria-expanded', 'true');
        await rail
          .getByRole('link', { name: 'Native fault team', exact: true })
          .click();
        await expect(page).toHaveURL(
          new RegExp('/bot-groups/' + group.groupId),
        );
        await expect(
          page.getByLabel('群聊消息', { exact: true }),
        ).toBeVisible();
        await checkGeometry();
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
