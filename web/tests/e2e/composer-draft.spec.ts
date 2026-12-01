import { expect, test } from '@playwright/test';

test('draft is exact, scoped by account and conversation, and never auto-sends', async ({
  page,
}) => {
  await page.goto('/tests/e2e/composer-draft-harness.html');
  const input = page.getByPlaceholder('输入消息...');
  await input.fill('  中文草稿\n第二行  ');
  await page.reload();
  await expect(input).toHaveValue('  中文草稿\n第二行  ');
  await page.getByRole('button', { name: '会话二' }).click();
  await expect(input).toHaveValue('');
  await input.fill('会话二草稿');
  await page.getByRole('button', { name: '账户 B' }).click();
  await expect(input).toHaveValue('');
  await input.fill('B 草稿');
  await page.getByRole('button', { name: '账户 A' }).click();
  await expect(input).toHaveValue('会话二草稿');
  await page.getByRole('button', { name: '会话一' }).click();
  await expect(input).toHaveValue('  中文草稿\n第二行  ');
  await expect(page.getByLabel('发送次数')).toHaveText('0');
});

test('failure preserves text and a delayed success cannot erase newer input or another account', async ({
  page,
}) => {
  await page.goto('/tests/e2e/composer-draft-harness.html');
  const input = page.getByPlaceholder('输入消息...');
  await input.fill('旧内容');
  await page.getByRole('button', { name: '发送消息' }).click();
  await page.getByRole('button', { name: '拒绝发送' }).click();
  await expect(input).toHaveValue('旧内容');
  await page.reload();
  await expect(input).toHaveValue('旧内容');
  await page.getByRole('button', { name: '核对后继续重试' }).click();
  await page.getByRole('button', { name: '发送消息' }).click();
  await expect(page.getByLabel('发送次数')).toHaveText('1');
  await input.fill('等待时新增的内容');
  await page.getByRole('button', { name: '确认发送' }).click();
  await expect(input).toHaveValue('等待时新增的内容');
  await page.getByRole('button', { name: '发送消息' }).click();
  await page.getByRole('button', { name: '账户 B' }).click();
  await input.fill('另一个账户');
  await page.getByRole('button', { name: '确认发送' }).click();
  await expect(input).toHaveValue('另一个账户');
  await page.getByRole('button', { name: '账户 A' }).click();
  await expect(input).toHaveValue('');
});

test('all storage operations failing still allow explicit send with a visible warning', async ({
  page,
}) => {
  await page.goto('/tests/e2e/composer-draft-harness.html');
  const input = page.getByPlaceholder('输入消息...');
  await input.fill('保存过的旧草稿');
  await page.evaluate(() => {
    Storage.prototype.getItem = () => {
      throw new DOMException('blocked', 'SecurityError');
    };
    Storage.prototype.setItem = () => {
      throw new DOMException('blocked', 'SecurityError');
    };
    Storage.prototype.removeItem = () => {
      throw new DOMException('blocked', 'SecurityError');
    };
  });
  await input.fill('保存过的旧草稿');
  await page.getByRole('button', { name: '发送消息' }).click();
  await expect(page.getByLabel('发送次数')).toHaveText('1');
  await page.getByRole('button', { name: '确认发送' }).click();
  await expect(input).toHaveValue('');
  await expect(page.getByRole('button', { name: '发送消息' })).toBeDisabled();
  await expect(page.getByLabel('发送次数')).toHaveText('1');
  await expect(page.getByText(/草稿无法可靠保存/)).toBeVisible();
  await expect(page.getByText(/此前提交可能已发送/)).toBeVisible();
  await page.reload();
  await expect(input).toHaveValue('保存过的旧草稿');
  await expect(
    page.getByText(/已恢复本地草稿，请核对是否已发送/),
  ).toBeVisible();
  await expect(page.getByLabel('发送次数')).toHaveText('0');
});

