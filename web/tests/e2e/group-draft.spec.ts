import { expect, test } from '@playwright/test';

test('group text and explicitly selected mentions persist without inferring plain @ text', async ({
  page,
}) => {
  await page.goto('/tests/e2e/group-draft-harness.html');
  const input = page.getByLabel('群聊消息');
  const mentions = page.getByLabel('显式提及');
  await input.fill('普通 @研究员');
  await expect(mentions).toHaveText('[]');
  await page.reload();
  await expect(input).toHaveValue('普通 @研究员');
  await expect(mentions).toHaveText('[]');
  await input.fill('@');
  await page.getByRole('option', { name: /研究员/ }).click();
  await expect(mentions).toHaveText('["dot-1"]');
  const text = await input.inputValue();
  await page.reload();
  await expect(input).toHaveValue(text);
  await expect(mentions).toHaveText('["dot-1"]');
  await page.getByRole('button', { name: '群二' }).click();
  await expect(input).toHaveValue('');
  await expect(mentions).toHaveText('[]');
  await input.fill('另一群草稿');
  await page.getByRole('button', { name: '账户 B' }).click();
  await expect(input).toHaveValue('');
  await page.getByRole('button', { name: '账户 A' }).click();
  await expect(input).toHaveValue('另一群草稿');
  await page.getByRole('button', { name: '群一' }).click();
  await expect(input).toHaveValue(text);
  await expect(mentions).toHaveText('["dot-1"]');
});

test('delayed group confirmation does not erase a newer draft or another account', async ({
  page,
}) => {
  await page.goto('/tests/e2e/group-draft-harness.html');
  const input = page.getByLabel('群聊消息');
  await input.fill('旧群草稿');
  await page.getByRole('button', { name: '模拟发送' }).click();
  await input.fill('新群草稿');
  await page.getByRole('button', { name: '模拟确认' }).click();
  await expect(input).toHaveValue('新群草稿');
  await page.getByRole('button', { name: '模拟发送' }).click();
  await page.getByRole('button', { name: '账户 B' }).click();
  await input.fill('B 群草稿');
  await page.getByRole('button', { name: '模拟确认' }).click();
  await expect(input).toHaveValue('B 群草稿');
  await page.getByRole('button', { name: '账户 A' }).click();
  await expect(input).toHaveValue('');
});

test('retrying settings or a different message leaves the draft journal untouched', async ({
  page,
}) => {
  await page.goto('/tests/e2e/group-draft-harness.html');
  const input = page.getByLabel('群聊消息');
  await input.fill('无关的群草稿');
  const before = await page.evaluate(() => Object.entries(localStorage).sort());
  await page.getByRole('button', { name: '重试群设置' }).click();
  await page.getByRole('button', { name: '重试不同消息' }).click();
  await expect(page.getByLabel('重试次数')).toHaveText('2');
  expect(
    await page.evaluate(() => Object.entries(localStorage).sort()),
  ).toEqual(before);
  await page.reload();
  await expect(input).toHaveValue('无关的群草稿');
  expect(
    await page.evaluate(() =>
      Object.keys(localStorage).some((key) => key.endsWith(':pending')),
    ),
  ).toBe(false);
});
