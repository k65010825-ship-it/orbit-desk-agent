// Real HTTP/SQLite and Node Durable; local synthetic provider, not an external model.
import { expect, test } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

test('mobile conversation preserves recovery across reload and completes after provider returns', async ({
  browser,
}) => {
  test.setTimeout(180000);
  const f = await botHandoffHttpFixture();
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
  });
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    f.setModel(() => ({ error: { status: 400, code: 'synthetic_failure' } }));
    await context.request.post(f.origin + '/api/auth/login', {
      data: f.credentials,
    });
    const page = await context.newPage();
    const groups = (await f.json<any>(await f.call('/api/groups'))).groups;
    const jid = Object.keys(groups).find((key) => key.startsWith('web:'))!;
    const created = await f.json<any>(
      await f.call(`/api/groups/${encodeURIComponent(jid)}/sessions`, 'POST', {
        name: 'Failure recovery',
      }),
    );
    await page.goto(
      `${f.origin}/chat/${groups[jid].folder}?agent=${encodeURIComponent(created.session.id)}`,
    );
    const input = page.getByPlaceholder('输入消息...');
    await expect(input).toBeVisible();
    await input.fill('Failure path synthetic request');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect
      .poll(() => f.requests.length, { timeout: 60000 })
      .toBeGreaterThan(0);
    await expect(page.getByText('Miniclaw · 正在恢复')).toBeVisible({
      timeout: 30000,
    });
    await page.reload();
    await expect(input).toBeVisible();
    await expect(page.getByText('Miniclaw · 正在恢复')).toBeVisible();
    f.setModel(() => ({ text: 'Synthetic recovery completed' }));
    await expect(page.getByText('Synthetic recovery completed')).toBeVisible({
      timeout: 90000,
    });
    await page.reload();
    await expect(page.getByText('Synthetic recovery completed')).toBeVisible();
    expect(f.requests.length).toBeGreaterThan(1);
  } finally {
    await context.close();
    await f.dispose();
  }
});
