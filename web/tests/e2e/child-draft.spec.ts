import { expect, test } from '@playwright/test';
test('child drafts persist by account and thread without automatically following up', async ({
  page,
}) => {
  await page.goto('/tests/e2e/child-draft-harness.html');
  const input = page.getByLabel('给子对话追加指令');
  await input.fill('  子一草稿  ');
  await page.reload();
  await expect(input).toHaveValue('  子一草稿  ');
  await page.getByRole('button', { name: '子二' }).click();
  await expect(input).toHaveValue('');
  await input.fill('子二草稿');
  await page.getByRole('button', { name: '账户 B' }).click();
  await expect(input).toHaveValue('');
  await input.fill('账户 B 草稿');
  await page.getByRole('button', { name: '账户 A' }).click();
  await expect(input).toHaveValue('子二草稿');
  await page.getByRole('button', { name: '子一' }).click();
  await expect(input).toHaveValue('  子一草稿  ');
  await expect(page.getByLabel('追加次数')).toHaveText('0');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await page.getByRole('button', { name: '拒绝追加' }).click();
  await expect(input).toHaveValue('  子一草稿  ');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await page.getByRole('button', { name: '账户 B' }).click();
  await page.getByRole('button', { name: '确认追加' }).click();
  await expect(input).toHaveValue('');
  await page.getByRole('button', { name: '子二' }).click();
  await expect(input).toHaveValue('账户 B 草稿');
});
