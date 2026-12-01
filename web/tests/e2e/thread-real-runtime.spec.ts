// Product HTTP + Node Pi Durable with a local synthetic HTTP model, not a real provider.
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';

test('actual parent and child views use Node Durable projection', async ({
  browser,
}) => {
  test.setTimeout(240000);
  const repo = path.resolve('..');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'thread-ui-product-'));
  let parentId = '';
  let releaseHold!: () => void;
  const hold = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });
  const provider = createServer(async (request, response) => {
    let bytes = '';
    for await (const chunk of request) bytes += chunk;
    const body = JSON.parse(bytes) as {
      messages: Array<{ role: string; content?: unknown }>;
    };
    const user = JSON.stringify(body.messages.filter((m) => m.role === 'user'));
    const child =
      user.includes('child task alpha') || user.includes('child task beta');
    const hasTool = body.messages.some((m) => m.role === 'tool');
    if (child && user.includes('Hold this followup')) await hold;
    const delta =
      child && !hasTool
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'report',
                type: 'function',
                function: {
                  name: 'send_message',
                  arguments: JSON.stringify({
                    target_session_id: parentId,
                    content: 'Synthetic child update',
                  }),
                },
              },
            ],
          }
        : child || hasTool
          ? {
              role: 'assistant',
              content: child
                ? 'Synthetic child result'
                : 'Synthetic parent result',
            }
          : {
              role: 'assistant',
              tool_calls: ['alpha', 'beta'].map((name, index) => ({
                index,
                id: `spawn-${name}`,
                type: 'function',
                function: {
                  name: 'spawn_agent',
                  arguments: JSON.stringify({
                    task: `child task ${name}`,
                    context: { mode: 'none' },
                  }),
                },
              })),
            };
    const packet = (value: unknown, finish: string | null) =>
      `data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture-model', choices: [{ index: 0, delta: value, finish_reason: finish }] })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(
      packet(delta, null) +
        packet({}, 'tool_calls' in delta ? 'tool_calls' : 'stop') +
        'data: [DONE]\n\n',
    );
  });
  let owner: ChildProcess | undefined;
  let origin = '',
    cookie = '',
    logs = '';
  const request = async (url: string, method = 'GET', body?: unknown) => {
    const response = await fetch(origin + url, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20000),
    });
    return { response, body: (await response.json()) as Record<string, any> };
  };
  try {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const port = (provider.address() as net.AddressInfo).port;
    fs.mkdirSync(path.join(root, 'home'));
    fs.mkdirSync(path.join(root, 'config'));
    fs.mkdirSync(path.join(root, 'web'));
    fs.writeFileSync(path.join(root, 'config/default-groups.json'), '[]');
    for (const name of ['node_modules', 'container'])
      fs.symlinkSync(path.join(repo, name), path.join(root, name), 'dir');
    fs.symlinkSync(
      path.join(repo, 'web/dist'),
      path.join(root, 'web/dist'),
      'dir',
    );
    owner = spawn(
      process.execPath,
      [
        '--import',
        path.join(repo, 'tests/helpers/announce-listening.mjs'),
        path.join(repo, 'dist/index.js'),
      ],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          HOME: path.join(root, 'home'),
          WEB_PORT: '0',
          MINICLAW_DURABLE_RUNTIME: 'true',
          COLLABORATION_THREADS_V1: 'true',
          PLUGIN_AUTO_SCAN: 'false',
        },
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      },
    );
    owner.stderr?.on('data', (chunk) => {
      logs += String(chunk).slice(0, 10000);
    });
    owner.on('message', (raw: unknown) => {
      const event = raw as {
        type?: string;
        pid?: number;
        root?: string;
        port?: number;
      };
      if (
        event.type === 'miniclaw_fixture_listening_v1' &&
        event.pid === owner?.pid &&
        event.root === root &&
        event.port
      )
        origin = `http://127.0.0.1:${event.port}`;
    });
    await expect
      .poll(
        () => origin || (owner?.exitCode != null ? `exited: ${logs}` : ''),
        { timeout: 120000 },
      )
      .toMatch(/^http:/);
    const password = `Fixture9!${randomBytes(24).toString('hex')}`;
    const setup = await request('/api/auth/setup', 'POST', {
      username: 'thread_fixture',
      password,
    });
    expect(setup.response.status).toBe(201);
    cookie = setup.response.headers.get('set-cookie')!.split(';')[0];
    expect(
      (
        await request('/api/config/claude/providers', 'POST', {
          name: 'fixture',
          type: 'third_party',
          anthropicBaseUrl: `http://127.0.0.1:${port}/v1`,
          anthropicApiKey: 'fixture-token',
          anthropicModel: 'fixture-model',
          customEnv: { MINICLAW_MODEL_API: 'openai-completions' },
        })
      ).response.status,
    ).toBe(201);
    const groups = (await request('/api/groups')).body.groups as Record<
      string,
      { folder: string }
    >;
    const jid = Object.keys(groups).find((item) => item.startsWith('web:'))!;
    const created = await request(
      `/api/groups/${encodeURIComponent(jid)}/sessions`,
      'POST',
      { name: 'Parent' },
    );
    expect(created.response.status).toBe(200);
    parentId = created.body.session.id;
    expect(
      (
        await request('/api/messages', 'POST', {
          chatJid: jid,
          agentId: parentId,
          requestId: randomUUID(),
          content:
            'Delegate the two tasks. ' +
            'Synthetic history line.\n'.repeat(120),
          followUpBehavior: 'queue',
        })
      ).response.status,
    ).toBe(200);
    const base = `/api/groups/${encodeURIComponent(jid)}/sessions/${encodeURIComponent(parentId)}/collaboration`;
    await expect
      .poll(async () => (await request(base)).body.tree?.threads?.length ?? 0, {
        timeout: 120000,
      })
      .toBe(2);
    await expect
      .poll(
        async () =>
          (await request(base)).body.tree?.notices?.filter(
            (n: { kind: string }) => n.kind === 'FINAL',
          ).length ?? 0,
        { timeout: 120000 },
      )
      .toBe(2);
    expect(
      (
        await request('/api/config/registration', 'PUT', {
          allowRegistration: true,
          requireInviteCode: false,
        })
      ).response.status,
    ).toBe(200);
    const other = await browser.newContext();
    try {
      const registration = await other.request.post(
        origin + '/api/auth/register',
        {
          data: {
            username: 'other_fixture',
            password: 'OtherFixture9!Secure',
            display_name: 'Other',
          },
        },
      );
      expect(registration.status()).toBe(201);
      expect(
        (
          await other.request.post(origin + '/api/auth/login', {
            data: {
              username: 'other_fixture',
              password: 'OtherFixture9!Secure',
            },
          })
        ).status(),
      ).toBe(200);
      expect((await other.request.get(origin + base)).status()).toBe(404);
      const foreignPage = await other.newPage();
      await foreignPage.goto(
        `${origin}/chat/${groups[jid].folder}?agent=${encodeURIComponent(parentId)}`,
      );
      await expect(foreignPage.getByText('Synthetic child update')).toHaveCount(
        0,
      );
      await expect(foreignPage.getByText('Synthetic child result')).toHaveCount(
        0,
      );
    } finally {
      await other.close();
    }
    for (const mobile of [false, true])
      for (const theme of ['light', 'dark'] as const) {
        const context = await browser.newContext({
          viewport: mobile
            ? { width: 390, height: 844 }
            : { width: 1440, height: 900 },
          isMobile: mobile,
          hasTouch: mobile,
          colorScheme: theme,
        });
        try {
          expect(
            (
              await context.request.post(origin + '/api/auth/login', {
                data: { username: 'thread_fixture', password },
              })
            ).status(),
          ).toBe(200);
          const page = await context.newPage();
          await page.addInitScript(() =>
            localStorage.setItem('miniclaw-theme', 'system'),
          );
          const failures: string[] = [];
          page.on('pageerror', (error) => failures.push(error.message));
          page.on('console', (message) => {
            if (message.type() === 'error')
              failures.push(`console: ${message.text()}`);
          });
          page.on('response', (response) => {
            if (
              response.status() >= 400 &&
              new URL(response.url()).pathname.startsWith('/api/')
            )
              failures.push(
                `${response.status()} ${new URL(response.url()).pathname}`,
              );
          });
          await page.goto(
            `${origin}/chat/${groups[jid].folder}?agent=${encodeURIComponent(parentId)}`,
          );
          await expect(
            page.getByRole('region', { name: '子对话' }),
          ).toBeVisible({ timeout: 30000 });
          await expect(
            page.getByRole('button', { name: /子对话 1/ }),
          ).toBeVisible();
          await expect(
            page.getByRole('button', { name: /子对话 2/ }),
          ).toBeVisible();
          const input = page.getByPlaceholder('输入消息...');
          await input.fill('draft remains');
          await page
            .getByRole('button', { name: /查看消息/ })
            .first()
            .click();
          await expect(
            page.getByText('Synthetic child update').first(),
          ).toBeVisible();
          const parentTimeline = page.locator(
            '[data-conversation-timeline]:visible',
          );
          // Allow the initial history hydration and its bottom-follow animation to settle.
          await page.waitForTimeout(800);
          await parentTimeline.evaluate((el) => {
            el.scrollTop = 120;
          });
          await expect
            .poll(() => parentTimeline.evaluate((el) => el.scrollTop))
            .toBe(120);
          await page.waitForTimeout(100);
          const priorScroll = await parentTimeline.evaluate(
            (el) => el.scrollTop,
          );
          await page.getByRole('button', { name: /子对话 1/ }).click();
          await expect(
            page.getByRole('navigation', { name: '会话路径' }),
          ).toBeVisible();
          await expect(
            page
              .locator('[data-conversation-canvas]:visible')
              .getByText('Synthetic child result'),
          ).toBeVisible();
          await expect(page.getByText(/untrusted reference data/)).toHaveCount(
            0,
          );
          await page.getByText('工具回执', { exact: true }).click();
          await expect(page.getByText('发送消息 · 已完成')).toBeVisible();
          await expect(
            page.locator('[data-composer-dock]:visible'),
          ).toHaveCount(1);
          const childInput = page.getByLabel('给子对话追加指令');
          await childInput.focus();
          await expect(childInput).toBeFocused();
          const dock = page.locator(
            '[data-conversation-canvas]:visible [data-composer-dock]',
          );
          const dimensions = await dock.evaluate((el) => ({
            bottom: el.getBoundingClientRect().bottom,
            canvasBottom: el
              .closest('[data-conversation-canvas]')!
              .getBoundingClientRect().bottom,
          }));
          expect(
            dimensions.canvasBottom - dimensions.bottom,
          ).toBeLessThanOrEqual(16);
          if (mobile) {
            for (const target of [
              page.getByRole('button', { name: 'Parent', exact: true }),
              page.getByRole('button', { name: '发送', exact: true }),
            ]) {
              const box = (await target.boundingBox())!;
              expect(box.width).toBeGreaterThanOrEqual(44);
              expect(box.height).toBeGreaterThanOrEqual(44);
            }
            await page.evaluate(() => {
              Object.defineProperty(visualViewport!, 'height', {
                configurable: true,
                value: innerHeight - 300,
              });
              visualViewport!.dispatchEvent(new Event('resize'));
            });
            await expect
              .poll(async () =>
                Math.round(
                  (await dock.boundingBox())!.y +
                    (await dock.boundingBox())!.height,
                ),
              )
              .toBe(Math.round(dimensions.bottom - 300));
            await page.evaluate(() => {
              delete (visualViewport as unknown as Record<string, unknown>)
                .height;
              visualViewport!.dispatchEvent(new Event('resize'));
            });
          }
          await page.screenshot({
            path: test
              .info()
              .outputPath(
                `thread-product-${mobile ? 'mobile' : 'desktop'}-${theme}.png`,
              ),
          });
          if (
            mobile &&
            (await page.locator('[data-shell-variant="rakazo"]').count())
          ) {
            await page
              .getByRole('button', { name: 'Dot 和对话', exact: true })
              .click();
          } else {
            await page.getByRole('button', { name: 'Parent' }).click();
          }
          await expect(
            page.getByRole('navigation', { name: '会话路径' }),
          ).toHaveCount(0);
          await expect(input).toBeVisible();
          await expect(input).toHaveValue('draft remains');
          await expect(
            page.getByRole('button', { name: /子对话 1/ }),
          ).toBeFocused();
          await expect
            .poll(async () =>
              Math.abs(
                (await parentTimeline.evaluate((el) => el.scrollTop)) -
                  priorScroll,
              ),
            )
            .toBeLessThanOrEqual(3);
          await page.reload();
          await expect(
            page.getByRole('region', { name: '子对话' }),
          ).toBeVisible();
          if (!mobile && theme === 'light') {
            await page.evaluate(() => {
              window.dispatchEvent(new Event('offline'));
              window.dispatchEvent(new Event('online'));
            });
            const toggles = page.getByRole('button', { name: /查看消息/ });
            await expect(toggles).toHaveCount(2);
            await toggles.nth(0).click();
            await toggles.nth(0).click();
            await expect(
              page
                .locator('section[aria-label="子对话"] li li')
                .filter({ hasText: 'Synthetic child update' }),
            ).toHaveCount(2);
          }
          expect(failures).toEqual([]);
        } finally {
          await context.close();
        }
      }
    // Exercise explicit user followup and the precise stop on the same actual child.
    const controlContext = await browser.newContext();
    try {
      await controlContext.request.post(origin + '/api/auth/login', {
        data: { username: 'thread_fixture', password },
      });
      const page = await controlContext.newPage();
      await page.goto(
        `${origin}/chat/${groups[jid].folder}?agent=${encodeURIComponent(parentId)}`,
      );
      await page.getByRole('button', { name: /子对话 1/ }).click();
      await page.getByLabel('给子对话追加指令').fill('Hold this followup');
      await page.getByRole('button', { name: '发送', exact: true }).click();
      await expect(page.getByText(/追加指令已(排队|提交|完成)/)).toBeVisible({
        timeout: 30000,
      });
      await expect(
        page.getByRole('button', { name: '停止', exact: true }),
      ).toBeVisible({ timeout: 30000 });
      await page.getByRole('button', { name: '停止', exact: true }).click();
      await expect(
        page.getByText(/已停止此子对话|停止结果尚未确认/),
      ).toBeVisible({ timeout: 20000 });
      releaseHold();
      await page.getByRole('button', { name: 'Parent' }).click();
      await expect(
        page.getByRole('button', { name: /子对话 2/ }),
      ).toBeVisible();
      const projection = (await request(base)).body.tree;
      expect(projection.threads).toHaveLength(2);
      expect(projection.threads[1].status).not.toBe('cancelled');
    } finally {
      releaseHold();
      await controlContext.close();
    }
    // Revoke parent workspace ownership while child is open; no stale child DOM may remain.
    const revokedContext = await browser.newContext();
    try {
      await revokedContext.request.post(origin + '/api/auth/login', {
        data: { username: 'thread_fixture', password },
      });
      const page = await revokedContext.newPage();
      await page.goto(
        `${origin}/chat/${groups[jid].folder}?agent=${encodeURIComponent(parentId)}`,
      );
      await page.getByRole('button', { name: /子对话 1/ }).click();
      await expect(
        page.getByRole('navigation', { name: '会话路径' }),
      ).toBeVisible();
      const sqlite = new DatabaseSync(path.join(root, 'data/db/messages.db'));
      try {
        const otherId = (
          sqlite
            .prepare("SELECT id FROM users WHERE username='other_fixture'")
            .get() as { id: string }
        ).id;
        sqlite
          .prepare('UPDATE registered_groups SET created_by=? WHERE jid=?')
          .run(otherId, jid);
      } finally {
        sqlite.close();
      }
      await expect(
        page.getByRole('navigation', { name: '会话路径' }),
      ).toHaveCount(0, { timeout: 15000 });
      await expect(page.getByText('Synthetic child result')).toHaveCount(0);
    } finally {
      await revokedContext.close();
    }
  } finally {
    releaseHold();
    if (owner && owner.exitCode === null && owner.signalCode === null) {
      const closed = once(owner, 'close');
      owner.kill('SIGKILL');
      await closed;
    }
    provider.closeAllConnections();
    provider.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
