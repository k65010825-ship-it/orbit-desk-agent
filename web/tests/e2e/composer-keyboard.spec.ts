import { expect, test } from '@playwright/test';

for (const width of [320, 360, 390, 430, 768]) {
  test(`composer stays above an emulated keyboard at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    let sends = 0;
    await page.route('**/api/groups/**', (route) =>
      route.fulfill({ status: 404, body: '{}' }),
    );
    await page.route('**/api/messages', (route) => {
      sends++;
      return route.fulfill({ status: 500, body: '{}' });
    });
    await page.goto('/tests/e2e/mobile-chat-harness.html');
    const input = page.getByPlaceholder('输入消息...');
    const dock = page.locator('[data-composer-dock]');
    await expect(input).toBeVisible();
    const initial = await dock.boundingBox();
    expect(initial).not.toBeNull();
    await input.fill('长中文内容与换行\n'.repeat(40));
    const textarea = await input.boundingBox();
    expect(textarea!.height).toBeLessThanOrEqual(150);
    await input.dispatchEvent('compositionstart');
    await input.dispatchEvent('keydown', {
      key: 'Enter',
      isComposing: true,
      keyCode: 229,
    });
    await input.dispatchEvent('compositionend');
    await expect.poll(() => sends).toBe(0);
    if (width < 768) {
      const before = await dock.boundingBox();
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
            (await dock.boundingBox())!.y + (await dock.boundingBox())!.height,
          ),
        )
        .toBe(Math.round(before!.y + before!.height - 300));
      const bottom = await dock.boundingBox();
      expect(bottom!.y + bottom!.height).toBeLessThanOrEqual(844 - 300);
      await page.evaluate(() => {
        delete (visualViewport as unknown as Record<string, unknown>).height;
        visualViewport!.dispatchEvent(new Event('resize'));
      });
    }
    expect(sends).toBe(0);
  });
}
