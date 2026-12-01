// Real product HTTP/SQLite; inference is synthetic and opening navigation makes no model call.
import { test, expect } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

test('mobile inbox opens authorized Group and Dot, preserving search and history without submitting', async ({
  browser,
}) => {
  test.setTimeout(120000);
  const f = await botHandoffHttpFixture();
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    const group = await f.createGroup();
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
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
      await page.goto(f.origin + '/inbox');
      await expect(
        page.getByRole('region', { name: '会话列表' }),
      ).toBeVisible();
      const search = page.getByRole('searchbox', { name: '搜索对话' });
      await search.fill('Native fault');
      await expect(
        page
          .getByRole('navigation', { name: '主要导航' })
          .getByRole('link', { name: 'Miniclaw' }),
      ).toHaveAttribute('aria-current', 'page');
      for (const width of [768, 1024, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await expect(page).toHaveURL(/\/inbox$/);
        await expect(search).toHaveValue('Native fault');
        await expect(
          page.getByRole('button', { name: 'Native fault team' }),
        ).toBeVisible();
      }
      await expect(
        page.getByRole('button', { name: 'Native fault team' }),
      ).toBeVisible();
      await context.setOffline(true);
      await expect(
        page.getByRole('button', { name: 'Native fault team' }),
      ).toHaveCount(0);
      await context.setOffline(false);
      await expect(
        page.getByRole('button', { name: 'Native fault team' }),
      ).toBeVisible({ timeout: 20000 });
      await page.getByRole('button', { name: 'Native fault team' }).click();
      await expect(page).toHaveURL(new RegExp('/bot-groups/' + group.groupId));
      await expect(page.getByLabel('群聊消息', { exact: true })).toBeVisible();
      await page.getByRole('link', { name: '返回会话列表' }).click();
      await expect(search).toHaveValue('Native fault');
      for (const width of [768, 1024, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await expect(page).toHaveURL(/\/inbox$/);
        await expect(search).toHaveValue('Native fault');
        await expect(
          page.getByRole('button', { name: 'Native fault team' }),
        ).toHaveAttribute('aria-current', 'true');
      }
      await search.fill('');
      const entry = await f.json<{ destination: { folder: string } }>(
        await f.call(`/api/agent-profiles/${group.profileId}/chat-entry`),
      );
      await page.getByRole('button', { name: 'Miniclaw', exact: true }).click();
      await expect(page).toHaveURL(
        new RegExp('/chat/' + entry.destination.folder),
      );
      await expect(page.getByPlaceholder('输入消息...')).toBeVisible();
      await page
        .getByRole('button', { name: 'Dot 和对话', exact: true })
        .click();
      await expect(page).toHaveURL(/\/inbox$/);
      expect(posts).toEqual([]);
      expect(f.requests).toHaveLength(0);
    } finally {
      await context.close();
    }
    const desktop = await browser.newContext({
      viewport: { width: 1024, height: 800 },
    });
    try {
      expect(
        (
          await desktop.request.post(f.origin + '/api/auth/login', {
            data: f.credentials,
          })
        ).status(),
      ).toBe(200);
      const page = await desktop.newPage();
      const posts: string[] = [];
      page.on('request', (r) => {
        if (
          r.method() === 'POST' &&
          new URL(r.url()).pathname.startsWith('/api/')
        )
          posts.push(new URL(r.url()).pathname);
      });
      await page.goto(f.origin + '/inbox');
      await expect(
        page.getByRole('region', { name: '会话列表' }),
      ).toBeVisible();
      await expect(page).toHaveURL(/\/inbox$/);
      await expect(
        page.getByRole('button', { name: 'Native fault team' }),
      ).toBeVisible();
      expect(posts).toEqual([]);
      expect(f.requests).toHaveLength(0);
    } finally {
      await desktop.close();
    }
  } finally {
    await f.dispose();
  }
});

test('inbox removes a real revoked Group and isolates account switches', async ({
  browser,
}) => {
  test.setTimeout(120000);
  const f = await botHandoffHttpFixture();
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    const group = await f.createGroup();
    const password = 'Fixture-only-password-172!';
    const create = await f.call('/api/admin/users', 'POST', {
      username: 'mobile_member_172',
      password,
      role: 'member',
      must_change_password: false,
    });
    expect(create.status).toBe(201);
    const owner = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const member = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    try {
      expect(
        (
          await owner.request.post(f.origin + '/api/auth/login', {
            data: f.credentials,
          })
        ).status(),
      ).toBe(200);
      expect(
        (
          await member.request.post(f.origin + '/api/auth/login', {
            data: { username: 'mobile_member_172', password },
          })
        ).status(),
      ).toBe(200);
      const ownerPage = await owner.newPage();
      await ownerPage.goto(f.origin + '/bot-groups/' + group.groupId);
      await ownerPage
        .getByRole('button', { name: '群聊设置', exact: true })
        .click();
      if (!(await ownerPage.getByLabel('邀请用户名').isVisible()))
        await ownerPage.getByText('成员与范围', { exact: true }).click();
      await ownerPage.getByLabel('邀请用户名').fill('mobile_member_172');
      await ownerPage
        .getByRole('button', { name: '邀请用户', exact: true })
        .click();
      await expect(
        ownerPage.getByText('mobile_member_172 · 成员', { exact: true }),
      ).toBeVisible();
      const page = await member.newPage();
      await page.goto(f.origin + '/inbox');
      const row = page.getByRole('button', {
        name: 'Native fault team',
        exact: true,
      });
      await expect(row).toBeVisible();
      await ownerPage
        .getByRole('button', { name: '移除 mobile_member_172', exact: true })
        .click();
      await expect(row).toHaveCount(0);
      expect(
        (
          await member.request.get(
            f.origin + '/api/bot-groups/' + group.groupId,
          )
        ).status(),
      ).toBe(404);
      await page.reload();
      await expect(row).toHaveCount(0);
      expect(
        (
          await member.request.post(f.origin + '/api/auth/login', {
            data: f.credentials,
          })
        ).status(),
      ).toBe(200);
      await page.reload();
      await expect(row).toBeVisible();
      expect(
        (
          await member.request.post(f.origin + '/api/auth/login', {
            data: { username: 'mobile_member_172', password },
          })
        ).status(),
      ).toBe(200);
      await page.reload();
      await expect(row).toHaveCount(0);
      expect(f.requests).toHaveLength(0);
    } finally {
      await owner.close();
      await member.close();
    }
  } finally {
    await f.dispose();
  }
});
