// Component fixture only. Full acceptance must use the actual HTTP and Node runtime.
import { expect, test } from '@playwright/test';

test('two child cards support touch, keyboard, deduplication and return', async ({
  browser,
}) => {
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
        const page = await context.newPage();
        await page.goto('/tests/e2e/thread-children-harness.html');
        await page.evaluate(
          (dark) => document.documentElement.classList.toggle('dark', dark),
          theme === 'dark',
        );
        await page.getByLabel('父会话草稿').fill('未发送的草稿');
        await expect(
          page.getByRole('button', { name: /子任务 甲/ }),
        ).toBeVisible();
        await expect(page.getByText('进行中')).toBeVisible();
        await expect(page.getByText('已完成')).toBeVisible();
        const expand = page
          .getByRole('button', { name: '查看消息（1）' })
          .first();
        expect((await expand.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        await expand.focus();
        await page.keyboard.press('Enter');
        await expect(page.getByText('主动消息')).toHaveCount(1);
        await page.getByRole('button', { name: /子任务 甲/ }).click();
        await expect(
          page.getByRole('navigation', { name: '会话路径' }),
        ).toBeVisible();
        await page.getByRole('button', { name: '父对话' }).click();
        await expect(page.getByLabel('父会话草稿')).toHaveValue('未发送的草稿');
        await page.screenshot({
          path: test
            .info()
            .outputPath(
              `thread-component-${mobile ? 'mobile' : 'desktop'}-${theme}.png`,
            ),
        });
      } finally {
        await context.close();
      }
    }
});
