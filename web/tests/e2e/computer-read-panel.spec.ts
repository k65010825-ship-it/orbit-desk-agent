import { expect, test, type Page, type Route } from '@playwright/test';

const screenLease = (
  overrides: {
    fencingEpoch?: number;
    view?: Partial<{
      available: boolean;
      activeCount: number;
      heldBySession: boolean;
    }>;
    control?: Partial<{
      available: boolean;
      state: 'idle' | 'active' | 'revoked' | 'expired' | 'uncertain';
      heldBySession: boolean;
      holderSessionId: string | null;
      holderDotId: string | null;
      expiresAt: number | null;
      fenceReason: string | null;
    }>;
  } = {},
) => ({
  version: 1,
  resourceId: 'synthetic',
  fencingEpoch: overrides.fencingEpoch ?? 0,
  view: {
    available: false,
    activeCount: 0,
    heldBySession: false,
    ...overrides.view,
  },
  control: {
    available: false,
    state: 'idle',
    heldBySession: false,
    holderSessionId: null,
    holderDotId: null,
    expiresAt: null,
    fenceReason: null,
    ...overrides.control,
  },
});

const response = (
  sessionId: string,
  expiresAt = Date.now() + 60000,
  lease = screenLease(),
) => ({
  version: 1,
  computer: {
    version: 1,
    resource: {
      id: 'synthetic',
      kind: 'local-device',
      state: 'online',
      revision: 1,
      capabilities: {
        observe: 'supported',
        act: 'supported',
        view: 'unsupported',
        control: 'unsupported',
      },
    },
    binding: { sessionId, dotId: 'dot', resourceId: 'synthetic' },
    screenLease: lease,
  },
  authorization: {
    state: 'active',
    observe: true,
    act: false,
    images: false,
    expiresAt,
  },
  screenLease: lease,
});
async function open(page: Page) {
  await page.goto('/tests/e2e/computer-read-harness.html');
  await page.getByRole('button', { name: '跨设备接续' }).click();
  await page.getByRole('button', { name: '查看电脑状态' }).click();
  await expect(
    page.getByRole('region', { name: '当前会话电脑状态' }),
  ).toBeVisible();
}
async function target(page: Page, id: string) {
  await page.evaluate(
    (value) =>
      (
        window as unknown as { setComputerTarget: (v: string) => void }
      ).setComputerTarget(value),
    id,
  );
}

