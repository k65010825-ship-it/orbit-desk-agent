// Real isolated HTTP/SQLite desktop ContextPanel + Computer read-only projection.
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

test('desktop ContextPanel integrates read-only Computer status with valid dock and scroll geometry', async ({
  browser,
}) => {
  test.setTimeout(180000);
  const f = await botHandoffHttpFixture();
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
        { name: 'Desktop Computer Read' },
      ),
    );
    const sessionId = created.session.id;
    const computerPath = `/api/groups/${encodeURIComponent(group.workspaceJid)}/sessions/${encodeURIComponent(sessionId)}/computer`;

    // Transition the private session to ready using one synthetic setup turn.
    const start = await f.call('/api/messages', 'POST', {
      chatJid: group.workspaceJid,
      agentId: sessionId,
      requestId: randomUUID(),
      content: 'Desktop computer fixture setup',
      followUpBehavior: 'queue',
    });
    expect(start.ok).toBeTruthy();
    await expect
      .poll(async () => (await f.call(computerPath)).status, { timeout: 60000 })
      .toBe(200);
    await expect.poll(() => f.requests.length, { timeout: 60000 }).toBe(1);
    const setupModelCalls = f.requests.length;

    // Seed enough transcript history to ensure only the timeline scrolls.
    const db = new DatabaseSync(path.join(f.root, 'data/db/messages.db'));
    try {
      const insert = db.prepare(
        'INSERT INTO messages(id,chat_jid,sender,sender_name,content,timestamp,is_from_me) VALUES (?,?,?,?,?,?,1)',
      );
      for (let i = 0; i < 25; i++) {
        insert.run(
          randomUUID(),
          `${group.workspaceJid}#agent:${sessionId}`,
          'fixture',
          'fixture',
          `Desktop computer history entry ${i}`,
          new Date(Date.now() - (25 - i) * 1000).toISOString(),
        );
      }
    } finally {
      db.close();
    }

    for (const viewport of [
      { width: 1280, height: 800 },
      { width: 1440, height: 900 },
      { width: 1920, height: 1080 },
    ]) {
      for (const theme of ['light', 'dark']) {
        const context = await browser.newContext({ viewport });
        await context.addInitScript(
          (value) => localStorage.setItem('miniclaw-theme', value),
          theme,
        );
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
          const computerMethods: string[] = [];
          const http404s: string[] = [];
          page.on('request', (request) => {
            const url = new URL(request.url());
            if (!url.pathname.startsWith('/api/')) return;
            if (request.method() === 'POST') posts.push(url.pathname);
            if (url.pathname === computerPath)
              computerMethods.push(request.method());
          });
          page.on('response', (response) => {
            const url = new URL(response.url());
            if (url.pathname.startsWith('/api/') && response.status() === 404) {
              http404s.push(url.pathname);
            }
          });

          await page.goto(
            `${f.origin}/chat/${encodeURIComponent(folder)}?agent=${encodeURIComponent(sessionId)}`,
          );
          const dock = page.locator('[data-composer-dock]');
          const canvas = page.locator('[data-conversation-canvas]');
          const timeline = page.locator('[data-conversation-timeline]');
          await expect(page.getByPlaceholder('输入消息...')).toBeVisible();
          await expect(dock).toBeVisible();
          expect(computerMethods).toEqual([]);

          await page
            .getByRole('button', { name: '展开上下文面板', exact: true })
            .click();
          const panel = page.locator('.private-context[aria-hidden="false"]');
          await expect(panel).toBeVisible();
          // Default files view should not fetch /computer until selected.
          expect(computerMethods).toEqual([]);

          await panel
            .getByRole('button', { name: '电脑状态', exact: true })
            .click();
          const computerRegion = panel.getByRole('region', {
            name: '当前会话电脑状态',
          });
          await expect(computerRegion).toBeVisible();
          await expect(computerRegion).toContainText(
            '当前会话没有可显示的电脑资源',
          );
          await expect
            .poll(() => computerMethods.length)
            .toBeGreaterThanOrEqual(1);

          await computerRegion
            .getByRole('button', { name: '刷新状态', exact: true })
            .click();
          await expect
            .poll(() => computerMethods.length)
            .toBeGreaterThanOrEqual(2);
          expect(computerMethods.every((m) => m === 'GET')).toBe(true);

          // Geometry assertions with ContextPanel open on Computer view:
          // 1) Composer stays docked at the bottom, left of the panel, inside viewport.
          await expect
            .poll(async () => {
              const p = await panel.boundingBox();
              const d = await dock.boundingBox();
              const c = await canvas.boundingBox();
              return (
                !!p &&
                !!d &&
                !!c &&
                d.x + d.width <= p.x + 1 &&
                d.y + d.height <= viewport.height &&
                c.y + c.height - (d.y + d.height) <= 16
              );
            })
            .toBe(true);
          const send = page.getByRole('button', {
            name: '发送消息',
            exact: true,
          });
          const sendReachable = await send.evaluate((el) => {
            const r = el.getBoundingClientRect();
            const hit = document.elementFromPoint(
              r.x + r.width / 2,
              r.y + r.height / 2,
            );
            return !!hit && (hit === el || el.contains(hit));
          });
          expect(sendReachable).toBe(true);

          // 2) Only the main timeline scrolls; document root does not overflow.
          const scrollMetrics = await timeline.evaluate((el) => {
            const prev = el.scrollTop;
            el.scrollTop = 0;
            const afterTop = el.scrollTop;
            el.scrollTop = el.scrollHeight;
            const afterBottom = el.scrollTop;
            const docOverflow =
              document.documentElement.scrollHeight - window.innerHeight;
            const docScrollTop = document.documentElement.scrollTop;
            return {
              scrollHeight: el.scrollHeight,
              clientHeight: el.clientHeight,
              prev,
              afterTop,
              afterBottom,
              docOverflow,
              docScrollTop,
            };
          });
          expect(scrollMetrics.scrollHeight).toBeGreaterThan(
            scrollMetrics.clientHeight,
          );
          expect(scrollMetrics.afterBottom).toBeGreaterThan(
            scrollMetrics.afterTop,
          );
          expect(scrollMetrics.docOverflow).toBeLessThanOrEqual(1);
          expect(scrollMetrics.docScrollTop).toBe(0);

          await page
            .getByRole('button', { name: '收起上下文面板', exact: true })
            .click();

          // On the main workspace conversation (no private session), opening 电脑状态
          // must display explicit unsupported guidance without issuing a 404 request.
          await page.goto(`${f.origin}/chat/${encodeURIComponent(folder)}`);
          await expect(page.getByPlaceholder('输入消息...')).toBeVisible();
          await page
            .getByRole('button', { name: '展开上下文面板', exact: true })
            .click();
          await panel
            .getByRole('button', { name: '电脑状态', exact: true })
            .click();
          await expect(
            panel.getByRole('region', { name: '当前会话电脑状态' }),
          ).toContainText('屏幕查看与远程控制当前暂不支持');

          expect(posts).toEqual([]);
          expect(http404s).toEqual([]);
          expect(f.requests).toHaveLength(setupModelCalls);
        } finally {
          await context.close();
        }
      }
    }
  } finally {
    await f.dispose();
  }
});

