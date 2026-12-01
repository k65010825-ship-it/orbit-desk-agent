import { expect, test } from '@playwright/test';

for (const width of [320, 360, 390, 430, 768]) {
  for (const theme of ['light', 'dark']) {
    test(`mobile inbox ${width} ${theme}: navigation and presentation`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 700 });
      await page.goto('/tests/e2e/mobile-inbox-harness.html');
      if (theme === 'dark')
        await page.evaluate(() =>
          document.documentElement.classList.add('dark'),
        );
      const list = page.getByRole('region', { name: '会话列表' });
      await expect(list).toBeVisible();
      await expect(list.getByText('临时 Child')).toHaveCount(0);
      await expect(list.getByLabel('3 条未读')).toBeVisible();
      const create = list.getByRole('button', { name: '新建对话' });
      const box = await create.boundingBox();
      expect(box!.width).toBeGreaterThanOrEqual(44);
      expect(box!.height).toBeGreaterThanOrEqual(44);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBeTruthy();
      const scroll = list.locator('[data-mobile-inbox-scroll]');
      await scroll.evaluate((el) => {
        el.scrollTop = 800;
      });
      const before = await scroll.evaluate((el) => el.scrollTop);
      expect(before).toBeGreaterThan(0);
      await list.getByRole('button', { name: '会话 20', exact: true }).click();
      await expect(list).toBeHidden();
      await page.getByRole('button', { name: '返回' }).click();
      await expect(list).toBeVisible();
      await expect
        .poll(() => scroll.evaluate((el) => el.scrollTop))
        .toBe(before);
      await list.getByRole('searchbox', { name: '搜索对话' }).fill('会话 0');
      await expect(list.getByRole('button', { name: /会话 0/ })).toBeVisible();
      await page.getByRole('button', { name: '模拟撤销' }).click();
      await expect(list.getByRole('button', { name: /会话 0/ })).toHaveCount(0);
      await expect(list.getByText('没有找到对话')).toBeVisible();
    });
  }
}

test('failed refresh hides stale rows and exposes retry', async ({ page }) => {
  await page.goto('/tests/e2e/mobile-inbox-harness.html');
  const list = page.getByRole('region', { name: '会话列表' });
  await page.getByRole('button', { name: '模拟加载失败' }).click();
  await expect(list.getByRole('alert')).toContainText('无法加载');
  await expect(list.getByRole('button', { name: /会话 0/ })).toHaveCount(0);
  await list.getByRole('button', { name: '重试' }).click();
  await expect(list.getByRole('button', { name: /会话 0/ })).toBeVisible();
});
