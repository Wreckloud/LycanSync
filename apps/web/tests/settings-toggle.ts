import { expect, type Locator } from '@playwright/test';

export async function expectPassiveToggleRow(toggle: Locator) {
  await expect(toggle).toBeEnabled();
  const checked = await toggle.isChecked();
  const row = toggle.locator('..');
  const copy = row.locator(':scope > span');
  // 观看窗口的说明也在 span 里，点第一行单独验证标题。
  await copy.click({ position: { x: 5, y: 7 } });
  await expect(toggle).toBeChecked({ checked });
  const description = copy.locator('small');
  if (await description.count()) {
    await description.click();
    await expect(toggle).toBeChecked({ checked });
  }
  await toggle.scrollIntoViewIfNeeded();
  const text = (await copy.boundingBox())!;
  const box = (await toggle.boundingBox())!;
  const gap = box.x - text.x - text.width;
  expect(gap).toBeGreaterThan(0);
  await toggle.page().mouse.click(box.x - gap / 2, box.y + box.height / 2);
  await expect(toggle).toBeChecked({ checked });
}