test('desktop ContextPanel Computer view renders supported/pending/unsupported capabilities strictly read-only', async ({
  browser,
}) => {
  test.setTimeout(120000);
  const f = await botHandoffHttpFixture();
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    const group = await f.createGroup();
    const groups = await f.json<{ groups: Record<string, { folder: string }> }>(
      await f.call('/api/groups'),
    );
    const jid = group.workspaceJid;
    const folder = groups.groups[jid].folder;
    const created = await f.json<{ session: { id: string } }>(
      await f.call(`/api/groups/${encodeURIComponent(jid)}/sessions`, 'POST', {
        name: 'Desktop Capability Projection',
      }),
    );
    const sessionId = created.session.id;

    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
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
      let mode: 'local-active' | 'managed-pending' = 'local-active';
      await page.route('**/computer', async (route) => {
        if (route.request().method() !== 'GET') return route.continue();
        if (mode === 'local-active') {
          return route.fulfill({
            json: {
              version: 1,
              computer: {
                version: 1,
                resource: {
                  id: 'dev-1',
                  kind: 'local-device',
                  state: 'online',
                  revision: 1,
                  capabilities: {
                    observe: 'supported',
                    act: 'supported',
                    view: 'unsupported',
                    control: 'unsupported',
                  },
                },
                binding: {
                  sessionId,
                  dotId: 'dot-1',
                  resourceId: 'dev-1',
                },
              },
              authorization: {
                state: 'active',
                observe: true,
                act: false,
                images: false,
                expiresAt: Date.now() + 60_000,
              },
            },
          });
        }
        return route.fulfill({
          json: {
            version: 1,
            computer: {
              version: 1,
              resource: {
                id: 'docker-1',
                kind: 'managed-docker',
                state: 'offline',
                revision: 2,
                capabilities: {
                  observe: 'pending',
                  act: 'unsupported',
                  view: 'unsupported',
                  control: 'unsupported',
                },
              },
              binding: {
                sessionId,
                dotId: 'dot-1',
                resourceId: 'docker-1',
              },
            },
            authorization: null,
          },
        });
      });

      await page.goto(
        `${f.origin}/chat/${encodeURIComponent(folder)}?agent=${encodeURIComponent(sessionId)}`,
      );
      await page
        .getByRole('button', { name: '展开上下文面板', exact: true })
        .click();
      const panel = page.locator('.private-context[aria-hidden="false"]');
      await panel
        .getByRole('button', { name: '电脑状态', exact: true })
        .click();
      const region = panel.getByRole('region', { name: '当前会话电脑状态' });
      await expect(region).toContainText('本机设备 · 在线');
      await expect(region).toContainText('观察 支持');
      await expect(region).toContainText('操作 支持');
      await expect(region).toContainText('屏幕查看 不支持');
      await expect(region).toContainText('远程控制 不支持');
      await expect(region).toContainText('当前授权：观察');
      await expect(region).toContainText('逐次审批');
      // Only the read-only refresh button exists; no fake view/control/start actions.
      await expect(region.getByRole('button')).toHaveCount(1);
      await expect(
        region.getByRole('button', { name: '刷新状态' }),
      ).toBeVisible();

      mode = 'managed-pending';
      await region.getByRole('button', { name: '刷新状态' }).click();
      await expect(region).toContainText('托管环境 · 离线');
      await expect(region).toContainText('观察 待实现');
      await expect(region).toContainText('操作 不支持');
      await expect(region).toContainText('当前没有有效的电脑授权');
      expect(f.requests).toHaveLength(0);
    } finally {
      await context.close();
    }
  } finally {
    await f.dispose();
  }
});

