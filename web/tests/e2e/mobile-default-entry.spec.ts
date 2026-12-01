// Real HTTP/SQLite product fixture. Entry never submits a message or runs a model.
import { expect, test } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

test('root chooses the mobile inbox only for the opt-in shell, preserving deep links', async ({
  browser,
}) => {
  test.setTimeout(120000);
  const f = await botHandoffHttpFixture();
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    const group = await f.createGroup();
    for (const width of [390, 768, 1024]) {
      const context = await browser.newContext({
        viewport: { width, height: 844 },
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
        await page.goto(f.origin + '/');
        if (width === 390 && process.env.VITE_RAKAZO_SHELL === 'true') {
          await expect(page).toHaveURL(/\/inbox$/);
          await expect(
            page.getByRole('region', { name: '会话列表' }),
          ).toBeVisible();
          await page
            .getByRole('searchbox', { name: '搜索对话' })
            .fill('Native fault');
          await page.setViewportSize({ width: 1024, height: 844 });
          await expect(page).toHaveURL(/\/inbox$/);
          await expect(
            page.getByRole('searchbox', { name: '搜索对话' }),
          ).toHaveValue('Native fault');
        } else {
          await expect(page).toHaveURL(/\/chat\//);
          await expect(page.getByPlaceholder('输入消息...')).toBeVisible();
        }
        await page.goto(f.origin + '/bot-groups/' + group.groupId);
        await expect(page).toHaveURL(
          new RegExp('/bot-groups/' + group.groupId),
        );
        await expect(
          page.getByLabel('群聊消息', { exact: true }),
        ).toBeVisible();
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
