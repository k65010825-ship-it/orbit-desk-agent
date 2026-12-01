// Real product HTTP/SQLite and browser; the parse response is a synthetic fixture.
import { expect, test } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

for (const viewport of [
  { width: 390, height: 844 },
  { width: 1440, height: 900 },
]) {
  test(`lost confirmation response is recovered after reload at ${viewport.width}px`, async ({
    browser,
  }) => {
    test.setTimeout(180000);
    const f = await botHandoffHttpFixture(undefined, {
      MINICLAW_PERSONAL_GOALS: 'true',
    });
    const context = await browser.newContext({ viewport });
    try {
      await f.json(
        await f.call('/api/config/system', 'PUT', {
          providerSetupSkipped: true,
        }),
      );
      await context.request.post(f.origin + '/api/auth/login', {
        data: f.credentials,
      });
      const page = await context.newPage();
      await page.route('**/api/routines/parse', (route) =>
        route.fulfill({
          json: {
            candidate: {
              objective: 'Synthetic weekly report',
              schedule: { kind: 'interval', milliseconds: 3600000 },
            },
          },
        }),
      );
      await page.goto(`${f.origin}/goals`);
      await page.getByText('资料、设备与例行任务').click();
      const composer = page.getByRole('region', { name: '创建定时例行' });
      await expect(composer).toBeVisible();
      await composer.getByLabel('工作区与 Dot').selectOption({ index: 1 });
      await composer
        .getByLabel('任务和时间')
        .fill('Every hour prepare a synthetic report');
      await composer.getByRole('button', { name: '理解时间安排' }).click();
      await composer.getByLabel('完成条件（每行一项）').fill('Report ready');
      await composer.getByRole('button', { name: '预览', exact: true }).click();
      await expect(composer.getByText('预计执行时间：')).toBeVisible();
      let dropped = 0;
      await page.route('**/api/routines/confirm', async (route) => {
        const result = await route.fetch();
        expect(result.status()).toBe(201);
        dropped++;
        await route.abort('connectionreset');
      });
      await composer.getByRole('button', { name: '确认创建' }).click();
      await expect(composer.getByRole('alert')).toContainText(
        '提交结果尚未确认',
      );
      expect(dropped).toBe(1);
      await page.reload();
      await page.getByText('资料、设备与例行任务').click();
      await expect(composer.getByText('预计执行时间：')).toBeVisible();
      await composer
        .getByRole('button', { name: '核对原提交或关闭未提交的预览' })
        .click();
      await expect(composer.getByRole('status')).toContainText('例行已创建');
      const goals = await f.json<{ goals: { objective: string }[] }>(
        await f.call('/api/goals'),
      );
      expect(
        goals.goals.filter(
          (goal) => goal.objective === 'Synthetic weekly report',
        ),
      ).toHaveLength(1);
      expect(f.requests).toHaveLength(0);
    } finally {
      await context.close();
      await f.dispose();
    }
  });
}

test('two tabs retain and independently recover both committed previews after lost acknowledgements', async ({
  browser,
}) => {
  test.setTimeout(180000);
  const f = await botHandoffHttpFixture(undefined, {
    MINICLAW_PERSONAL_GOALS: 'true',
  });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    await context.request.post(f.origin + '/api/auth/login', {
      data: f.credentials,
    });
    const pages = [await context.newPage(), await context.newPage()];
    await context.route('**/api/routines/parse', (route) => {
      const body = route.request().postDataJSON() as { description: string };
      return route.fulfill({
        json: {
          candidate: {
            objective: body.description,
            schedule: { kind: 'interval', milliseconds: 3600000 },
          },
        },
      });
    });
    let arrivals = 0,
      release!: () => void;
    const bothPreviews = new Promise<void>((resolve) => {
      release = resolve;
    });
    await context.route('**/api/routines/preview', async (route) => {
      const response = await route.fetch();
      if (++arrivals === 2) release();
      await bothPreviews;
      await route.fulfill({ response });
    });
    for (const [index, page] of pages.entries()) {
      await page.goto(`${f.origin}/goals`);
      await page.getByText('资料、设备与例行任务').click();
      const composer = page.getByRole('region', { name: '创建定时例行' });
      await composer.getByLabel('工作区与 Dot').selectOption({ index: 1 });
      await composer
        .getByLabel('任务和时间')
        .fill(`Synthetic report ${index + 1}`);
      await composer.getByRole('button', { name: '理解时间安排' }).click();
      await composer.getByLabel('完成条件（每行一项）').fill('Report ready');
    }
    await Promise.all(
      pages.map((page) =>
        page
          .getByRole('region', { name: '创建定时例行' })
          .getByRole('button', { name: '预览', exact: true })
          .click(),
      ),
    );
    for (const page of pages) {
      await expect(
        page.getByRole('article', { name: '待确认：Synthetic report 1' }),
      ).toBeVisible();
      await expect(
        page.getByRole('article', { name: '待确认：Synthetic report 2' }),
      ).toBeVisible();
    }
    let committed = 0;
    await context.route('**/api/routines/confirm', async (route) => {
      const response = await route.fetch();
      expect(response.status()).toBe(201);
      committed++;
      await route.abort('connectionreset');
    });
    await Promise.all(
      pages.map((page, index) =>
        page
          .getByRole('article', {
            name: `待确认：Synthetic report ${index + 1}`,
          })
          .getByRole('button', { name: '确认创建' })
          .click(),
      ),
    );
    await expect.poll(() => committed).toBe(2);
    for (const page of pages) {
      await expect(page.getByRole('alert')).toContainText('提交结果尚未确认');
      await page.reload();
      await page.getByText('资料、设备与例行任务').click();
      await expect(
        page.getByRole('article', { name: '待确认：Synthetic report 1' }),
      ).toBeVisible();
      await expect(
        page.getByRole('article', { name: '待确认：Synthetic report 2' }),
      ).toBeVisible();
    }
    await pages[0]
      .getByRole('article', { name: '待确认：Synthetic report 1' })
      .getByRole('button', { name: '核对原提交或关闭未提交的预览' })
      .click();
    await expect(
      pages[1].getByRole('article', { name: '待确认：Synthetic report 1' }),
    ).toHaveCount(0);
    await expect(
      pages[1].getByRole('article', { name: '待确认：Synthetic report 2' }),
    ).toBeVisible();
    await pages[1]
      .getByRole('article', { name: '待确认：Synthetic report 2' })
      .getByRole('button', { name: '核对原提交或关闭未提交的预览' })
      .click();
    await expect(
      pages[0].getByRole('article', { name: '待确认：Synthetic report 2' }),
    ).toHaveCount(0);
    const goals = await f.json<{ goals: { objective: string }[] }>(
      await f.call('/api/goals'),
    );
    expect(
      goals.goals.filter((goal) =>
        goal.objective.startsWith('Synthetic report '),
      ),
    ).toHaveLength(2);
  } finally {
    await context.close();
    await f.dispose();
  }
});
