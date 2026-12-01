// Real product HTTP/SQLite and Node Durable; inference is local synthetic.
import { expect, test } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

test('group failure remains visible after reload and a later new task can complete', async ({
  browser,
}) => {
  test.setTimeout(120000);
  const f = await botHandoffHttpFixture();
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    f.setModel(() => ({ error: { status: 400, code: 'synthetic_failure' } }));
    const group = await f.createGroup([], 1);
    const send = async (content: string) =>
      f.json(
        await f.call(`/api/bot-groups/${group.groupId}/messages`, 'POST', {
          content,
          mentions: [group.profileId],
          dispatch: true,
        }),
      );
    await send('Synthetic failure request');
    await expect
      .poll(
        async () => (await f.snapshot(group.groupId)).handoffs?.[0]?.state,
        { timeout: 60000 },
      )
      .toBe('failed');
    const failed = (await f.snapshot(group.groupId)).handoffs![0];
    const modelCalls = f.requests.length;
    for (const viewport of [
      { width: 390, height: 844 },
      { width: 1440, height: 900 },
    ]) {
      const ctx = await browser.newContext({ viewport });
      try {
        expect(
          (
            await ctx.request.post(f.origin + '/api/auth/login', {
              data: f.credentials,
            })
          ).status(),
        ).toBe(200);
        const page = await ctx.newPage();
        const posts: string[] = [];
        page.on('request', (r) => {
          if (
            r.method() === 'POST' &&
            new URL(r.url()).pathname.startsWith('/api/')
          )
            posts.push(new URL(r.url()).pathname);
        });
        await page.goto(f.origin + '/bot-groups/' + group.groupId);
        const activity = page
          .locator('.group-task-activity')
          .filter({ hasText: '执行失败' });
        await expect(activity).toBeVisible();
        await activity.click();
        const details = page.locator(
          'article[data-handoff-id="' + failed.id + '"]',
        );
        await expect(details.getByRole('status')).toHaveText('执行失败');
        await details.getByText('查看执行来源与回执').click();
        await expect(
          details.getByText(failed.id, { exact: true }),
        ).toBeVisible();
        await expect(
          details.getByText('模型请求 1/1', { exact: false }),
        ).toBeVisible();
        await expect(
          details.getByRole('button', {
            name: /暂停任务|取消任务|终止当前执行/,
          }),
        ).toHaveCount(0);
        await page.reload();
        await expect(activity).toBeVisible();
        await expect(
          page.getByLabel('群聊消息', { exact: true }),
        ).toBeVisible();
        expect(posts).toEqual([]);
        expect(f.requests).toHaveLength(modelCalls);
        expect(
          (await f.snapshot(group.groupId)).handoffs?.find(
            (t) => t.id === failed.id,
          )?.state,
        ).toBe('failed');
      } finally {
        await ctx.close();
      }
    }
    f.setModel(() => ({ text: 'Synthetic later task completed' }));
    await send('A separate later task');
    await expect
      .poll(
        async () =>
          (await f.snapshot(group.groupId)).handoffs?.some(
            (t) => t.id !== failed.id && t.state === 'completed',
          ),
        { timeout: 60000 },
      )
      .toBe(true);
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
    });
    try {
      await ctx.request.post(f.origin + '/api/auth/login', {
        data: f.credentials,
      });
      const page = await ctx.newPage();
      await page.goto(f.origin + '/bot-groups/' + group.groupId);
      await expect(
        page.locator('.group-task-activity').filter({ hasText: '执行失败' }),
      ).toBeVisible();
      await expect(
        page.getByText('Synthetic later task completed'),
      ).toBeVisible();
      await page.reload();
      await expect(
        page.getByText('Synthetic later task completed'),
      ).toBeVisible();
    } finally {
      await ctx.close();
    }
  } finally {
    await f.dispose();
  }
});
