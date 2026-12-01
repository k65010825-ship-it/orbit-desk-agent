// Real product HTTP/SQLite + Node Durable. All accounts and inference are local fixtures.
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import Database from 'better-sqlite3';
import { expect, test, type Browser } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

test.setTimeout(120000);
async function openConversation(browser: Browser, holdFrames = false) {
  const f = await botHandoffHttpFixture();
  const context = await browser.newContext({
    viewport: { width: 320, height: 600 },
  });
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    f.setModel((body) => {
      const last = JSON.stringify(
        body.messages.filter((m) => m.role === 'user').at(-1)?.content,
      );
      return {
        text: last.includes('reader normal send')
          ? 'Synthetic normal reply'
          : 'Synthetic race reply',
      };
    });
    const groups = (await f.json<any>(await f.call('/api/groups'))).groups;
    const jid = Object.keys(groups).find((key) => key.startsWith('web:'))!;
    const session = (
      await f.json<any>(
        await f.call(
          `/api/groups/${encodeURIComponent(jid)}/sessions`,
          'POST',
          { name: 'Reader intent fixture' },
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
          `Reader history ${i}`,
          new Date(Date.now() - (30 - i) * 1000).toISOString(),
        );
    } finally {
      db.close();
    }
    expect(
      (
        await context.request.post(f.origin + '/api/auth/login', {
          data: f.credentials,
        })
      ).status(),
    ).toBe(200);
    const page = await context.newPage();
    if (holdFrames)
      await page.addInitScript(() => {
        // Test-owned scheduler: hold only pending smooth follow frames, not product state.
        const native = window.requestAnimationFrame.bind(window),
          cancel = window.cancelAnimationFrame.bind(window);
        const state = {
          armed: false,
          next: -1,
          held: new Map<number, FrameRequestCallback>(),
          native,
        };
        (window as any).__testFollowFrames = state;
        window.requestAnimationFrame = (cb) => {
          const text = cb.toString();
          if (
            state.armed &&
            text.includes('scrollTo') &&
            text.includes('scrollHeight') &&
            text.includes('smooth')
          ) {
            const id = state.next--;
            state.held.set(id, cb);
            return id;
          }
          return native(cb);
        };
        window.cancelAnimationFrame = (id) => {
          if (id < 0) state.held.delete(id);
          else cancel(id);
        };
      });
    await page.goto(
      `${f.origin}/chat/${groups[jid].folder}?agent=${encodeURIComponent(session)}`,
    );
    const timeline = page.locator('[data-conversation-timeline]:visible');
    const editor = page.getByPlaceholder('输入消息...');
    await expect(editor).toBeVisible();
    await expect
      .poll(
        () =>
          timeline.evaluate(
            (e) => e.scrollHeight - e.scrollTop - e.clientHeight,
          ),
        { timeout: 30000 },
      )
      .toBeLessThan(1);
    return { f, context, page, timeline, editor };
  } catch (error) {
    await context.close();
    await f.dispose();
    throw error;
  }
}

test('one pixel toward history survives a Composer resize until the reader returns', async ({
  browser,
}) => {
  const { f, context, page, timeline, editor } =
    await openConversation(browser);
  try {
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
    await editor.fill('A\nB\nC\nD\nE\nF');
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await expect
      .poll(() =>
        timeline.evaluate((e) => e.scrollHeight - e.scrollTop - e.clientHeight),
      )
      .toBeGreaterThan(0);
    await expect(page.getByTitle('回到底部', { exact: true })).toBeVisible();
    await timeline.hover();
    await page.mouse.wheel(0, 10000);
    await expect
      .poll(() =>
        timeline.evaluate((e) => e.scrollHeight - e.scrollTop - e.clientHeight),
      )
      .toBeLessThan(1);
    await expect(page.getByTitle('回到底部', { exact: true })).toHaveCount(0);
  } finally {
    await context.close();
    await f.dispose();
  }
});

test('sending while reading follows the new message and reply', async ({
  browser,
}) => {
  const { f, context, page, timeline, editor } =
    await openConversation(browser);
  try {
    await timeline.hover();
    await page.mouse.wheel(0, -1000);
    await expect
      .poll(() =>
        timeline.evaluate((e) => e.scrollHeight - e.scrollTop - e.clientHeight),
      )
      .toBeGreaterThan(300);
    await editor.fill('reader normal send');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect(
      timeline.locator('p').filter({ hasText: /^reader normal send$/ }),
    ).toBeVisible();
    await expect(
      page.getByText('Synthetic normal reply', { exact: true }),
    ).toBeVisible({ timeout: 60000 });
    await expect
      .poll(() =>
        timeline.evaluate((e) => e.scrollHeight - e.scrollTop - e.clientHeight),
      )
      .toBeLessThan(10);
    expect(f.requests).toHaveLength(1);
  } finally {
    await context.close();
    await f.dispose();
  }
});

test('a later reader gesture cancels a queued send-follow frame', async ({
  browser,
}) => {
  const { f, context, page, timeline, editor } = await openConversation(
    browser,
    true,
  );
  try {
    await timeline.hover();
    await page.mouse.wheel(0, -1000);
    await expect
      .poll(() =>
        timeline.evaluate((e) => e.scrollHeight - e.scrollTop - e.clientHeight),
      )
      .toBeGreaterThan(300);
    await editor.fill('reader race send');
    await page.evaluate(() => {
      (window as any).__testFollowFrames.armed = true;
    });
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect
      .poll(
        () => page.evaluate(() => (window as any).__testFollowFrames.held.size),
        { timeout: 30000 },
      )
      .toBeGreaterThan(0);
    await timeline.hover();
    const before = await timeline.evaluate((e) => e.scrollTop);
    await page.mouse.wheel(0, -200);
    await expect
      .poll(() => timeline.evaluate((e) => e.scrollTop))
      .toBeLessThan(before - 50);
    await page.evaluate(() => {
      const s = (window as any).__testFollowFrames;
      s.armed = false;
      const callbacks = [...s.held.values()] as FrameRequestCallback[];
      s.held.clear();
      for (const callback of callbacks) s.native(callback);
    });
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await expect
      .poll(() =>
        timeline.evaluate((e) => e.scrollHeight - e.scrollTop - e.clientHeight),
      )
      .toBeGreaterThan(100);
    await expect
      .poll(() =>
        timeline.evaluate((e) => {
          const box = e.getBoundingClientRect();
          return [...e.querySelectorAll('p')].some(
            (p) =>
              p.textContent?.startsWith('Reader history ') &&
              p.getBoundingClientRect().bottom > box.top &&
              p.getBoundingClientRect().top < box.bottom,
          );
        }),
      )
      .toBe(true);
  } finally {
    await context.close();
    await f.dispose();
  }
});
