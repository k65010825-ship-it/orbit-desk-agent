// Vite proxy / APP_BASE and account isolation; API responses are synthetic fixtures.
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

test('pending routines are isolated by backend, app base and owner; unknown desktop identity fails closed', async ({
  browser,
}) => {
  test.setTimeout(120000);
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = (reservation.address() as { port: number }).port;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const origin = `http://127.0.0.1:${port}`,
    webRoot = fileURLToPath(new URL('../../', import.meta.url));
  let server: ChildProcess | null = null;
  async function start(target: string, base = '/') {
    server = spawn(
      process.execPath,
      [
        'node_modules/vite/bin/vite.js',
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
        '--strictPort',
      ],
      {
        cwd: webRoot,
        env: {
          ...process.env,
          VITE_API_PROXY_TARGET: target,
          VITE_BASE_PATH: base,
        },
        stdio: 'ignore',
      },
    );
    await expect
      .poll(
        async () => {
          try {
            return (
              await fetch(
                origin + base + 'tests/e2e/routine-scope-harness.html',
              )
            ).status;
          } catch {
            return 0;
          }
        },
        { timeout: 30000 },
      )
      .toBe(200);
  }
  async function stop() {
    if (!server || server.exitCode !== null) return;
    const exit = once(server, 'exit');
    server.kill('SIGTERM');
    await exit;
    server = null;
  }
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await context.route('**/api/routines/parse', (route) =>
      route.fulfill({
        json: {
          candidate: {
            objective: 'Scoped pending',
            schedule: { kind: 'interval', milliseconds: 3600000 },
          },
        },
      }),
    );
    await context.route('**/api/routines/preview', (route) => {
      const body = route.request().postDataJSON() as { draft: unknown };
      return route.fulfill({
        json: {
          draft: body.draft,
          preview: {
            referenceTime: '2026-01-01T00:00:00.000Z',
            schedulerTimezone: 'UTC',
            occurrences: [
              { utc: '2026-01-01T01:00:00.000Z', local: '09:00 GMT+08:00' },
            ],
          },
          token: 'synthetic-token',
          previewId: 'a'.repeat(32),
        },
      });
    });
    async function createPending() {
      await page.getByLabel('工作区与 Dot').selectOption({ index: 1 });
      await page.getByLabel('任务和时间').fill('Synthetic schedule');
      await page.getByRole('button', { name: '理解时间安排' }).click();
      await page.getByLabel('完成条件（每行一项）').fill('Done');
      await page.getByRole('button', { name: '预览', exact: true }).click();
      await expect(
        page.getByRole('article', { name: '待确认：Scoped pending' }),
      ).toBeVisible();
    }
    await start('http://127.0.0.1:31111');
    await page.goto(origin + '/tests/e2e/routine-scope-harness.html');
    let releaseParse!: () => void,
      started = false,
      delivered = false;
    const delayed = new Promise<void>((resolve) => {
      releaseParse = resolve;
    });
    await page.route('**/api/routines/parse', async (route) => {
      started = true;
      await delayed;
      await route.fulfill({
        json: {
          candidate: {
            objective: 'Previous owner result',
            schedule: { kind: 'interval', milliseconds: 3600000 },
          },
        },
      });
      delivered = true;
    });
    await page.getByLabel('工作区与 Dot').selectOption({ index: 1 });
    await page.getByLabel('任务和时间').fill('Delayed request');
    await page.getByRole('button', { name: '理解时间安排' }).click();
    await expect.poll(() => started).toBe(true);
    await page.getByRole('button', { name: '账户 B' }).click();
    releaseParse();
    await expect.poll(() => delivered).toBe(true);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
    );
    await expect(page.getByText('Previous owner result')).toHaveCount(0);
    await page.unroute('**/api/routines/parse');
    await page.getByRole('button', { name: '账户 A' }).click();
    await createPending();
    await page.getByRole('button', { name: '账户 B' }).click();
    await expect(page.getByRole('article')).toHaveCount(0);
    await page.getByRole('button', { name: '账户 A' }).click();
    await expect(
      page.getByRole('article', { name: '待确认：Scoped pending' }),
    ).toBeVisible();
    await stop();
    await start('http://127.0.0.1:32222');
    await page.reload();
    await expect(page.getByRole('article')).toHaveCount(0);
    await stop();
    await start('http://127.0.0.1:31111');
    await page.reload();
    await expect(
      page.getByRole('article', { name: '待确认：Scoped pending' }),
    ).toBeVisible();
    await stop();
    await start('http://127.0.0.1:31111', '/a/');
    await page.goto(origin + '/a/tests/e2e/routine-scope-harness.html');
    await expect(page.getByRole('article')).toHaveCount(0);
    await createPending();
    await stop();
    await start('http://127.0.0.1:31111', '/b/');
    await page.goto(origin + '/b/tests/e2e/routine-scope-harness.html');
    await expect(page.getByRole('article')).toHaveCount(0);
    await stop();
    await start('http://127.0.0.1:31111', '/a/');
    await page.goto(origin + '/a/tests/e2e/routine-scope-harness.html');
    await expect(
      page.getByRole('article', { name: '待确认：Scoped pending' }),
    ).toBeVisible();
    const desktop = await browser.newContext();
    try {
      await desktop.addInitScript(() => {
        Object.defineProperty(window, 'miniclawDesktop', { value: {} });
      });
      const desktopPage = await desktop.newPage();
      await desktopPage.goto(
        origin + '/a/tests/e2e/routine-scope-harness.html',
      );
      await expect(desktopPage.getByRole('alert')).toContainText(
        '无法确定当前服务',
      );
      await expect(
        desktopPage.getByRole('button', { name: '预览', exact: true }),
      ).toHaveCount(0);
    } finally {
      await desktop.close();
    }
  } finally {
    await context.close();
    await stop();
  }
});
