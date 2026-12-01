import { expect, test } from '@playwright/test';
for (const width of [320, 360, 390, 430, 768]) {
  for (const theme of ['light', 'dark']) {
    test(`secondary sheet is reachable with long content and a keyboard at ${width}px ${theme}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.goto('/tests/e2e/mobile-sheet-harness.html');
      if (theme === 'dark')
        await page.evaluate(() =>
          document.documentElement.classList.add('dark'),
        );
      const trigger = page.getByRole('button', { name: '打开详情' });
      await trigger.click();
      const sheet = page.getByRole('dialog', { name: '详情' });
      await expect(sheet).toBeVisible();
      const bounds = await sheet.boundingBox();
      expect(bounds!.width).toBeLessThanOrEqual(width);
      expect(bounds!.y).toBeGreaterThanOrEqual(0);
      const input = sheet.getByLabel('编辑说明');
      await input.scrollIntoViewIfNeeded();
      await input.focus();
      await input.fill('中文说明');
      await page.evaluate(() => {
        Object.defineProperty(visualViewport!, 'height', {
          configurable: true,
          value: innerHeight - 300,
        });
        visualViewport!.dispatchEvent(new Event('resize'));
      });
      await expect
        .poll(async () => {
          const box = await sheet.boundingBox();
          return Math.round(box!.y + box!.height);
        })
        .toBe(544);
      await input.scrollIntoViewIfNeeded();
      const inputBox = await input.boundingBox();
      expect(inputBox!.y + inputBox!.height).toBeLessThanOrEqual(544);
      await page.keyboard.press('Escape');
      await expect(sheet).toBeHidden();
      await expect(trigger).toBeFocused();
    });
  }
}
