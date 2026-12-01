import { expect, test } from '@playwright/test';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZQAAAABJRU5ErkJggg==',
  'base64',
);
for (const width of [320, 360, 390, 430, 768]) {
  for (const theme of ['light', 'dark']) {
    test(`attachment actions remain reachable at ${width}px ${theme}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 844 });
      let uploads = 0,
        messages = 0;
      await page.route('**/api/groups/**/session-runtimes', (route) =>
        route.fulfill({ json: { options: ['local-pi'] } }),
      );
      await page.route('**/api/groups/**/computer-main', (route) =>
        route.fulfill({ status: 404, json: {} }),
      );
      await page.route('**/api/groups/*/files', (route) => {
        if (route.request().method() === 'POST') uploads++;
        return route.fulfill({ json: {} });
      });
      await page.route('**/api/messages', (route) => {
        messages++;
        return route.fulfill({ status: 500, json: {} });
      });
      await page.goto('/tests/e2e/mobile-chat-harness.html');
      if (theme === 'dark')
        await page.evaluate(() =>
          document.documentElement.classList.add('dark'),
        );
      const toggle = page.getByRole('button', {
        name: '添加文件',
        exact: true,
      });
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      for (const label of ['添加图片', '上传文件']) {
        const button = page.getByRole('button', { name: label, exact: true });
        const bounds = await button.boundingBox();
        expect(bounds!.width).toBeGreaterThanOrEqual(44);
        expect(bounds!.height).toBeGreaterThanOrEqual(44);
      }
      if (width < 768) {
        await page.evaluate(() => {
          Object.defineProperty(visualViewport!, 'height', {
            configurable: true,
            value: innerHeight - 300,
          });
          visualViewport!.dispatchEvent(new Event('resize'));
        });
        await expect
          .poll(async () => {
            const dock = await page
              .locator('[data-composer-dock]')
              .boundingBox();
            return Math.round(dock!.y + dock!.height);
          })
          .toBeLessThanOrEqual(544);
      }
      const imagePicker = page.waitForEvent('filechooser');
      await page.getByRole('button', { name: '添加图片', exact: true }).click();
      await (
        await imagePicker
      ).setFiles({ name: 'fixture.png', mimeType: 'image/png', buffer: png });
      const removeImage = page.getByRole('button', {
        name: '移除图片：fixture.png',
      });
      await expect(removeImage).toBeVisible();
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      const clearImages = await page
        .getByRole('button', { name: '清空', exact: true })
        .boundingBox();
      expect(clearImages!.width).toBeGreaterThanOrEqual(44);
      expect(clearImages!.height).toBeGreaterThanOrEqual(44);
      await removeImage.click();
      await expect(removeImage).toHaveCount(0);
      await toggle.click();
      const filePicker = page.waitForEvent('filechooser');
      await page.getByRole('button', { name: '上传文件', exact: true }).click();
      await (
        await filePicker
      ).setFiles({
        name: 'fixture.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('synthetic'),
      });
      const removeFile = page.getByRole('button', {
        name: '移除文件',
        exact: true,
      });
      await expect(removeFile).toBeVisible();
      const clearFiles = await page
        .getByRole('button', { name: '清空', exact: true })
        .boundingBox();
      expect(clearFiles!.width).toBeGreaterThanOrEqual(44);
      expect(clearFiles!.height).toBeGreaterThanOrEqual(44);
      const bounds = await removeFile.boundingBox();
      expect(bounds!.width).toBeGreaterThanOrEqual(44);
      expect(bounds!.height).toBeGreaterThanOrEqual(44);
      await removeFile.click();
      await expect(removeFile).toHaveCount(0);
      expect(uploads).toBe(1);
      expect(messages).toBe(0);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBeTruthy();
      await expect(
        page.getByRole('button', { name: '发送消息' }),
      ).toBeInViewport();
    });
  }
}
