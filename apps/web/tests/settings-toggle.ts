import { expect, type Locator } from '@playwright/test';

export async function expectPassiveToggleRow(toggle: Locator) {
  await expect(toggle).toBeEnabled();
  const checked = await toggle.isChecked();
  const row = toggle.locator('..');
  for (const text of [row.locator('strong'), row.locator('small')]) {
    await text.click();
    await expect(toggle).toBeChecked({ checked });
  }
  // 开关与左侧文字之间至少留有 16px 间隔。
  await toggle.scrollIntoViewIfNeeded();
  const box = (await toggle.boundingBox())!;
  await toggle.page().mouse.click(box.x - 8, box.y + box.height / 2);
  await expect(toggle).toBeChecked({ checked });
}
