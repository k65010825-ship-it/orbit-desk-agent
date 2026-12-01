// Component-only synthetic fixture; no model, device or server authority is asserted.
import { expect, test } from '@playwright/test';
for (const width of [390, 1440])
  test(`completed process details and visible failures at ${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/tests/e2e/b2-message-details-harness.html');
    await expect(page.getByText('这是已提交的回复')).toBeVisible();
    await expect(
      page.getByText('自定义 Dot').filter({ visible: true }).first(),
    ).toBeVisible();
    await expect(
      page.getByRole('region', { name: '动态工作流：需要留意的失败' }),
    ).toBeVisible();
    await expect(
      page.getByRole('region', { name: '动态工作流：不确定过程' }),
    ).toBeVisible();
    await expect(
      page.getByRole('region', { name: '动态工作流：需要留意的失败' }),
    ).toContainText('执行失败');
    await expect(
      page.getByRole('region', { name: '动态工作流：不确定过程' }),
    ).toContainText('状态待核对');
    await expect(
      page.getByRole('region', { name: '动态工作流：不确定过程' }),
    ).not.toContainText('执行中');
    if (process.env.VITE_RAKAZO_SHELL !== 'true') {
      await expect(
        page.getByRole('region', { name: '动态工作流：已完成过程' }),
      ).toBeVisible();
      await expect(
        page.getByRole('button', { name: 'Reasoning' }),
      ).toBeVisible();
      return;
    }
    await expect(
      page.getByRole('region', { name: '动态工作流：已完成过程' }),
    ).toHaveCount(0);
    await expect(page.getByText('合成思考内容')).toHaveCount(0);
    const menu = page.getByRole('button', { name: '消息菜单' });
    await menu.click();
    await page.getByRole('button', { name: '消息详情' }).click();
    const details = page.getByRole('dialog', { name: '消息详情' });
    await expect(
      details.getByRole('region', { name: '动态工作流：已完成过程' }),
    ).toBeVisible();
    await details.getByRole('button', { name: 'Reasoning' }).click();
    await expect(details.getByText('合成思考内容')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu).toBeFocused();
  });
