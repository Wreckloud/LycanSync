import { expect, test } from '@playwright/test';

test('画笔练习区双方同时渐隐，切换保留立即恢复清晰', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/controls-preview.html#annotation');
  await page.getByRole('button', { name: '队友视角' }).click();
  const map = page.locator('.annotation-preview-map.is-drawing');
  const box = (await map.boundingBox())!;
  await page.mouse.move(box.x + box.width * .2, box.y + box.height * .4);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * .7, box.y + box.height * .5, { steps: 20 });
  await page.mouse.up();
  const lines = page.locator('.annotation-preview-map g.is-fading');
  await expect(lines).toHaveCount(2);
  const paths = await lines.locator('.annotation-preview-line').evaluateAll(nodes => nodes.map(node => node.getAttribute('d')));
  expect(paths[0]).toBeTruthy();
  expect(paths[1]).toBe(paths[0]);
  await lines.evaluateAll(groups => {
    const animations = groups.map(group => group.getAnimations()[0]!);
    const time = animations[0]!.effect!.getTiming().delay! + 500;
    for (const animation of animations) {
      animation.pause();
      animation.currentTime = time;
    }
  });
  for (const opacity of await lines.evaluateAll(groups => groups.map(g => Number(getComputedStyle(g).opacity)))) {
    expect(opacity).toBeCloseTo(.5, 1);
  }
  await page.getByRole('button', { name: '保留', exact: true }).click();
  await expect(lines).toHaveCount(0);
  const kept = page.locator('.annotation-preview-map g:has(> .annotation-preview-line)');
  await expect(kept).toHaveCount(2);
  for (const group of await kept.all()) await expect(group).toHaveCSS('opacity', '1');
});
