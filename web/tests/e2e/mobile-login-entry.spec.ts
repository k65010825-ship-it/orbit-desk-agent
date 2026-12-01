// Real HTTP/SQLite, disposable synthetic accounts; no message or model dispatch.
import { expect, test } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

test('mobile login returns to inbox or the protected deep link without automatic execution', async ({
  browser,
}) => {
  test.setTimeout(120000);
  const f = await botHandoffHttpFixture();
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    const group = await f.createGroup();
    const cases = [
      { width: 390, path: '/', pwa: false },
      { width: 390, path: '/login', pwa: false },
      { width: 390, path: '/bot-groups/' + group.groupId, pwa: false },
      { width: 390, path: '/', pwa: true },
      { width: 1024, path: '/', pwa: false },
    ];
    for (const item of cases) {
      const context = await browser.newContext({
        viewport: { width: item.width, height: 844 },
        ...(item.pwa
          ? {
              isMobile: true,
              hasTouch: true,
              userAgent:
                'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1',
            }
          : {}),
      });
      try {
        if (item.pwa)
          await context.addInitScript(() =>
            Object.defineProperty(navigator, 'standalone', { value: true }),
          );
        const page = await context.newPage(),
          posts: string[] = [];
        page.on('request', (r) => {
          const path = new URL(r.url()).pathname;
          if (
            r.method() === 'POST' &&
            path.startsWith('/api/') &&
            path !== '/api/auth/login'
          )
            posts.push(path);
        });
        await page.goto(f.origin + (item.pwa ? '/#' + item.path : item.path));
        await expect(page.getByPlaceholder('请输入用户名')).toBeVisible();
        await page
          .getByPlaceholder('请输入用户名')
          .fill(f.credentials.username);
        if (item.path === '/' && !item.pwa && item.width === 390) {
          await page.getByPlaceholder('请输入密码').fill('incorrect-password');
          await page.getByRole('button', { name: '登录', exact: true }).click();
          await expect(page.getByRole('alert')).toBeVisible();
          await expect(page).toHaveURL(/\/login/);
        }
        await page.getByPlaceholder('请输入密码').fill(f.credentials.password);
        await page.getByRole('button', { name: '登录', exact: true }).click();
        if (item.width === 390 && process.env.VITE_RAKAZO_SHELL === 'true') {
          if (item.path.startsWith('/bot-groups/')) {
            await expect(page).toHaveURL(
              new RegExp('/bot-groups/' + group.groupId),
            );
            await expect(
              page.getByLabel('群聊消息', { exact: true }),
            ).toBeVisible();
          } else {
            await expect(page).toHaveURL(item.pwa ? /#\/inbox$/ : /\/inbox$/);
            await expect(
              page.getByRole('region', { name: '会话列表' }),
            ).toBeVisible();
          }
        } else {
          await expect(page).toHaveURL(/\/chat\//);
          await expect(page.getByPlaceholder('输入消息...')).toBeVisible();
        }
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