test('draft keys separate server, account, kind and conversation without delimiter collisions', async ({
  page,
}) => {
  await page.goto('/tests/e2e/composer-draft-harness.html');
  const result = await page.evaluate(async () => {
    const path = '/src/hooks/useComposerDraft.ts';
    const { draftKey } = await import(/* @vite-ignore */ path);
    const base = {
      server: 'https://one.example/app/',
      accountId: 'owner',
      kind: 'direct',
      conversationId: 'thread',
    };
    const variants = [
      base,
      { ...base, server: 'https://two.example/app/' },
      { ...base, accountId: 'other' },
      { ...base, kind: 'group' },
      { ...base, kind: 'child' },
      { ...base, conversationId: 'other' },
    ];
    return {
      keys: variants.map(draftKey),
      invalid: draftKey({ ...base, accountId: '' }),
      a: draftKey({ ...base, accountId: 'a:b', conversationId: 'c' }),
      b: draftKey({ ...base, accountId: 'a', conversationId: 'b:c' }),
    };
  });
  expect(new Set(result.keys).size).toBe(result.keys.length);
  expect(result.invalid).toBeNull();
  expect(result.a).not.toBe(result.b);
});

test('failed cleanup after success persists a warning across reload and can be explicitly cleared', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const original = Storage.prototype.removeItem;
    Storage.prototype.removeItem = function (key: string) {
      if (
        localStorage.getItem('block-cleanup') === 'yes' &&
        key.startsWith('opendot:composer-draft:')
      )
        throw new DOMException('blocked', 'SecurityError');
      return original.call(this, key);
    };
  });
  await page.goto('/tests/e2e/composer-draft-harness.html');
  const input = page.getByPlaceholder('输入消息...');
  await input.fill('已成功但清理失败');
  await page.evaluate(() => localStorage.setItem('block-cleanup', 'yes'));
  await page.getByRole('button', { name: '发送消息' }).click();
  await page.getByRole('button', { name: '确认发送' }).click();
  await expect(input).toHaveValue('');
  await expect(page.getByText(/此前提交可能已发送/)).toBeVisible();
  await expect(page.getByText(/草稿无法可靠保存/)).toBeVisible();
  await page.reload();
  await expect(input).toHaveValue('已成功但清理失败');
  await expect(page.getByText(/此前提交可能已发送/)).toBeVisible();
  await expect(page.getByLabel('发送次数')).toHaveText('0');
  await page.getByRole('button', { name: '发送消息' }).click();
  await expect(page.getByLabel('发送次数')).toHaveText('0');
  await page.evaluate(() => localStorage.setItem('block-cleanup', 'no'));
  await page.getByRole('button', { name: '清除待核对草稿' }).click();
  await expect(input).toHaveValue('');
  await page.reload();
  await expect(input).toHaveValue('');
  await expect(page.getByText(/此前提交可能已发送/)).toHaveCount(0);
});

test('a failed pre-dispatch journal write degrades visibly and still sends', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      if (key.startsWith('opendot:composer-draft:') && key.endsWith(':pending'))
        throw new DOMException('quota', 'QuotaExceededError');
      return original.call(this, key, value);
    };
  });
  await page.goto('/tests/e2e/composer-draft-harness.html');
  const input = page.getByPlaceholder('输入消息...');
  await input.fill('不可丢失');
  await page.getByRole('button', { name: '发送消息' }).click();
  await expect(page.getByLabel('发送次数')).toHaveText('1');
  await expect(page.getByText(/草稿无法可靠保存/)).toBeVisible();
  await page.getByRole('button', { name: '拒绝发送' }).click();
  await expect(input).toHaveValue('不可丢失');
  await page.reload();
  await expect(input).toHaveValue('不可丢失');
  await expect(
    page.getByText(/已恢复本地草稿，请核对是否已发送/),
  ).toBeVisible();
});

test('a different draft cannot replace an unresolved submission marker', async ({
  page,
}) => {
  await page.goto('/tests/e2e/composer-draft-harness.html');
  const input = page.getByPlaceholder('输入消息...');
  await input.fill('先前操作');
  await page.getByRole('button', { name: '发送消息' }).click();
  await page.getByRole('button', { name: '拒绝发送' }).click();
  await input.fill('新的输入');
  await page.getByRole('button', { name: '发送消息' }).click();
  await expect(page.getByLabel('发送次数')).toHaveText('1');
  await expect(page.getByText(/此前提交可能已发送/)).toBeVisible();
  await page.getByRole('button', { name: '清除待核对草稿' }).click();
  await expect(input).toHaveValue('新的输入');
  await page.reload();
  await expect(input).toHaveValue('新的输入');
});