test('desktop shell preserves layout across Electron resize matrix, Cmd/Ctrl+B shortcut, and legacy deep links', async ({
  browser,
}) => {
  test.setTimeout(120000);
  const f = await botHandoffHttpFixture();
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    const group = await f.createGroup();
    const groups = await f.json<{ groups: Record<string, { folder: string }> }>(
      await f.call('/api/groups'),
    );
    const jid = group.workspaceJid;
    const folder = groups.groups[jid].folder;
    const created = await f.json<{ session: { id: string } }>(
      await f.call(`/api/groups/${encodeURIComponent(jid)}/sessions`, 'POST', {
        name: 'Desktop Deep Link Session',
      }),
    );
    const sessionId = created.session.id;

    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    try {
      const page = await context.newPage();
      const deepLinkUrl = `${f.origin}/chat/${encodeURIComponent(folder)}?agent=${encodeURIComponent(sessionId)}`;

      // Unauthenticated deep link -> login -> restores deep link when Rakazo shell is enabled.
      await page.goto(deepLinkUrl);
      await expect(page.getByPlaceholder('请输入用户名')).toBeVisible();
      await page.getByPlaceholder('请输入用户名').fill(f.credentials.username);
      await page.getByPlaceholder('请输入密码').fill(f.credentials.password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await expect(page.getByPlaceholder('输入消息...')).toBeVisible();
      if (process.env.VITE_RAKAZO_SHELL === 'true') {
        await expect(page).toHaveURL(
          new RegExp(
            `/chat/${encodeURIComponent(folder)}\\?agent=${sessionId}`,
          ),
        );
      }

      // Window resize matrix: 1024x700 -> 1280x800 -> 1440x900 without overflow or clipped dock.
      for (const size of [
        { width: 1024, height: 700 },
        { width: 1280, height: 800 },
        { width: 1440, height: 900 },
      ]) {
        await page.setViewportSize(size);
        await expect
          .poll(async () =>
            page.evaluate(() => ({
              overflowX:
                document.documentElement.scrollWidth - window.innerWidth,
              overflowY:
                document.documentElement.scrollHeight - window.innerHeight,
            })),
          )
          .toEqual({ overflowX: 0, overflowY: 0 });
        const dockBox = await page
          .locator('[data-composer-dock]')
          .boundingBox();
        expect(dockBox).not.toBeNull();
        expect(dockBox!.y + dockBox!.height).toBeLessThanOrEqual(size.height);
      }

      // At 1024x700, Ctrl/Cmd+B toggles sidebar rail without opening QuickBot browse modal.
      await page.setViewportSize({ width: 1024, height: 700 });
      const rail = page.locator('[data-primary-rail]:visible');
      await expect(rail).not.toHaveClass(/is-rail/);
      await page.keyboard.press(
        process.platform === 'darwin' ? 'Meta+b' : 'Control+b',
      );
      await expect(rail).toHaveClass(/is-rail/);
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await page.keyboard.press(
        process.platform === 'darwin' ? 'Meta+b' : 'Control+b',
      );
      await expect(rail).not.toHaveClass(/is-rail/);

      // Legacy ?group=...&agent=... deep link resolves cleanly to /chat/:folder?agent=...
      await page.goto(
        `${f.origin}/chat?group=${encodeURIComponent(folder)}&agent=${encodeURIComponent(sessionId)}`,
      );
      await expect(page).toHaveURL(
        new RegExp(`/chat/${encodeURIComponent(folder)}\\?agent=${sessionId}`),
      );
      await expect(page.getByPlaceholder('输入消息...')).toBeVisible();

      // Legacy /bots and /chat entries remain reachable without model calls.
      await page.goto(`${f.origin}/bots`);
      await expect(page).toHaveURL(/\/chat\//);
      await page.goto(`${f.origin}/chat`);
      await expect(page.getByPlaceholder('输入消息...')).toBeVisible();
      expect(f.requests).toHaveLength(0);
    } finally {
      await context.close();
    }
  } finally {
    await f.dispose();
  }
});
