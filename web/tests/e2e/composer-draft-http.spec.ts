// Actual isolated HTTP/SQLite product shell; no provider/model request is required.
import { expect, test } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

test('authorized direct conversation drafts survive reload and navigation without submitting', async ({
  browser,
}) => {
  test.setTimeout(120000);
  const f = await botHandoffHttpFixture();
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    const first = await f.createGroup();
    const { profile: second } = await f.json<{ profile: { id: string } }>(
      await f.call('/api/agent-profiles', 'POST', {
        name: 'Second Dot',
        identity_prompt: 'A fixture Dot.',
      }),
    );
    await f.json(
      await f.call('/api/groups', 'POST', {
        name: 'Second workspace',
        agent_profile_id: second.id,
        execution_mode: 'host',
      }),
    );
    async function entry(profileId: string) {
      const result = await f.json<{ destination: { folder: string } }>(
        await f.call(`/api/agent-profiles/${profileId}/chat-entry`),
      );
      return `/chat/${result.destination.folder}?bot=${profileId}`;
    }
    const firstPath = await entry(first.profileId);
    const secondPath = await entry(second.id);
    expect(
      (
        await context.request.post(f.origin + '/api/auth/login', {
          data: f.credentials,
        })
      ).status(),
    ).toBe(200);
    const page = await context.newPage();
    const submissions: string[] = [];
    page.on('request', (request) => {
      if (
        request.method() === 'POST' &&
        new URL(request.url()).pathname === '/api/messages'
      )
        submissions.push(request.url());
    });
    const input = page.getByPlaceholder('输入消息...');
    await page.goto(f.origin + firstPath);
    await expect(input).toBeVisible();
    await input.fill('  第一条中文草稿\n原样保留  ');
    await page.reload();
    await expect(input).toHaveValue('  第一条中文草稿\n原样保留  ');
    await page.goto(f.origin + secondPath);
    await expect(input).toHaveValue('');
    await input.fill('第二条草稿');
    await page.goto(f.origin + firstPath);
    await expect(input).toHaveValue('  第一条中文草稿\n原样保留  ');
    expect(submissions).toEqual([]);
    expect(f.requests).toHaveLength(0);
  } finally {
    await context.close();
    await f.dispose();
  }
});

test('authorized group draft restores selected mention without a model call', async ({
  browser,
}) => {
  test.setTimeout(120000);
  const f = await botHandoffHttpFixture();
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    const group = await f.createGroup();
    expect(
      (
        await context.request.post(f.origin + '/api/auth/login', {
          data: f.credentials,
        })
      ).status(),
    ).toBe(200);
    const page = await context.newPage();
    const submissions: string[] = [];
    page.on('request', (request) => {
      if (
        request.method() === 'POST' &&
        new URL(request.url()).pathname ===
          `/api/bot-groups/${group.groupId}/messages`
      )
        submissions.push(request.url());
    });
    await page.goto(f.origin + '/bot-groups/' + group.groupId);
    const input = page.getByLabel('群聊消息', { exact: true });
    await expect(input).toBeEnabled();
    await input.fill('@');
    await page.getByRole('option').first().click();
    await input.pressSequentially('群聊草稿');
    const text = await input.inputValue();
    await page.reload();
    await expect(input).toHaveValue(text);
    expect(submissions).toEqual([]);
    expect(f.requests).toHaveLength(0);
  } finally {
    await context.close();
    await f.dispose();
  }
});

test('group committed write with lost ACK is retried explicitly with original identity', async ({
  browser,
}) => {
  test.setTimeout(120000);
  const f = await botHandoffHttpFixture();
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    const group = await f.createGroup();
    expect(
      (
        await context.request.post(f.origin + '/api/auth/login', {
          data: f.credentials,
        })
      ).status(),
    ).toBe(200);
    const page = await context.newPage();
    const ids: string[] = [];
    let fault = true;
    await page.route(
      `**/api/bot-groups/${group.groupId}/messages`,
      async (route) => {
        if (route.request().method() !== 'POST') return route.continue();
        ids.push(route.request().headers()['idempotency-key']);
        if (!fault) return route.continue();
        fault = false;
        const response = await route.fetch();
        expect(response.status()).toBe(202);
        await route.abort('failed');
      },
    );
    await page.goto(f.origin + '/bot-groups/' + group.groupId);
    const input = page.getByLabel('群聊消息', { exact: true });
    await expect(input).toBeEnabled();
    await input.fill('失去确认的群草稿');
    await page.getByRole('button', { name: '发送群聊消息' }).click();
    await expect(page.getByRole('alert')).toContainText('尚未确认提交结果');
    await page.reload();
    const retry = page.getByRole('button', { name: '使用原标识重试操作' });
    await expect(retry).toBeEnabled();
    await expect(input).toHaveValue('失去确认的群草稿');
    expect(ids).toHaveLength(1);
    await page.getByRole('button', { name: '核对后继续重试' }).click();
    await retry.click();
    await expect(retry).toHaveCount(0);
    await expect(input).toHaveValue('');
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBeTruthy();
    expect(ids[1]).toBe(ids[0]);
    expect(
      (await f.snapshot(group.groupId)).messages.filter(
        (message) => message.content === '失去确认的群草稿',
      ),
    ).toHaveLength(1);
    expect(f.requests).toHaveLength(0);
  } finally {
    await context.close();
    await f.dispose();
  }
});

test('retrying a lost group settings ACK leaves an unrelated saved draft untouched', async ({
  browser,
}) => {
  test.setTimeout(120000);
  const f = await botHandoffHttpFixture();
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    const group = await f.createGroup();
    expect(
      (
        await context.request.post(f.origin + '/api/auth/login', {
          data: f.credentials,
        })
      ).status(),
    ).toBe(200);
    const page = await context.newPage();
    let fault = true;
    let attempts = 0;
    await page.route(`**/api/bot-groups/${group.groupId}`, async (route) => {
      if (route.request().method() !== 'PATCH') return route.continue();
      attempts++;
      if (!fault) return route.continue();
      fault = false;
      const response = await route.fetch();
      expect(response.ok()).toBeTruthy();
      await route.abort('failed');
    });
    await page.goto(f.origin + '/bot-groups/' + group.groupId);
    const input = page.getByLabel('群聊消息', { exact: true });
    await expect(input).toBeEnabled();
    await input.fill('与设置无关的草稿');
    await page.getByRole('button', { name: '群聊设置' }).click();
    await page.getByLabel('新群聊名称').fill('更新后的群名');
    await page.getByRole('button', { name: '更新群聊信息' }).click();
    await expect(page.getByRole('alert')).toContainText('尚未确认提交结果');
    const retry = page.getByRole('button', { name: '使用原标识重试操作' });
    await expect(retry).toBeEnabled();
    await retry.click();
    await expect(retry).toHaveCount(0);
    expect(attempts).toBe(2);
    expect(
      await page.evaluate(() =>
        Object.keys(localStorage).some(
          (key) =>
            key.startsWith('opendot:composer-draft:') &&
            key.endsWith(':pending'),
        ),
      ),
    ).toBe(false);
    await page.reload();
    await expect(input).toHaveValue('与设置无关的草稿');
    await expect(page.getByText(/此前提交可能已发送/)).toHaveCount(0);
  } finally {
    await context.close();
    await f.dispose();
  }
});
