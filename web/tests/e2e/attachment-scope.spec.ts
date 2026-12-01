import { expect, test, type Page, type Route } from '@playwright/test';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZQAAAABJRU5ErkJggg==', 'base64');
async function selectFile(page: Page, label: string, name: string, image = false) {
  await page.getByRole('button', { name: '添加文件', exact: true }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: label, exact: true }).click();
  await (await chooser).setFiles({ name, mimeType: image ? 'image/png' : 'text/plain', buffer: image ? png : Buffer.from(name) });
}
for (const change of ['切账号', '切会话', '切工作区']) {
  for (const status of [200, 400]) {
    test(`${change}: old upload ${status} cannot alter a new upload`, async ({ page }) => {
      const pending: Route[] = [];
      await page.route('**/api/groups/*/files**', async (route) => {
        if (route.request().method() === 'POST') { pending.push(route); return; }
        await route.fulfill({ json: { files: [], currentPath: '' } });
      });
      await page.goto('/tests/e2e/attachment-scope-harness.html');
      await selectFile(page, '上传文件', 'old.txt');
      await expect.poll(() => pending.length).toBe(1);
      await page.getByRole('button', { name: change }).click();
      await selectFile(page, '上传文件', 'new.txt');
      await expect.poll(() => pending.length).toBe(2);
      await pending[0].fulfill({ status, json: status === 200 ? {} : { error: 'rejected' } });
      await expect(page.getByRole('alert').filter({ hasText: '上传失败' })).toHaveCount(0);
      await expect(page.getByText('old.txt')).toHaveCount(0);
      await expect(page.getByRole('button', { name: '添加文件', exact: true })).toBeDisabled();
      await pending[1].fulfill({ json: {} });
      await expect(page.getByText('new.txt')).toBeVisible();
      await expect(page.getByRole('button', { name: '添加文件', exact: true })).toBeEnabled();
    });
  }
  test(`${change}: delayed image read cannot populate the new editor`, async ({ page }) => {
    await page.addInitScript(() => {
      const original = FileReader.prototype.readAsDataURL;
      const pending: Array<() => void> = [];
      const originalRevoke = URL.revokeObjectURL;
      let revoked = 0;
      URL.revokeObjectURL = (url) => { revoked++; originalRevoke.call(URL, url); };
      Object.assign(window, { imageRevocations: () => revoked });
      FileReader.prototype.readAsDataURL = function (file: Blob) { pending.push(() => original.call(this, file)); };
      Object.assign(window, { releaseImageReads: () => { while (pending.length) pending.shift()!(); } });
    });
    await page.goto('/tests/e2e/attachment-scope-harness.html');
    await selectFile(page, '添加图片', 'old.png', true);
    await page.getByRole('button', { name: change }).click();
    await page.evaluate(() => (window as unknown as { releaseImageReads: () => void }).releaseImageReads());
    await expect(page.getByRole('button', { name: '移除图片：old.png' })).toHaveCount(0);
    await selectFile(page, '添加图片', 'new.png', true);
    await page.evaluate(() => (window as unknown as { releaseImageReads: () => void }).releaseImageReads());
    await expect(page.getByRole('button', { name: '移除图片：new.png' })).toBeVisible();
    await expect(page.getByRole('button', { name: '移除图片：old.png' })).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => (window as unknown as { imageRevocations: () => number }).imageRevocations())).toBeGreaterThanOrEqual(1);
  });
}