for (const failure of ['marker-remove', 'draft-read'] as const) {
  test(`cleanup ${failure} failure retains a recoverable warning`, async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const get = Storage.prototype.getItem;
      const remove = Storage.prototype.removeItem;
      Storage.prototype.getItem = function (key: string) {
        const mode = get.call(localStorage, 'fault-mode');
        if (
          mode === 'draft-read' &&
          key.startsWith('opendot:composer-draft:') &&
          !key.endsWith(':pending')
        )
          throw new DOMException('blocked', 'SecurityError');
        return get.call(this, key);
      };
      Storage.prototype.removeItem = function (key: string) {
        const mode = get.call(localStorage, 'fault-mode');
        if (
          mode === 'marker-remove' &&
          key.startsWith('opendot:composer-draft:') &&
          key.endsWith(':pending')
        )
          throw new DOMException('blocked', 'SecurityError');
        return remove.call(this, key);
      };
    });
    await page.goto('/tests/e2e/composer-draft-harness.html');
    const input = page.getByPlaceholder('输入消息...');
    await input.fill('待核对的已发送内容');
    await page.getByRole('button', { name: '发送消息' }).click();
    await page.evaluate(
      (mode) => localStorage.setItem('fault-mode', mode),
      failure,
    );
    await page.getByRole('button', { name: '确认发送' }).click();
    await expect(page.getByText(/此前提交可能已发送/)).toBeVisible();
    await page.evaluate(() => localStorage.setItem('fault-mode', 'none'));
    await page.reload();
    await expect(page.getByText(/此前提交可能已发送/)).toBeVisible();
    await expect(page.getByLabel('发送次数')).toHaveText('0');
    await page.getByRole('button', { name: '清除待核对草稿' }).click();
    await expect(input).toHaveValue('');
  });
}

test('a recovered uncertain draft requires review before an explicit retry', async ({
  page,
}) => {
  await page.goto('/tests/e2e/composer-draft-harness.html');
  const input = page.getByPlaceholder('输入消息...');
  await input.fill('需要核对的操作');
  await page.getByRole('button', { name: '发送消息' }).click();
  await page.getByRole('button', { name: '拒绝发送' }).click();
  await page.reload();
  await expect(input).toHaveValue('需要核对的操作');
  await page.getByRole('button', { name: '发送消息' }).click();
  await expect(page.getByLabel('发送次数')).toHaveText('0');
  await page.getByRole('button', { name: '核对后继续重试' }).click();
  await page.getByRole('button', { name: '发送消息' }).click();
  await expect(page.getByLabel('发送次数')).toHaveText('1');
  await page.getByRole('button', { name: '拒绝发送' }).click();
  await expect(input).toHaveValue('需要核对的操作');
});

test('another tab cannot silently reuse an unresolved marker for identical text', async ({
  context,
}) => {
  const first = await context.newPage();
  const second = await context.newPage();
  await first.goto('/tests/e2e/composer-draft-harness.html');
  await second.goto('/tests/e2e/composer-draft-harness.html');
  await first.getByPlaceholder('输入消息...').fill('同一条文本');
  await first.getByRole('button', { name: '发送消息' }).click();
  await first.getByRole('button', { name: '拒绝发送' }).click();
  await second.getByPlaceholder('输入消息...').fill('同一条文本');
  await second.getByRole('button', { name: '发送消息' }).click();
  await expect(second.getByLabel('发送次数')).toHaveText('0');
  await expect(
    second.getByRole('button', { name: '核对后继续重试' }),
  ).toBeVisible();
  await first.close();
  await second.close();
});

test('successful ACK with storage unavailable preserves newer edits', async ({
  page,
}) => {
  await page.goto('/tests/e2e/composer-draft-harness.html');
  const input = page.getByPlaceholder('输入消息...');
  await input.fill('旧提交');
  await page.evaluate(() => {
    Storage.prototype.getItem = () => {
      throw new DOMException('blocked', 'SecurityError');
    };
    Storage.prototype.setItem = () => {
      throw new DOMException('blocked', 'SecurityError');
    };
    Storage.prototype.removeItem = () => {
      throw new DOMException('blocked', 'SecurityError');
    };
  });
  await page.getByRole('button', { name: '发送消息' }).click();
  await expect(page.getByLabel('发送次数')).toHaveText('1');
  await input.fill('发送期间的新编辑');
  await page.getByRole('button', { name: '确认发送' }).click();
  await expect(input).toHaveValue('发送期间的新编辑');
  await expect(page.getByText(/草稿无法可靠保存/)).toBeVisible();
});
