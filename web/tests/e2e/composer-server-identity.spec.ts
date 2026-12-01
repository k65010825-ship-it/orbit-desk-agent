import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

test('actual Vite proxy target isolates drafts and ambiguous Electron renderer disables persistence', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = (reservation.address() as { port: number }).port;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const origin = `http://127.0.0.1:${port}`;
  let server: ChildProcess | null = null;
  const webRoot = fileURLToPath(new URL('../../', import.meta.url));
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
                origin + base + 'tests/e2e/composer-draft-harness.html',
              )
            ).status;
          } catch {
            return 0;
          }
        },
        { timeout: 30_000 },
      )
      .toBe(200);
  }
  async function stop() {
    if (!server || server.exitCode !== null) return;
    const ended = once(server, 'exit');
    server.kill('SIGTERM');
    await ended;
    server = null;
  }
  const context = await browser.newContext();
  try {
    await start('http://127.0.0.1:31111');
    const page = await context.newPage();
    await page.goto(origin + '/tests/e2e/composer-draft-harness.html');
    const input = page.getByPlaceholder('输入消息...');
    await input.fill('代理 A 的草稿');
    await stop();
    await start('http://127.0.0.1:32222');
    await page.reload();
    await expect(input).toHaveValue('');
    await input.fill('代理 B 的草稿');
    await stop();
    await start('http://127.0.0.1:31111');
    await page.reload();
    await expect(input).toHaveValue('代理 A 的草稿');
    await stop();
    await start('http://127.0.0.1:31111', '/a/');
    await page.goto(origin + '/a/tests/e2e/composer-draft-harness.html');
    await expect(input).toHaveValue('');
    await input.fill('应用 A 的草稿');
    await stop();
    await start('http://127.0.0.1:31111', '/b/');
    await page.goto(origin + '/b/tests/e2e/composer-draft-harness.html');
    await expect(input).toHaveValue('');
    await input.fill('应用 B 的草稿');
    await stop();
    await start('http://127.0.0.1:31111', '/a/');
    await page.goto(origin + '/a/tests/e2e/composer-draft-harness.html');
    await expect(input).toHaveValue('应用 A 的草稿');
    await stop();
    await start('http://127.0.0.1:31111');
    const desktop = await browser.newContext();
    try {
      await desktop.addInitScript(() => {
        Object.defineProperty(window, 'miniclawDesktop', { value: {} });
      });
      const desktopPage = await desktop.newPage();
      await desktopPage.goto(origin + '/tests/e2e/composer-draft-harness.html');
      const desktopInput = desktopPage.getByPlaceholder('输入消息...');
      await desktopInput.fill('不能确定服务器的草稿');
      await expect(desktopPage.getByText(/草稿无法可靠保存/)).toBeVisible();
      await desktopPage.getByRole('button', { name: '发送消息' }).click();
      await desktopPage.getByRole('button', { name: '账户 B' }).click();
      await expect(desktopInput).toHaveValue('');
      await desktopInput.fill('另一个账户的输入');
      await desktopPage.getByRole('button', { name: '确认发送' }).click();
      await expect(desktopInput).toHaveValue('另一个账户的输入');
      await desktopPage.getByRole('button', { name: '会话二' }).click();
      await expect(desktopInput).toHaveValue('');
      await desktopPage.reload();
      await expect(desktopInput).toHaveValue('');
    } finally {
      await desktop.close();
    }
  } finally {
    await context.close();
    await stop();
  }
});
