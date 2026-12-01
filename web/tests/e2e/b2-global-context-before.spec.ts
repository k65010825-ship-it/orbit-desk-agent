// Real product HTTP/SQLite and Node Durable approval; inference is local synthetic.
import { expect, test } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';
import { openGroupApproval } from './group-work-helpers';

test('capture desktop approval context baseline', async ({ browser }) => {
  test.setTimeout(120000);
  const f = await botHandoffHttpFixture();
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    f.setModel((body) =>
      body.messages.some((m) => m.role === 'tool')
        ? { text: 'Synthetic approved result' }
        : {
            tool: {
              name: 'create_approved_artifact',
              arguments: { content: 'Synthetic approval content' },
            },
          },
    );
    const group = await f.createGroup(['create_approved_artifact']);
    await f.json(
      await f.call(`/api/bot-groups/${group.groupId}/messages`, 'POST', {
        content: 'Prepare a synthetic artifact',
        mentions: [group.profileId],
        dispatch: true,
      }),
    );
    await expect
      .poll(async () => (await f.snapshot(group.groupId)).handoffs?.[0]?.state)
      .toBe('waiting_for_approval');
    const calls = f.requests.length;
    for (const viewport of [
      { width: 1280, height: 800 },
      { width: 1440, height: 900 },
      { width: 1920, height: 1080 },
    ])
      for (const theme of ['light', 'dark']) {
        const context = await browser.newContext({ viewport });
        try {
          await context.addInitScript(
            (value) => localStorage.setItem('miniclaw-theme', value),
            theme,
          );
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
          await page.goto(f.origin + '/bot-groups/' + group.groupId);
          await expect(
            page.getByLabel('群聊消息', { exact: true }),
          ).toBeVisible();
          await openGroupApproval(page);
          const panel = page.locator('.product-context');
          await expect(panel).toBeVisible();
          await expect(
            page.getByRole('button', { name: '批准指定内容', exact: true }),
          ).toBeVisible();
          await page.screenshot({
            path: test
              .info()
              .outputPath(`approval-${viewport.width}-${theme}.png`),
            animations: 'disabled',
            scale: 'css',
          });
          expect(posts).toEqual([]);
          expect(f.requests).toHaveLength(calls);
          expect((await f.snapshot(group.groupId)).handoffs?.[0]?.state).toBe(
            'waiting_for_approval',
          );
        } finally {
          await context.close();
        }
      }
  } finally {
    await f.dispose();
  }
});
