// Isolated real product HTTP/SQLite; provider responses are synthetic.
import { writeFile } from 'node:fs/promises';
import { expect, test, type Page, type Route } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

function observe(page: Page) {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const failedRequests: string[] = [];
  const errorResponses: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('requestfailed', (request) =>
    failedRequests.push(
      `${request.method()} ${new URL(request.url()).pathname}: ${request.failure()?.errorText}`,
    ),
  );
  page.on('response', (response) => {
    if (response.status() >= 400)
      errorResponses.push(
        `${response.status()} ${response.request().method()} ${new URL(response.url()).pathname}`,
      );
  });
  return async () => {
    const path = test.info().outputPath('browser-observations.json');
    await writeFile(
      path,
      JSON.stringify(
        { pageErrors, consoleErrors, failedRequests, errorResponses },
        null,
        2,
      ),
    );
    await test
      .info()
      .attach('browser-observations', {
        path,
        contentType: 'application/json',
      });
    expect(pageErrors).toEqual([]);
  };
}

for (const layout of [
  { name: 'mobile', width: 390, height: 844, mobile: true },
  { name: 'desktop', width: 1280, height: 800, mobile: false },
]) {
  test.describe(layout.name, () => {
    test('group cleanup failure survives refresh without silently resending', async ({
      browser,
    }) => {
      test.setTimeout(120000);
      const f = await botHandoffHttpFixture();
      const context = await browser.newContext({
        viewport: { width: layout.width, height: layout.height },
        isMobile: layout.mobile,
        hasTouch: layout.mobile,
      });
      try {
        await f.json(
          await f.call('/api/config/system', 'PUT', {
            providerSetupSkipped: true,
          }),
        );
        const group = await f.createGroup();
        expect(
          (
            await context.request.post(f.origin + '/api/auth/login', {
              data: f.credentials,
            })
          ).status(),
        ).toBe(200);
        await context.addInitScript(() => {
          const remove = Storage.prototype.removeItem;
          Storage.prototype.removeItem = function (key: string) {
            if (
              localStorage.getItem('boundary-block-cleanup') === 'yes' &&
              key.startsWith('opendot:composer-draft:')
            )
              throw new DOMException(
                'synthetic cleanup failure',
                'SecurityError',
              );
            return remove.call(this, key);
          };
        });
        const page = await context.newPage();
        const finishObservation = observe(page);
        let submissions = 0;
        page.on('request', (request) => {
          if (
            request.method() === 'POST' &&
            new URL(request.url()).pathname ===
              `/api/bot-groups/${group.groupId}/messages`
          )
            submissions++;
        });
        await page.goto(f.origin + '/bot-groups/' + group.groupId);
        const input = page.getByLabel('群聊消息', { exact: true });
        await expect(input).toBeEnabled();
        await input.fill('清理失败后需要核对');
        await page.evaluate(() =>
          localStorage.setItem('boundary-block-cleanup', 'yes'),
        );
        await page.getByRole('button', { name: '发送群聊消息' }).click();
        await expect(input).toHaveValue('');
        await expect(page.getByText(/草稿无法可靠保存/)).toBeVisible();
        await page.reload();
        await expect(input).toHaveValue('清理失败后需要核对');
        await expect(page.getByText(/此前提交可能已发送/)).toBeVisible();
        expect(submissions).toBe(1);
        expect(
          (await f.snapshot(group.groupId)).messages.filter(
            (m) => m.content === '清理失败后需要核对',
          ),
        ).toHaveLength(1);
        await page.evaluate(() =>
          localStorage.setItem('boundary-block-cleanup', 'no'),
        );
        await page.getByRole('button', { name: '清除待核对草稿' }).click();
        await expect(input).toHaveValue('');
        await page.reload();
        await expect(input).toHaveValue('');
        expect(submissions).toBe(1);
        await page.screenshot({ path: test.info().outputPath('outcome.png') });
        await finishObservation();
      } finally {
        await context.close();
        await f.dispose();
      }
    });

    test('direct send acknowledgement cannot erase newer edits', async ({
      browser,
    }) => {
      test.setTimeout(120000);
      const f = await botHandoffHttpFixture();
      const context = await browser.newContext({
        viewport: { width: layout.width, height: layout.height },
        isMobile: layout.mobile,
        hasTouch: layout.mobile,
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      try {
        await f.json(
          await f.call('/api/config/system', 'PUT', {
            providerSetupSkipped: true,
          }),
        );
        const first = await f.createGroup();
        const entry = await f.json<{ destination: { folder: string } }>(
          await f.call(`/api/agent-profiles/${first.profileId}/chat-entry`),
        );
        expect(
          (
            await context.request.post(f.origin + '/api/auth/login', {
              data: f.credentials,
            })
          ).status(),
        ).toBe(200);
        const page = await context.newPage();
        const finishObservation = observe(page);
        let accepted = false,
          submissions = 0;
        await page.route('**/api/messages', async (route) => {
          if (route.request().method() !== 'POST') return route.continue();
          submissions++;
          const response = await route.fetch();
          expect(response.ok()).toBeTruthy();
          accepted = true;
          await gate;
          await route.fulfill({ response });
        });
        await page.goto(
          f.origin + `/chat/${entry.destination.folder}?bot=${first.profileId}`,
        );
        const input = page.getByPlaceholder('输入消息...');
        await expect(input).toBeEnabled();
        await input.fill('发送中的第一条');
        await page
          .getByRole('button', { name: '发送消息', exact: true })
          .click();
        await expect.poll(() => accepted).toBe(true);
        await expect(input).toBeEnabled();
        await input.fill('发送期间的新草稿');
        const ack = page.waitForResponse(
          (response) =>
            response.request().method() === 'POST' &&
            new URL(response.url()).pathname === '/api/messages',
        );
        release();
        expect((await ack).ok()).toBeTruthy();
        await expect
          .poll(() =>
            page.evaluate(
              () =>
                Object.keys(localStorage).filter(
                  (key) =>
                    key.startsWith('opendot:composer-draft:') &&
                    key.endsWith(':pending'),
                ).length,
            ),
          )
          .toBe(0);
        await expect(input).toHaveValue('发送期间的新草稿');
        const persisted = await context.request.get(
          f.origin +
            `/api/groups/${encodeURIComponent(first.workspaceJid)}/messages`,
        );
        expect(persisted.ok()).toBeTruthy();
        const data = (await persisted.json()) as {
          messages: Array<{ content: string }>;
        };
        expect(
          data.messages.filter((m) => m.content === '发送中的第一条'),
        ).toHaveLength(1);
        await page.reload();
        await expect(input).toHaveValue('发送期间的新草稿');
        expect(submissions).toBe(1);
        await page.screenshot({ path: test.info().outputPath('outcome.png') });
        await finishObservation();
      } finally {
        release();
        await context.close();
        await f.dispose();
      }
    });

    test('invited member is denied when access is revoked before draft dispatch', async ({
      browser,
    }) => {
      test.setTimeout(120000);
      const f = await botHandoffHttpFixture();
      const context = await browser.newContext({
        viewport: { width: layout.width, height: layout.height },
        isMobile: layout.mobile,
        hasTouch: layout.mobile,
      });
      try {
        await f.json(
          await f.call('/api/config/system', 'PUT', {
            providerSetupSkipped: true,
          }),
        );
        const group = await f.createGroup();
        const password = f.credentials.password;
        expect(
          (
            await f.call('/api/admin/users', 'POST', {
              username: 'draft_revoke_member',
              password,
              role: 'member',
              must_change_password: false,
            })
          ).status,
        ).toBe(201);
        let state = await f.snapshot(group.groupId);
        await f.json(
          await f.call(`/api/bot-groups/${group.groupId}/members`, 'POST', {
            kind: 'user',
            username: 'draft_revoke_member',
            role: 'member',
            expected_revision: state.revision,
          }),
        );
        state = await f.snapshot(group.groupId);
        const member = state.members.find(
          (m) => m.kind === 'user' && m.role === 'member',
        )!;
        expect(member).toBeTruthy();
        expect(
          (
            await context.request.post(f.origin + '/api/auth/login', {
              data: { username: 'draft_revoke_member', password },
            })
          ).status(),
        ).toBe(200);
        expect(
          (
            await context.request.get(
              f.origin + `/api/bot-groups/${group.groupId}`,
            )
          ).status(),
        ).toBe(200);
        const page = await context.newPage();
        const finishObservation = observe(page);
        let sends = 0;
        let held: Route | undefined;
        await page.route(
          `**/api/bot-groups/${group.groupId}/messages`,
          async (route) => {
            if (route.request().method() !== 'POST') return route.continue();
            sends++;
            held = route;
          },
        );
        await page.goto(f.origin + '/bot-groups/' + group.groupId);
        const input = page.getByLabel('群聊消息', { exact: true });
        await expect(input).toBeEnabled();
        await input.fill('撤权前未发送的草稿');
        await page.getByRole('button', { name: '发送群聊消息' }).click();
        await expect.poll(() => Boolean(held)).toBe(true);
        expect(
          (
            await f.call(
              `/api/bot-groups/${group.groupId}/members/${member.id}`,
              'PATCH',
              { state: 'disabled', expected_revision: state.revision },
            )
          ).status,
        ).toBe(200);
        const denied = await held!.fetch();
        expect(denied.status()).toBe(404);
        await held!.fulfill({ response: denied });
        await page.reload();
        await expect(input).toHaveCount(0);
        expect(sends).toBe(1);
        const messages = (await f.snapshot(group.groupId)).messages;
        expect(
          messages.filter(
            (m) =>
              m.content === '撤权前未发送的草稿' ||
              m.content === '撤权后禁止写入',
          ),
        ).toHaveLength(0);
        await page.screenshot({ path: test.info().outputPath('outcome.png') });
        await finishObservation();
      } finally {
        await context.close();
        await f.dispose();
      }
    });
  });
}
