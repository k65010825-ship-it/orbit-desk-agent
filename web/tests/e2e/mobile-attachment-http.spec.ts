// Actual isolated product HTTP/SQLite and disposable workspace; no model call.
import { expect, test } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

test('mobile attachment menu uploads and removes a synthetic file without sending a message', async ({
  browser,
}) => {
  test.setTimeout(120000);
  const f = await botHandoffHttpFixture(undefined, { MAX_FILE_SIZE_MB: '1' });
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    await f.createGroup();
    for (const [width, theme] of [
      [320, 'light'],
      [390, 'dark'],
    ] as const) {
      const context = await browser.newContext({
        viewport: { width, height: 844 },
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
        const messages: string[] = [];
        page.on('request', (request) => {
          if (
            request.method() === 'POST' &&
            new URL(request.url()).pathname === '/api/messages'
          )
            messages.push(request.url());
        });
        await page.goto(f.origin + '/bots');
        await page.evaluate(
          (value) => localStorage.setItem('miniclaw-theme', value),
          theme,
        );
        await page.reload();
        const toggle = page.getByRole('button', {
          name: '添加文件',
          exact: true,
        });
        await expect(toggle).toBeVisible();
        await toggle.tap();
        await expect(toggle).toHaveAttribute('aria-expanded', 'true');
        for (const label of ['添加图片', '上传文件']) {
          const box = await page
            .getByRole('button', { name: label, exact: true })
            .boundingBox();
          expect(box!.width).toBeGreaterThanOrEqual(44);
          expect(box!.height).toBeGreaterThanOrEqual(44);
        }
        const chooser = page.waitForEvent('filechooser');
        await page.getByRole('button', { name: '上传文件', exact: true }).tap();
        const upload = page.waitForResponse(
          (response) =>
            response.request().method() === 'POST' &&
            /\/api\/groups\/[^/]+\/files$/.test(
              new URL(response.url()).pathname,
            ),
        );
        await (
          await chooser
        ).setFiles({
          name: `fixture-${width}.txt`,
          mimeType: 'text/plain',
          buffer: Buffer.from('synthetic fixture'),
        });
        expect((await upload).ok()).toBeTruthy();
        const remove = page.getByRole('button', {
          name: '移除文件',
          exact: true,
        });
        await expect(remove).toBeVisible();
        const bounds = await remove.boundingBox();
        expect(bounds!.width).toBeGreaterThanOrEqual(44);
        expect(bounds!.height).toBeGreaterThanOrEqual(44);
        await remove.tap();
        await expect(remove).toHaveCount(0);
        if (width === 320) {
          await toggle.tap();
          const failedChooser = page.waitForEvent('filechooser');
          await page.getByRole('button', { name: '上传文件', exact: true }).tap();
          const failedUpload = page.waitForResponse((response) =>
            response.request().method() === 'POST' &&
            /\/api\/groups\/[^/]+\/files$/.test(new URL(response.url()).pathname),
          );
          await (await failedChooser).setFiles({
            name: 'oversize-fixture.txt',
            mimeType: 'text/plain',
            buffer: Buffer.alloc(1024 * 1024 + 1),
          });
          expect((await failedUpload).status()).toBe(400);
          await expect(page.getByRole('alert').filter({ hasText: '上传失败' })).toBeVisible();
          await expect(remove).toHaveCount(0);
          await toggle.tap();
          const retryChooser = page.waitForEvent('filechooser');
          await page.getByRole('button', { name: '上传文件', exact: true }).tap();
          const retryUpload = page.waitForResponse((response) =>
            response.request().method() === 'POST' &&
            /\/api\/groups\/[^/]+\/files$/.test(new URL(response.url()).pathname),
          );
          await (await retryChooser).setFiles({
            name: 'retry-fixture.txt',
            mimeType: 'text/plain',
            buffer: Buffer.from('retry'),
          });
          expect((await retryUpload).ok()).toBeTruthy();
          await expect(page.getByRole('alert').filter({ hasText: '上传失败' })).toHaveCount(0);
          await expect(remove).toBeVisible();
          await remove.tap();
        }
        expect(messages).toEqual([]);
        expect(f.requests).toHaveLength(0);
      } finally {
        await context.close();
      }
    }
  } finally {
    await f.dispose();
  }
});
