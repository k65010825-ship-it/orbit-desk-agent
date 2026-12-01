// Real isolated HTTP/SQLite fixture; no real model call or physical device assertion.
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import Database from 'better-sqlite3';
import { expect, test } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

const VIEWPORTS = [320, 360, 390, 430, 768] as const;
const THEMES = ['light', 'dark'] as const;

test('mobile C1-C3 surfaces fit 320-768px in light and dark themes with >=44px controls and focus restoration', async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const f = await botHandoffHttpFixture();
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    const longBotName =
      '超长中文名称的测试智能体用于验证三百二十像素窄屏截断与表单不溢出';
    const longGroupName =
      '超长中文名称协作群聊用于验证移动端菜单设置与详情弹层边界';
    const createdDot = await f.json<{ profile: { id: string } }>(
      await f.call('/api/agent-profiles/quick-create', 'POST', {
        request_id: randomUUID(),
        name: longBotName,
        avatar_shape: 'clover',
        avatar_color: '#1456f0',
      }),
    );
    const createdGroup = await f.json<{ receipt: { group_id: string } }>(
      await f.call('/api/bot-groups', 'POST', {
        name: longGroupName,
        bot_profile_ids: [createdDot.profile.id],
      }),
    );
    const groupId = createdGroup.receipt.group_id;
    await f.json(
      await f.call(`/api/bot-groups/${groupId}/messages`, 'POST', {
        content: '用于验证移动端消息详情与群聊设置的长文本内容。',
        mentions: [],
        dispatch: false,
      }),
    );

    const entry = await f.json<{
      destination: { workspace_jid: string; folder: string };
    }>(
      await f.call(`/api/agent-profiles/${createdDot.profile.id}/chat-entry`),
    );
    const db = new Database(path.join(f.root, 'data/db/messages.db'));
    try {
      const insert = db.prepare(
        'INSERT INTO messages(id,chat_jid,sender,sender_name,content,timestamp,is_from_me,token_usage) VALUES (?,?,?,?,?,?,?,?)',
      );
      const baseTime = Date.now() - 60_000;
      for (let i = 0; i < 35; i++) {
        insert.run(
          randomUUID(),
          entry.destination.workspace_jid,
          'fixture-bot',
          longBotName,
          `历史消息 ${i}：用于验证移动端滚动与回到底部按钮。`,
          new Date(baseTime + i * 1000).toISOString(),
          1,
          null,
        );
      }
      insert.run(
        randomUUID(),
        entry.destination.workspace_jid,
        'fixture-user',
        'fixture',
        '用于验证私聊消息菜单触控目标和详情页的用户消息。',
        new Date(baseTime + 36_000).toISOString(),
        0,
        null,
      );
      insert.run(
        randomUUID(),
        entry.destination.workspace_jid,
        'fixture-bot',
        longBotName,
        '用于验证私聊回复详情和 Token 展示的助手消息。',
        new Date(baseTime + 37_000).toISOString(),
        1,
        JSON.stringify({
          inputTokens: 120,
          outputTokens: 45,
          totalTokens: 165,
          durationMs: 850,
        }),
      );
    } finally {
      db.close();
    }

    // Seed extra Dots so /inbox has scrollable rows on mobile opt-in builds.
    for (let i = 1; i <= 12; i++) {
      await f.json(
        await f.call('/api/agent-profiles/quick-create', 'POST', {
          request_id: randomUUID(),
          name: `列表测试 Dot ${String(i).padStart(2, '0')}`,
          avatar_shape: 'star',
          avatar_color: '#10b981',
        }),
      );
    }

    for (const width of VIEWPORTS) {
      for (const theme of THEMES) {
        const context = await browser.newContext({
          viewport: { width, height: 740 },
          colorScheme: theme,
          isMobile: width < 768,
          hasTouch: width < 768,
        });
        try {
          await context.addInitScript((mode) => {
            window.localStorage.setItem('miniclaw-theme', mode);
          }, theme);
          expect(
            (
              await context.request.post(f.origin + '/api/auth/login', {
                data: f.credentials,
              })
            ).status(),
          ).toBe(200);
          const page = await context.newPage();
          const pageErrors: string[] = [];
          page.on('pageerror', (error) => pageErrors.push(error.message));

          // 1. Group conversation + GroupSettingsSheet + MessageDetailsSheet + PocketPanel
          await page.goto(f.origin + '/bot-groups/' + groupId);
          await expect(
            page.getByLabel('群聊消息', { exact: true }),
          ).toBeVisible();
          if (theme === 'dark') {
            await expect
              .poll(() =>
                page.evaluate(() =>
                  document.documentElement.classList.contains('dark'),
                ),
              )
              .toBe(true);
          }
          expect(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth,
            ),
          ).toBe(true);
          await expect(
            page.getByRole('navigation', { name: '主要导航', exact: true }),
          ).toHaveCount(0);

          const groupMenu = page
            .getByRole('button', { name: '消息菜单', exact: true })
            .last();
          const groupMenuBox = (await groupMenu.boundingBox())!;
          expect(groupMenuBox.width).toBeGreaterThanOrEqual(44);
          expect(groupMenuBox.height).toBeGreaterThanOrEqual(44);
          await groupMenu.click();
          await page
            .getByRole('menuitem', { name: '消息详情', exact: true })
            .click();
          const detailsDialog = page.getByRole('dialog', {
            name: '消息详情',
            exact: true,
          });
          await expect(detailsDialog).toBeVisible();
          await expect
            .poll(async () => {
              const box = await detailsDialog.boundingBox();
              return box && box.x >= 0 && box.x + box.width <= width + 1;
            })
            .toBe(true);
          await page.keyboard.press('Escape');
          await expect(detailsDialog).toHaveCount(0);
          await expect(groupMenu).toBeFocused();

          const settingsButton = page.getByRole('button', {
            name: '群聊设置',
            exact: true,
          });
          await settingsButton.click();
          const groupSettings = page.getByRole('dialog', {
            name: '群聊设置',
            exact: true,
          });
          await expect(groupSettings).toBeVisible();
          expect(
            await groupSettings.evaluate(
              (el) => el.scrollWidth <= el.clientWidth + 1,
            ),
          ).toBe(true);
          const closeGroupSettings = groupSettings.getByRole('button', {
            name: '关闭群聊设置',
            exact: true,
          });
          const closeBox = (await closeGroupSettings.boundingBox())!;
          expect(closeBox.width).toBeGreaterThanOrEqual(44);
          expect(closeBox.height).toBeGreaterThanOrEqual(44);
          const membersSummary = groupSettings.getByText('成员与范围', {
            exact: true,
          });
          expect((await membersSummary.boundingBox())!.height).toBeGreaterThanOrEqual(
            44,
          );

          if (width < 768) {
            const renameInput = groupSettings.getByLabel('新群聊名称', {
              exact: true,
            });
            await renameInput.scrollIntoViewIfNeeded();
            await renameInput.focus();
            await page.evaluate(() => {
              Object.defineProperty(visualViewport!, 'height', {
                configurable: true,
                value: innerHeight - 280,
              });
              visualViewport!.dispatchEvent(new Event('resize'));
            });
            await expect
              .poll(async () => {
                const box = await groupSettings.boundingBox();
                return Math.round(box!.y + box!.height);
              })
              .toBeLessThanOrEqual(740 - 280 + 1);
            await expect(closeGroupSettings).toBeInViewport();
            await page.evaluate(() => {
              delete (visualViewport as unknown as Record<string, unknown>)
                .height;
              visualViewport!.dispatchEvent(new Event('resize'));
            });
          }
          await closeGroupSettings.click();
          await expect(groupSettings).toHaveCount(0);
          await expect(settingsButton).toBeFocused();

          // Pocket continuity sheet
          const pocketBtn = page.getByRole('button', {
            name: '跨设备接续',
            exact: true,
          });
          await pocketBtn.click();
          const pocketDialog = page.getByRole('dialog', {
            name: '跨设备接续',
            exact: true,
          });
          await expect(pocketDialog).toBeVisible();
          expect(
            await pocketDialog.evaluate(
              (el) => el.scrollWidth <= el.clientWidth + 1,
            ),
          ).toBe(true);
          await page.keyboard.press('Escape');
          await expect(pocketDialog).toHaveCount(0);
          await expect(pocketBtn).toBeFocused();

          // 2. Direct conversation + MessageContextMenu >=44px + CreateBotGroupForm
          await page.goto(
            f.origin +
              `/chat/${encodeURIComponent(entry.destination.folder)}?bot=${encodeURIComponent(createdDot.profile.id)}`,
          );
          await expect(page.getByPlaceholder('输入消息...')).toBeVisible();
          expect(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth,
            ),
          ).toBe(true);
          await expect(
            page.getByRole('navigation', { name: '主要导航', exact: true }),
          ).toHaveCount(0);

          const directTimeline = page.locator(
            '[data-conversation-timeline]:visible',
          );
          await expect
            .poll(() =>
              directTimeline.evaluate(
                (el) => el.scrollHeight - el.clientHeight > 100 && el.scrollTop > 50,
              ),
            )
            .toBe(true);
          const scrollBottomBtn = page.getByRole('button', {
            name: '回到底部',
            exact: true,
          });
          await expect(async () => {
            await directTimeline.evaluate((el) => {
              el.scrollTop = 0;
            });
            await expect(scrollBottomBtn).toBeVisible({ timeout: 500 });
          }).toPass({ timeout: 5000 });
          const scrollBottomBox = (await scrollBottomBtn.boundingBox())!;
          const dockBox = (await page
            .locator('[data-composer-dock]')
            .boundingBox())!;
          expect(scrollBottomBox.y + scrollBottomBox.height).toBeLessThanOrEqual(
            dockBox.y + 1,
          );
          if (width < 768) {
            expect(scrollBottomBox.width).toBeGreaterThanOrEqual(44);
            expect(scrollBottomBox.height).toBeGreaterThanOrEqual(44);
          }
          await scrollBottomBtn.click();
          await expect
            .poll(() =>
              directTimeline.evaluate(
                (el) => el.scrollHeight - el.scrollTop - el.clientHeight,
              ),
            )
            .toBeLessThan(2);

          const summaryBox = (await page
            .locator('.chat-technical-summary > summary')
            .boundingBox())!;
          expect(summaryBox.height).toBeLessThanOrEqual(24);

          const directMenuBtn = page
            .getByRole('button', { name: '消息菜单', exact: true })
            .last();
          await directMenuBtn.click();
          for (const itemLabel of [
            '消息详情',
            '复制文本',
            '复制 Markdown',
            '删除消息',
          ]) {
            const btn = page.getByRole('button', {
              name: itemLabel,
              exact: true,
            });
            await expect(btn).toBeVisible();
            await expect
              .poll(async () => (await btn.boundingBox())?.height ?? 0)
              .toBeGreaterThanOrEqual(44);
            const box = (await btn.boundingBox())!;
            expect(box.height).toBeGreaterThanOrEqual(44);
            expect(box.x).toBeGreaterThanOrEqual(0);
            expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
          }
          await page.getByRole('button', { name: '消息详情', exact: true }).click();
          await expect(detailsDialog).toBeVisible();
          await page.keyboard.press('Escape');
          await expect(detailsDialog).toHaveCount(0);
          await expect(directMenuBtn).toBeFocused();

          // CreateBotGroupForm reachability inside QuickBotDialog
          if (width < 768) {
            await page
              .getByRole('button', { name: '新建 Dot', exact: true })
              .click();
          } else {
            await page
              .locator('[data-primary-rail]')
              .getByRole('button', { name: '新建 Dot', exact: true })
              .click();
          }
          const navDialog = page.locator('[data-conversation-navigation]');
          await expect(navDialog).toBeVisible();
          await navDialog
            .getByRole('button', { name: '新建群聊', exact: true })
            .click();
          const groupForm = navDialog.getByRole('form', {
            name: '新建群聊',
            exact: true,
          });
          await expect(groupForm).toBeVisible();
          expect(
            await navDialog.evaluate(
              (el) => el.scrollWidth <= el.clientWidth + 1,
            ),
          ).toBe(true);
          if (width < 768) {
            await page.evaluate(() => {
              Object.defineProperty(visualViewport!, 'height', {
                configurable: true,
                value: innerHeight - 280,
              });
              visualViewport!.dispatchEvent(new Event('resize'));
            });
            const createSubmit = groupForm.getByRole('button', {
              name: '创建群聊',
              exact: true,
            });
            await createSubmit.scrollIntoViewIfNeeded();
            await expect(createSubmit).toBeInViewport();
            await page.evaluate(() => {
              delete (visualViewport as unknown as Record<string, unknown>)
                .height;
              visualViewport!.dispatchEvent(new Event('resize'));
            });
          }
          await page.keyboard.press('Escape');
          await expect(navDialog).toHaveCount(0);

          // 3. Opt-in mobile inbox scroll & selection retention on real route
          if (process.env.VITE_RAKAZO_SHELL === 'true' && width < 768) {
            await page.goto(f.origin + '/inbox');
            const inbox = page.getByRole('region', { name: '会话列表' });
            await expect(inbox).toBeVisible();
            await expect(
              page.getByText('已连接服务端', { exact: true }),
            ).toHaveCount(0);
            await page.getByRole('button', { name: '设置', exact: true }).click();
            const settingsDialog = page.getByRole('dialog', {
              name: '设置',
              exact: true,
            });
            await expect(
              settingsDialog.getByText('已连接服务端', { exact: true }),
            ).toBeVisible();
            await settingsDialog
              .getByRole('button', { name: /跨设备接续/ })
              .click();
            const settingsPocket = page.getByRole('dialog', {
              name: '跨设备接续',
              exact: true,
            });
            await expect(settingsPocket).toBeVisible();
            await page.keyboard.press('Escape');
            await expect(settingsPocket).toHaveCount(0);
            const scroller = inbox.locator('[data-mobile-inbox-scroll]');
            await expect
              .poll(() => scroller.evaluate((el) => el.scrollHeight > el.clientHeight))
              .toBe(true);
            const targetRow = inbox
              .getByRole('button', { name: /^列表测试 Dot / })
              .last();
            await targetRow.scrollIntoViewIfNeeded();
            await scroller.evaluate(
              () => new Promise((resolve) => requestAnimationFrame(resolve)),
            );
            const savedScroll = await scroller.evaluate((el) => el.scrollTop);
            expect(savedScroll).toBeGreaterThan(0);
            await targetRow.click();
            await expect(page).toHaveURL(/\/chat\//);
            await page.goBack();
            await expect(inbox).toBeVisible();
            await expect(targetRow).toHaveAttribute('aria-current', 'true');
            await expect
              .poll(() => scroller.evaluate((el) => el.scrollTop))
              .toBe(savedScroll);
            await targetRow.click();
            await expect(page).toHaveURL(/\/chat\//);
            await page.getByRole('button', { name: 'Dot 和对话' }).click();
            await expect(inbox).toBeVisible();
            await expect(targetRow).toHaveAttribute('aria-current', 'true');
            await expect
              .poll(() => scroller.evaluate((el) => el.scrollTop))
              .toBe(savedScroll);
          }

          expect(pageErrors).toEqual([]);
        } finally {
          await context.close();
        }
      }
    }
  } finally {
    await f.dispose();
  }
});