for (const width of [320, 360, 390, 430, 768]) {
  for (const theme of ['light', 'dark']) {
    test(`read-only computer sheet at ${width}px ${theme}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 844 });
      const calls: string[] = [];
      let mode = 'absent';
      await page.route('**/api/**', async (route) => {
        const path = new URL(route.request().url()).pathname;
        if (!path.startsWith('/api/')) return route.continue();
        if (path.endsWith('/computer')) {
          calls.push(route.request().method());
          if (mode === 'denied')
            return route.fulfill({ status: 404, json: {} });
          if (mode === 'bad-binding')
            return route.fulfill({
              json: {
                ...response('session-a'),
                computer: {
                  ...response('session-a').computer,
                  binding: {
                    ...response('session-a').computer.binding,
                    resourceId: 'other',
                  },
                },
              },
            });
          if (mode === 'malformed')
            return route.fulfill({
              json: {
                ...response('session-a'),
                authorization: {
                  ...response('session-a').authorization,
                  act: 'true',
                },
              },
            });
          if (mode === 'expired')
            return route.fulfill({
              json: response('session-a', Date.now() - 1),
            });
          if (mode === 'soon')
            return route.fulfill({
              json: response('session-a', Date.now() + 1200),
            });
          return route.fulfill({
            json:
              mode === 'absent'
                ? {
                    version: 1,
                    computer: null,
                    authorization: null,
                    screenLease: null,
                  }
                : response('session-a'),
          });
        }
        return route.fulfill({
          json: {
            supported: false,
            approvals: [],
            servers: [],
            consents: [],
            devices: [],
          },
        });
      });
      await page.goto('/tests/e2e/computer-read-harness.html');
      if (theme === 'dark')
        await page.evaluate(() =>
          document.documentElement.classList.add('dark'),
        );
      await page.getByRole('button', { name: '跨设备接续' }).click();
      expect(calls).toEqual([]);
      await page.getByRole('button', { name: '查看电脑状态' }).click();
      const panel = page.getByRole('region', { name: '当前会话电脑状态' });
      await expect(panel).toContainText('当前会话没有可显示的电脑资源');
      const refresh = panel.getByRole('button', { name: '刷新状态' });
      const bounds = await refresh.boundingBox();
      expect(bounds!.height).toBeGreaterThanOrEqual(44);
      mode = 'active';
      await refresh.click();
      await expect(panel).toContainText('本机设备 · 在线');
      await expect(panel).toContainText('当前授权：观察');
      await expect(panel).toContainText('逐次审批');
      await expect(panel).toContainText('屏幕查看 不支持');
      await expect(panel).toContainText('远程控制 不支持');
      await expect(panel).toContainText('活跃查看 0（仅查看不授予控制权）');
      await expect(panel).toContainText(
        '控制租约：不可用；状态 空闲；隔离代次 #0',
      );
      const panelBox = await panel.boundingBox();
      expect(panelBox!.x).toBeGreaterThanOrEqual(0);
      expect(panelBox!.x + panelBox!.width).toBeLessThanOrEqual(width + 1);
      await page.screenshot({
        path: test.info().outputPath('synthetic-active.png'),
        animations: 'disabled',
      });
      mode = 'soon';
      const soonResponse = page.waitForResponse(async (result) => {
        if (
          !new URL(result.url()).pathname.endsWith('/computer') ||
          result.request().method() !== 'GET' ||
          !result.ok()
        )
          return false;
        const value = (await result.json()) as {
          authorization?: { expiresAt: number };
        };
        return (
          !!value.authorization &&
          value.authorization.expiresAt - Date.now() < 2000
        );
      });
      await refresh.click();
      const soon = (await (await soonResponse).json()) as {
        authorization: { expiresAt: number };
      };
      expect(soon.authorization.expiresAt - Date.now()).toBeLessThan(2000);
      await expect(panel).toContainText('当前没有有效的电脑授权', {
        timeout: 8000,
      });
      mode = 'expired';
      await refresh.click();
      await expect(panel).toContainText('当前没有有效的电脑授权');
      mode = 'malformed';
      await refresh.click();
      await expect(panel).toContainText('暂时无法读取');
      mode = 'bad-binding';
      await refresh.click();
      await expect(panel).toContainText('暂时无法读取');
      mode = 'denied';
      await refresh.click();
      await expect(panel).toContainText('暂时无法读取');
      await expect(panel).not.toContainText('本机设备 · 在线');
      expect(calls.length).toBeGreaterThanOrEqual(5);
      expect(calls.every((method) => method === 'GET')).toBe(true);
      const close = page.getByRole('button', { name: '关闭电脑状态' });
      const closeBox = await close.boundingBox();
      expect(closeBox!.width).toBeGreaterThanOrEqual(44);
      expect(closeBox!.height).toBeGreaterThanOrEqual(44);
      await close.tap();
      await expect(panel).toHaveCount(0);
      await expect(
        page.getByRole('button', { name: '查看电脑状态' }),
      ).toBeVisible();
    });
  }
}

test('a delayed response cannot reveal the previous session or account', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let held: Route | undefined;
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (!path.startsWith('/api/')) return route.continue();
    if (path.endsWith('/sessions/session-a/computer') && !held) {
      held = route;
      return;
    }
    if (path.endsWith('/computer'))
      return route.fulfill({
        json: { version: 1, computer: null, authorization: null },
      });
    return route.fulfill({
      json: {
        supported: false,
        approvals: [],
        servers: [],
        consents: [],
        devices: [],
      },
    });
  });
  await open(page);
  await expect.poll(() => Boolean(held)).toBe(true);
  await target(page, 'session-b');
  await page.getByRole('button', { name: '查看电脑状态' }).click();
  const panel = page.getByRole('region', { name: '当前会话电脑状态' });
  await expect(panel).toContainText('当前会话没有可显示的电脑资源');
  await held!.fulfill({ json: response('session-a') }).catch(() => {});
  await expect(panel).not.toContainText('本机设备 · 在线');
  await page.evaluate(() =>
    (
      window as unknown as { setComputerOwner: (v: string) => void }
    ).setComputerOwner('owner-b'),
  );
  await page.getByRole('button', { name: '查看电脑状态' }).click();
  await expect(panel).toContainText('当前会话没有可显示的电脑资源');
  await target(page, '');
  await expect(panel).toHaveCount(0);
});

test('a delayed response cannot cross an account switch in the same session', async ({
  page,
}) => {
  let held: Route | undefined;
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (!path.startsWith('/api/')) return route.continue();
    if (path.endsWith('/computer') && !held) {
      held = route;
      return;
    }
    if (path.endsWith('/computer'))
      return route.fulfill({
        json: { version: 1, computer: null, authorization: null },
      });
    return route.fulfill({
      json: {
        supported: false,
        approvals: [],
        servers: [],
        consents: [],
        devices: [],
      },
    });
  });
  await open(page);
  await expect.poll(() => Boolean(held)).toBe(true);
  await page.evaluate(() =>
    (
      window as unknown as { setComputerOwner: (v: string) => void }
    ).setComputerOwner('owner-b'),
  );
  await page.getByRole('button', { name: '查看电脑状态' }).click();
  const panel = page.getByRole('region', { name: '当前会话电脑状态' });
  await expect(panel).toContainText('当前会话没有可显示的电脑资源');
  await held!.fulfill({ json: response('session-a') }).catch(() => {});
  await expect(panel).not.toContainText('本机设备 · 在线');
});

test('screenLease renders view active count, control state, and fencingEpoch strictly read-only', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let mode: 'view-only' | 'other-control' | 'uncertain' | 'malformed-lease' =
    'view-only';
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (!path.startsWith('/api/')) return route.continue();
    if (path.endsWith('/computer')) {
      if (mode === 'view-only') {
        return route.fulfill({
          json: response(
            'session-a',
            Date.now() + 60000,
            screenLease({
              fencingEpoch: 3,
              view: { available: true, activeCount: 2, heldBySession: true },
              control: { available: true, state: 'idle', heldBySession: false },
            }),
          ),
        });
      }
      if (mode === 'other-control') {
        return route.fulfill({
          json: response(
            'session-a',
            Date.now() + 60000,
            screenLease({
              fencingEpoch: 4,
              view: { available: true, activeCount: 1, heldBySession: false },
              control: {
                available: true,
                state: 'active',
                heldBySession: false,
                holderSessionId: 'session-other',
                holderDotId: 'dot-other',
                expiresAt: Date.now() + 60000,
                fenceReason: null,
              },
            }),
          ),
        });
      }
      if (mode === 'uncertain') {
        return route.fulfill({
          json: response(
            'session-a',
            Date.now() + 60000,
            screenLease({
              fencingEpoch: 5,
              view: { available: false, activeCount: 0, heldBySession: false },
              control: {
                available: false,
                state: 'uncertain',
                heldBySession: false,
                fenceReason: 'session_delete',
              },
            }),
          ),
        });
      }
      return route.fulfill({
        json: {
          ...response('session-a'),
          screenLease: {
            ...screenLease(),
            fencingEpoch: -1,
          },
        },
      });
    }
    return route.fulfill({
      json: {
        supported: false,
        approvals: [],
        servers: [],
        consents: [],
        devices: [],
      },
    });
  });

  await open(page);
  const panel = page.getByRole('region', { name: '当前会话电脑状态' });
  const refresh = panel.getByRole('button', { name: '刷新状态' });

  await expect(panel).toContainText(
    '屏幕查看租约：可用；活跃查看 2（当前会话持有，仅查看不授予控制权）',
  );
  await expect(panel).toContainText('控制租约：可用；状态 空闲；隔离代次 #3');
  await expect(panel.getByRole('button')).toHaveCount(1);

  mode = 'other-control';
  await refresh.click();
  await expect(panel).toContainText('活跃查看 1（仅查看不授予控制权）');
  await expect(panel).toContainText(
    '控制租约：可用；状态 已占用（其他会话持有）；隔离代次 #4',
  );
  await expect(panel.getByRole('button')).toHaveCount(1);

  mode = 'uncertain';
  await refresh.click();
  await expect(panel).toContainText(
    '控制租约：不可用；状态 状态不确定；隔离代次 #5',
  );
  await expect(panel).toContainText('原因：session_delete');

  mode = 'malformed-lease';
  await refresh.click();
  await expect(panel).toContainText('暂时无法读取');
});
