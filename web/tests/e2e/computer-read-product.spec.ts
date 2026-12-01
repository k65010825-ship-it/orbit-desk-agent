// Real isolated HTTP/SQLite and actual product shell; no real device or model.
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

test('mobile continuity reads the current unconfigured Computer without provisioning', async ({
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
    const groups = await f.json<{ groups: Record<string, { folder: string }> }>(
      await f.call('/api/groups'),
    );
    const folder = groups.groups[group.workspaceJid].folder;
    const created = await f.json<{ session: { id: string } }>(
      await f.call(
        `/api/groups/${encodeURIComponent(group.workspaceJid)}/sessions`,
        'POST',
        { name: 'Read-only mobile fixture' },
      ),
    );
    const sessionId = created.session.id;
    const base = `/api/groups/${encodeURIComponent(group.workspaceJid)}/sessions/${encodeURIComponent(sessionId)}/computer`;
    expect((await f.call(base)).status).toBe(404); // Session is not ready yet.
    const start = await f.call('/api/messages', 'POST', {
      chatJid: group.workspaceJid,
      agentId: sessionId,
      requestId: randomUUID(),
      content: 'Synthetic setup message',
      followUpBehavior: 'queue',
    });
    expect(start.ok).toBeTruthy();
    await expect
      .poll(async () => (await f.call(base)).status, { timeout: 60000 })
      .toBe(200);
    await expect.poll(() => f.requests.length, { timeout: 60000 }).toBe(1);
    const setupProviderCalls = f.requests.length;
    const counts = () => {
      const db = new DatabaseSync(path.join(f.root, 'data/db/messages.db'), {
        readOnly: true,
      });
      try {
        return [
          'device_commands',
          'device_mcp_capability_grants',
          'product_mcp_session_consents',
        ].map((table) =>
          Number(
            (
              db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as {
                n: number;
              }
            ).n,
          ),
        );
      } finally {
        db.close();
      }
    };
    const before = counts();
    const value = await f.json<{
      version: number;
      computer: unknown;
      authorization: unknown;
      screenLease: unknown;
    }>(await f.call(base));
    expect(value).toEqual({
      version: 1,
      computer: null,
      authorization: null,
      screenLease: null,
    });
    expect(
      (
        await context.request.post(f.origin + '/api/auth/login', {
          data: f.credentials,
        })
      ).status(),
    ).toBe(200);
    const page = await context.newPage();
    const methods: string[] = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === base)
        methods.push(request.method());
    });
    await page.goto(
      f.origin +
        `/chat/${encodeURIComponent(folder)}?agent=${encodeURIComponent(sessionId)}`,
    );
    await page.getByRole('button', { name: '跨设备接续' }).click();
    await page.getByRole('button', { name: '查看电脑状态' }).click();
    const panel = page.getByRole('region', { name: '当前会话电脑状态' });
    await expect(panel).toContainText('当前会话没有可显示的电脑资源');
    await page.screenshot({
      path: test.info().outputPath('real-http-unconfigured.png'),
      animations: 'disabled',
    });
    await panel.getByRole('button', { name: '刷新状态' }).click();
    await expect.poll(() => methods.length).toBeGreaterThanOrEqual(2);
    expect(methods.every((method) => method === 'GET')).toBe(true);
    expect(f.requests).toHaveLength(setupProviderCalls);
    expect(counts()).toEqual(before);
  } finally {
    await context.close();
    await f.dispose();
  }
});
