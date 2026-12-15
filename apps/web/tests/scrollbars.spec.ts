import { expect, test } from '@playwright/test';

test('滚动区在淡入期间卸载后不再启动淡出', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/src/main.ts*', route => route.fulfill({ contentType: 'text/javascript', body: `
    import '/src/styles.css';
    import '/src/styles/scrollbars.ts';
  ` }));
  await page.goto('/');
  const count = await page.evaluate(async () => {
    const panel = document.createElement('div');
    document.body.append(panel);
    panel.dispatchEvent(new AnimationEvent('animationstart', { animationName: 'scrollbar-needed', bubbles: true }));
    const [fade] = panel.getAnimations();
    const finished = new Promise<void>(resolve => fade.addEventListener('finish', () => resolve(), { once: true }));
    panel.remove();
    fade.finish();
    await finished;
    return panel.getAnimations().length;
  });
  expect(errors).toEqual([]);
  expect(count).toBe(0);
});
