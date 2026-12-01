// Actual HTTP/SQLite + Node Durable; provider and account are disposable fixtures.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import Database from 'better-sqlite3';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

test('approval stays reachable above the composer across viewports and approves once', async ({
  browser,
}) => {
  test.setTimeout(240000);
  const f = await botHandoffHttpFixture(undefined, {
    COLLABORATION_THREADS_V1: 'true',
  });
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    const artifactContent = 'Synthetic approval fixture artifact\n'.repeat(30);
    f.setModel((body) => {
      const user = JSON.stringify(
        body.messages.filter((m) => m.role === 'user'),
      );
      if (user.includes('Unique child for approval layout'))
        return { text: 'Synthetic child complete' };
      const tools = body.messages.filter((m) => m.role === 'tool').length;
      if (tools < 2)
        return {
          tool: {
            name: 'spawn_agent',
            arguments: {
              task: `Unique child for approval layout ${tools}`,

              context: { mode: 'none' },
            },
          },
        };
      if (tools === 2)
        return {
          tool: {
            name: 'create_approved_artifact',
            arguments: { content: artifactContent },
          },
        };
      return { text: 'Synthetic approval completed' };
    });
    const groups = (await f.json<any>(await f.call('/api/groups'))).groups;
    const jid = Object.keys(groups).find((key) => key.startsWith('web:'))!;
    const session = (
      await f.json<any>(
        await f.call(
          `/api/groups/${encodeURIComponent(jid)}/sessions`,
          'POST',
          { name: 'Approval layout fixture' },
        ),
      )
    ).session.id;
    const db = new Database(path.join(f.root, 'data/db/messages.db'));
    try {
      const insert = db.prepare(
        'INSERT INTO messages(id,chat_jid,sender,sender_name,content,timestamp,is_from_me) VALUES (?,?,?,?,?,?,1)',
      );
      for (let i = 0; i < 30; i++)
        insert.run(
          randomUUID(),
          `${jid}#agent:${session}`,
          'fixture',
          'fixture',
          `Synthetic historical message ${i}`,
          new Date(Date.now() - (30 - i) * 1000).toISOString(),
        );
    } finally {
      db.close();
    }
    await f.json(
      await f.call('/api/messages', 'POST', {
        chatJid: jid,
        agentId: session,
        requestId: randomUUID(),
        content: 'Prepare one approval fixture',
        followUpBehavior: 'queue',
      }),
    );
    const route = `${f.origin}/chat/${groups[jid].folder}?agent=${encodeURIComponent(session)}`;
    await expect
      .poll(
        async () =>
          (
            await f.json<any>(
              await f.call(
                `/api/groups/${encodeURIComponent(jid)}/sessions/${encodeURIComponent(session)}/collaboration`,
              ),
            )
          ).tree?.notices?.filter(
            (notice: { kind: string }) => notice.kind === 'FINAL',
          ).length ?? 0,
        { timeout: 60000 },
      )
      .toBe(2);
    for (const width of [320, 390, 430, 768, 1440])
      for (const theme of ['light', 'dark'] as const) {
        const context = await browser.newContext({
          viewport: { width, height: width === 320 ? 600 : 844 },
          colorScheme: theme,
          hasTouch: width === 320,
        });
        try {
          expect(
            (
              await context.request.post(f.origin + '/api/auth/login', {
                data: f.credentials,
              })
            ).status(),
          ).toBe(200);
          const page = await context.newPage();
          const submissions: string[] = [];
          page.on('request', (r) => {
            if (
              r.method() === 'POST' &&
              new URL(r.url()).pathname.startsWith('/api/')
            )
              submissions.push(new URL(r.url()).pathname);
          });
          await page.goto(route);
          const approval = page.getByRole('button', {
            name: '批准此产物',
            exact: true,
          });
          await expect(approval).toBeVisible({ timeout: 60000 });
          await expect(
            page.getByRole('region', { name: '子对话' }),
          ).toBeVisible();
          await expect(
            page.getByRole('button', { name: /子对话 [12]/ }),
          ).toHaveCount(2);
          const baseline = f.requests.length;
          for (const keyboard of width === 320 ? [0, 180, 260] : [0, 260]) {
            if (keyboard)
              await page.evaluate((height) => {
                Object.defineProperty(visualViewport!, 'height', {
                  configurable: true,
                  value: innerHeight - height,
                });
                visualViewport!.dispatchEvent(new Event('resize'));
              }, keyboard);
            const editor = page.getByPlaceholder('输入消息...');
            await editor.fill('');
            const dock = page.locator('[data-composer-dock]');
            await expect
              .poll(() =>
                editor.evaluate((e) => e.getBoundingClientRect().height),
              )
              .toBeLessThanOrEqual(30);
            const collapsedHeight = (await dock.boundingBox())!.height;
            const draft =
              'Draft line 1\nDraft line 2\nDraft line 3\nDraft line 4\nDraft line 5\nDraft line 6';
            await editor.fill(draft);
            await expect(editor).toHaveValue(draft);
            await expect
              .poll(async () => (await dock.boundingBox())!.height)
              .toBeGreaterThan(collapsedHeight);
            const expandedHeight = (await dock.boundingBox())!.height;
            if (width === 320 && keyboard === 260) {
              await expect
                .poll(() =>
                  editor.evaluate((e) => getComputedStyle(e).overflowY),
                )
                .toBe('auto');
              await editor.press('End');
              await page.keyboard.insertText('!');
              await expect(editor).toHaveValue(draft + '!');
              await expect
                .poll(() =>
                  editor.evaluate((e) => (e as HTMLTextAreaElement).scrollTop),
                )
                .toBeGreaterThan(0);
            }
            if (width === 320) {
              const strip = page.getByLabel('服务端待执行输入').locator('..');
              if (keyboard) {
                await expect
                  .poll(async () => (await strip.boundingBox())!.height)
                  .toBeLessThanOrEqual(44);
                const stop = strip.getByRole('button', {
                  name: '中止当前执行',
                  exact: true,
                });
                await stop.scrollIntoViewIfNeeded();
                await expect(stop).toBeVisible();
                const tools = strip.getByText('本会话的外部工具', {
                  exact: true,
                });
                await tools.scrollIntoViewIfNeeded();
                await expect
                  .poll(() =>
                    tools.evaluate((e) => {
                      const r = e.getBoundingClientRect(),
                        hit = document.elementFromPoint(
                          r.x + r.width / 2,
                          r.y + r.height / 2,
                        );
                      return !!hit && (hit === e || e.contains(hit));
                    }),
                  )
                  .toBe(true);
              }
              const timeline = page.locator(
                '[data-conversation-timeline]:visible',
              );
              await expect
                .poll(async () => (await timeline.boundingBox())!.height)
                .toBeGreaterThanOrEqual(64);
              await expect
                .poll(() =>
                  timeline.evaluate((e) => {
                    const history = e.getBoundingClientRect(),
                      canvas = e
                        .closest('[data-conversation-canvas]')!
                        .getBoundingClientRect();
                    const accessories =
                      canvas &&
                      e
                        .closest('[data-conversation-canvas]')!
                        .querySelector('.conversation-accessories')!
                        .getBoundingClientRect();
                    return (
                      history.top >= canvas.top - 1 &&
                      history.bottom <= accessories.top + 1 &&
                      history.bottom <=
                        visualViewport!.height + visualViewport!.offsetTop + 1
                    );
                  }),
                )
                .toBe(true);
              if (keyboard === 0) {
                await editor.fill('One line');
                await expect
                  .poll(async () => (await dock.boundingBox())!.height)
                  .toBeLessThan(expandedHeight);
                await expect
                  .poll(() =>
                    timeline.evaluate(
                      (e) => e.scrollHeight - e.scrollTop - e.clientHeight,
                    ),
                  )
                  .toBeLessThan(1);
                await timeline.hover();
                await page.mouse.wheel(0, -1);
                await expect
                  .poll(() =>
                    timeline.evaluate((e) => {
                      const gap = e.scrollHeight - e.scrollTop - e.clientHeight;
                      return gap > 0 && gap < 10;
                    }),
                  )
                  .toBe(true);
                await editor.fill(draft);
                await expect
                  .poll(async () => (await dock.boundingBox())!.height)
                  .toBeGreaterThan(expandedHeight - 2);
                await page.evaluate(
                  () =>
                    new Promise<void>((resolve) =>
                      requestAnimationFrame(() =>
                        requestAnimationFrame(() => resolve()),
                      ),
                    ),
                );
                await expect
                  .poll(() =>
                    timeline.evaluate(
                      (e) => e.scrollHeight - e.scrollTop - e.clientHeight,
                    ),
                  )
                  .toBeGreaterThan(0);
                // A small downward gesture is not a return to the bottom.
                await page.mouse.wheel(0, 1);
                await expect(
                  page.getByTitle('回到底部', { exact: true }),
                ).toBeVisible();
                await editor.fill('One line');
                await expect
                  .poll(async () => (await dock.boundingBox())!.height)
                  .toBeLessThan(expandedHeight);
                await editor.fill(draft);
                await expect
                  .poll(async () => (await dock.boundingBox())!.height)
                  .toBeGreaterThan(expandedHeight - 2);
                await page.evaluate(
                  () =>
                    new Promise<void>((resolve) =>
                      requestAnimationFrame(() =>
                        requestAnimationFrame(() => resolve()),
                      ),
                    ),
                );
                await expect(
                  page.getByTitle('回到底部', { exact: true }),
                ).toBeVisible();
                await expect
                  .poll(() =>
                    timeline.evaluate(
                      (e) => e.scrollHeight - e.scrollTop - e.clientHeight,
                    ),
                  )
                  .toBeGreaterThan(0);
                await page.mouse.wheel(0, 10000);
                await expect
                  .poll(() =>
                    timeline.evaluate(
                      (e) => e.scrollHeight - e.scrollTop - e.clientHeight,
                    ),
                  )
                  .toBeLessThan(1);
                await expect(
                  page.getByTitle('回到底部', { exact: true }),
                ).toHaveCount(0);
                await page.getByTitle('回到顶部', { exact: true }).click();
                await expect
                  .poll(() => timeline.evaluate((e) => e.scrollTop))
                  .toBeLessThan(10);
                await page.getByTitle('回到底部', { exact: true }).click();
                await expect
                  .poll(() =>
                    timeline.evaluate(
                      (e) => e.scrollHeight - e.scrollTop - e.clientHeight,
                    ),
                  )
                  .toBeLessThan(10);
              }
              await expect
                .poll(() => timeline.evaluate((e) => e.scrollTop))
                .toBeGreaterThan(300);
              const from = await timeline.evaluate((e) => e.scrollTop);
              await timeline.hover();
              await page.mouse.wheel(0, -(from - 200));
              await expect
                .poll(async () => {
                  const top = await timeline.evaluate((e) => e.scrollTop);
                  return top >= 100 && top <= 300;
                })
                .toBe(true);
              // Retain the original fixture's 200px position check after real reader input.
              await timeline.evaluate((e) => {
                e.scrollTop = 200;
              });
              await expect
                .poll(() => timeline.evaluate((e) => e.scrollTop))
                .toBe(200);
              await expect
                .poll(() =>
                  timeline.evaluate((e) => {
                    const box = e.getBoundingClientRect();
                    return [...e.querySelectorAll('p')].some(
                      (p) =>
                        p.textContent?.startsWith(
                          'Synthetic historical message ',
                        ) &&
                        p.getBoundingClientRect().bottom > box.top &&
                        p.getBoundingClientRect().top < box.bottom,
                    );
                  }),
                )
                .toBe(true);
              // Resizing the Composer while reading must not pull the user back to the bottom.
              const expanded = (await dock.boundingBox())!.height;
              await editor.fill('Reader draft');
              await expect
                .poll(async () => (await dock.boundingBox())!.height)
                .toBeLessThan(expanded);
              await editor.fill(draft);
              await expect
                .poll(async () => (await dock.boundingBox())!.height)
                .toBeGreaterThan(expanded - 2);
              await page.evaluate(
                () =>
                  new Promise<void>((resolve) =>
                    requestAnimationFrame(() =>
                      requestAnimationFrame(() => resolve()),
                    ),
                  ),
              );
              await expect
                .poll(() => timeline.evaluate((e) => e.scrollTop))
                .toBeLessThan(800);
              const firstVisible = await timeline.evaluate((e) => {
                const box = e.getBoundingClientRect();
                return [...e.querySelectorAll('p')].find(
                  (p) =>
                    p.textContent?.startsWith(
                      'Synthetic historical message ',
                    ) &&
                    p.getBoundingClientRect().bottom > box.top &&
                    p.getBoundingClientRect().top < box.bottom,
                )?.textContent;
              });
              await page.mouse.wheel(0, 300);
              await expect
                .poll(() => timeline.evaluate((e) => e.scrollTop))
                .toBeGreaterThan(300);
              await timeline.evaluate((e) => {
                e.scrollTop = 500;
              });
              await expect
                .poll(() => timeline.evaluate((e) => e.scrollTop))
                .toBe(500);
              await expect
                .poll(() =>
                  timeline.evaluate((e, first) => {
                    const box = e.getBoundingClientRect();
                    const current = [...e.querySelectorAll('p')].find(
                      (p) =>
                        p.textContent?.startsWith(
                          'Synthetic historical message ',
                        ) &&
                        p.getBoundingClientRect().bottom > box.top &&
                        p.getBoundingClientRect().top < box.bottom,
                    )?.textContent;
                    return !!current && current !== first;
                  }, firstVisible),
                )
                .toBe(true);
              if (keyboard === 260) {
                await page.getByTitle('回到底部', { exact: true }).click();
                await expect
                  .poll(() =>
                    timeline.evaluate(
                      (e) => e.scrollHeight - e.scrollTop - e.clientHeight,
                    ),
                  )
                  .toBeLessThan(10);
                await timeline.evaluate((e) => {
                  const rect = e.getBoundingClientRect();
                  const touch = (y: number) =>
                    new Touch({
                      identifier: 1,
                      target: e,
                      clientX: rect.left + 10,
                      clientY: y,
                    });
                  e.dispatchEvent(
                    new TouchEvent('touchstart', {
                      bubbles: true,
                      touches: [touch(rect.top + 10)],
                    }),
                  );
                  e.dispatchEvent(
                    new TouchEvent('touchmove', {
                      bubbles: true,
                      touches: [touch(rect.top + 30)],
                    }),
                  );
                  e.scrollTop = 200;
                });
                await page.evaluate(
                  () =>
                    new Promise<void>((resolve) =>
                      requestAnimationFrame(() =>
                        requestAnimationFrame(() => resolve()),
                      ),
                    ),
                );
                await expect
                  .poll(() => timeline.evaluate((e) => e.scrollTop))
                  .toBeLessThan(800);
                await expect
                  .poll(() =>
                    timeline.evaluate((e) => {
                      const box = e.getBoundingClientRect();
                      return [...e.querySelectorAll('p')].some(
                        (p) =>
                          p.textContent?.startsWith(
                            'Synthetic historical message ',
                          ) &&
                          p.getBoundingClientRect().bottom > box.top &&
                          p.getBoundingClientRect().top < box.bottom,
                      );
                    }),
                  )
                  .toBe(true);
              }
            }
            await approval.scrollIntoViewIfNeeded();
            await expect
              .poll(async () =>
                approval.evaluate((e) => {
                  const r = e.getBoundingClientRect(),
                    hit = document.elementFromPoint(
                      r.x + r.width / 2,
                      r.y + r.height / 2,
                    );
                  return !!hit && (hit === e || e.contains(hit));
                }),
              )
              .toBe(true);
            if (width < 1101 && keyboard)
              await expect
                .poll(async () =>
                  approval.evaluate(
                    (e) =>
                      e.getBoundingClientRect().bottom <=
                      visualViewport!.height + visualViewport!.offsetTop,
                  ),
                )
                .toBe(true);
            if (width === 320 && keyboard === 260) {
              const deny = page.getByRole('button', {
                name: '拒绝',
                exact: true,
              });
              await deny.scrollIntoViewIfNeeded();
              await expect
                .poll(() =>
                  deny.evaluate((e) => {
                    const r = e.getBoundingClientRect(),
                      hit = document.elementFromPoint(
                        r.x + r.width / 2,
                        r.y + r.height / 2,
                      );
                    return (
                      !!hit &&
                      (hit === e || e.contains(hit)) &&
                      r.bottom <=
                        visualViewport!.height + visualViewport!.offsetTop
                    );
                  }),
                )
                .toBe(true);
            }
          }
          expect(submissions).toEqual([]);
          expect(f.requests).toHaveLength(baseline);
        } finally {
          await context.close();
        }
      }
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
    });
    try {
      await context.request.post(f.origin + '/api/auth/login', {
        data: f.credentials,
      });
      const page = await context.newPage();
      const decisions: string[] = [];
      page.on('request', (r) => {
        if (
          r.method() === 'POST' &&
          /\/approvals\/[^/]+$/.test(new URL(r.url()).pathname)
        )
          decisions.push(r.postDataJSON().decision);
      });
      await page.goto(route);
      const approve = page.getByRole('button', {
        name: '批准此产物',
        exact: true,
      });
      await expect(approve).toBeVisible({ timeout: 60000 });
      await page.evaluate(() => {
        Object.defineProperty(visualViewport!, 'height', {
          configurable: true,
          value: innerHeight - 260,
        });
        visualViewport!.dispatchEvent(new Event('resize'));
      });
      const approveDraft = page.getByPlaceholder('输入消息...');
      await approveDraft.fill(
        'approval draft line 1\napproval draft line 2\napproval draft line 3\napproval draft line 4',
      );
      await approve.click();
      await expect(approveDraft).toHaveValue(
        'approval draft line 1\napproval draft line 2\napproval draft line 3\napproval draft line 4',
      );
      await expect(
        page.getByRole('button', { name: '查看已完成产物', exact: true }),
      ).toBeVisible({ timeout: 60000 });
      expect(decisions).toEqual(['approve']);
      await expect(
        page.getByText('Synthetic approval completed', { exact: true }),
      ).toBeVisible({ timeout: 60000 });
      await expect
        .poll(() =>
          page
            .locator('[data-conversation-timeline]:visible')
            .evaluate((e) => e.scrollHeight - e.scrollTop - e.clientHeight),
        )
        .toBeLessThan(10);
      const artifacts = fs.readdirSync(
        path.join(f.root, 'data/db/private-artifacts'),
      );
      expect(artifacts).toHaveLength(1);
      expect(
        fs.readFileSync(
          path.join(f.root, 'data/db/private-artifacts', artifacts[0]),
          'utf8',
        ),
      ).toBe(artifactContent);
    } finally {
      await context.close();
    }
    const deniedSession = (
      await f.json<any>(
        await f.call(
          `/api/groups/${encodeURIComponent(jid)}/sessions`,
          'POST',
          { name: 'Denial layout fixture' },
        ),
      )
    ).session.id;
    await f.json(
      await f.call('/api/messages', 'POST', {
        chatJid: jid,
        agentId: deniedSession,
        requestId: randomUUID(),
        content: 'Prepare a separate denied artifact',
        followUpBehavior: 'queue',
      }),
    );
    const denialContext = await browser.newContext({
      viewport: { width: 320, height: 600 },
    });
    try {
      await denialContext.request.post(f.origin + '/api/auth/login', {
        data: f.credentials,
      });
      const page = await denialContext.newPage();
      const decisions: string[] = [];
      page.on('request', (r) => {
        if (
          r.method() === 'POST' &&
          /\/approvals\/[^/]+$/.test(new URL(r.url()).pathname)
        )
          decisions.push(r.postDataJSON().decision);
      });
      await page.goto(
        `${f.origin}/chat/${groups[jid].folder}?agent=${encodeURIComponent(deniedSession)}`,
      );
      const deny = page.getByRole('button', { name: '拒绝', exact: true });
      await expect(deny).toBeVisible({ timeout: 60000 });
      await page.evaluate(() => {
        Object.defineProperty(visualViewport!, 'height', {
          configurable: true,
          value: innerHeight - 260,
        });
        visualViewport!.dispatchEvent(new Event('resize'));
      });
      const denyDraft = page.getByPlaceholder('输入消息...');
      await denyDraft.fill(
        'denial draft line 1\ndenial draft line 2\ndenial draft line 3\ndenial draft line 4',
      );
      await deny.click();
      await expect(denyDraft).toHaveValue(
        'denial draft line 1\ndenial draft line 2\ndenial draft line 3\ndenial draft line 4',
      );
      await expect
        .poll(
          async () =>
            (
              await f.json<any>(
                await f.call(
                  `/api/groups/${encodeURIComponent(jid)}/sessions/${encodeURIComponent(deniedSession)}/runtime`,
                ),
              )
            ).approvals?.[0]?.state,
          { timeout: 60000 },
        )
        .toBe('denied');
      expect(decisions).toEqual(['deny']);
      expect(
        fs.readdirSync(path.join(f.root, 'data/db/private-artifacts')),
      ).toHaveLength(1);
    } finally {
      await denialContext.close();
    }
  } finally {
    await f.dispose();
  }
});
