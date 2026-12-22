import { test, expect } from '@playwright/test';

test.setTimeout(15_000);

test.beforeEach(async ({ page }) => {
  // 只挂载生产选择器，来源为受控数据，不连接房间或访问采集设备。
  await page.route('**/src/main.ts*', async (route) => {
    const original = await (await route.fetch()).text();
    const vuePath = original.match(/from ["']([^"']*\/vue\.js[^"']*)["']/)?.[1];
    if (!vuePath) throw new Error('未找到 Vite Vue 模块');
    await route.fulfill({ contentType: 'text/javascript', body: `
import { createApp, ref, h } from ${JSON.stringify(vuePath)};
import ScreenSharePicker from '/src/components/ScreenSharePicker.vue';
import DialogTransition from '/src/components/DialogTransition.vue';
import '/src/styles.css';
createApp({ components: { ScreenSharePicker }, setup() {
  const open = ref(false), quality = ref('standard'), sourceType = ref('window'), shareAudio = ref(true);
  const selectedId = ref(''), error = ref(''), confirmed = ref(false);
  const minimized = ref(false);
  const confirmedSettings = ref(null);
  const image = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#22374d"/></svg>');
  const sources = [{ id:'window:1:0', name:'测试窗口', type:'window', thumbnail:image },
    { id:'window:1:1', name:'游戏窗口', type:'window', thumbnail:image },
    { id:'window:1:2', name:'长名称窗口的预览区域保持相同大小', type:'window', thumbnail:image },
    { id:'monitor:1:0', name:'屏幕 1', type:'screen', thumbnail:image }];
  window.pickerTest = { fail: () => { error.value = '来源读取失败'; }, recover: () => { error.value = ''; },
    setMinimized: value => { minimized.value = value; },
    confirmed: () => confirmed.value,
    settings: () => confirmedSettings.value };
  return () => h('div', [h('button', { onClick: () => { open.value=true; } }, '打开选择器'),
    h('button', '背景按钮'), h(DialogTransition, null, { default: () => open.value ? h(ScreenSharePicker, {
      sources:sources.filter(source => source.type === sourceType.value).map(source => source.id === 'window:1:0' && minimized.value
        ? { ...source, thumbnail: undefined, minimized: true } : source), sourceType:sourceType.value, quality:quality.value, shareAudio:shareAudio.value,
      selectedId:selectedId.value, audioMode:'process', audioReady:true, audioFailed:false, loading:false,
      error:error.value, notice:'',
      'onUpdate:sourceType': value => {sourceType.value=value;selectedId.value='';},
      'onUpdate:quality': value => {quality.value=value;}, 'onUpdate:shareAudio': value => {shareAudio.value=value;},
      onChoose:value => {selectedId.value=value;}, onClose:() => {open.value=false;},
      onConfirm:settings => {confirmedSettings.value=settings;confirmed.value=true;open.value=false;}
    }) : null })]);
}}).mount('#root');
` });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '打开选择器' }).click();
  await expect(page.locator('.dialog-backdrop')).toHaveCSS('opacity', '1');
});

test('画质滑块支持跨项动画和键盘切换，缩放后仍对齐当前选项', async ({ page }) => {
  const presets = page.getByRole('tablist', { name: '共享画质' });
  const standard = presets.getByRole('tab', { name: '标准', exact: true });
  await standard.focus();
  await page.keyboard.press('Home');
  await expect(presets.getByRole('tab', { name: '省流', exact: true })).toBeFocused();
  await expect(page.locator('.capture-quality-description')).toContainText('720p · 30 FPS · 上限 2.5 Mbps');
  await page.keyboard.press('ArrowRight');
  await expect(standard).toBeFocused();
  await expect(page.locator('.capture-quality-description')).toContainText('1080p · 60 FPS · 上限 8 Mbps');
  await page.keyboard.press('ArrowRight');
  await expect(presets.getByRole('tab', { name: '高码率', exact: true })).toBeFocused();
  await expect(page.locator('.capture-quality-description')).toContainText('1080p · 60 FPS · 上限 12 Mbps');
  await expect.poll(() => presets.locator('.segmented-slider').evaluate(element => element.getAnimations().length)).toBe(0);
  const positions = await presets.getByRole('tab', { name: '省流', exact: true }).evaluate(async element => {
    const slider = element.parentElement!.querySelector('.segmented-slider')!;
    const positions = [slider.getBoundingClientRect().x];
    (element as HTMLButtonElement).click();
    for (let frame = 0; frame < 18; frame++) {
      await new Promise(requestAnimationFrame);
      positions.push(slider.getBoundingClientRect().x);
    }
    return positions;
  });
  const first = positions[0]!, last = positions.at(-1)!;
  expect(first - last).toBeGreaterThan(40);
  expect(positions.some(position => position > last + 1 && position < first - 1)).toBe(true);
  await expect(page.locator('.capture-quality-description')).toContainText('720p · 30 FPS');
  await page.setViewportSize({ width: 420, height: 720 });
  const selected = presets.getByRole('tab', { selected: true });
  const slider = presets.locator('.segmented-slider');
  await expect.poll(async () => Math.abs((await slider.boundingBox())!.x - (await selected.boundingBox())!.x)).toBeLessThan(1);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(slider).toHaveCSS('transition-duration', '0s');
  await selected.focus();
  await page.keyboard.press('End');
  await expect(presets.getByRole('tab', { name: '自定义', exact: true })).toBeFocused();
  await expect(page.getByRole('tabpanel', { name: '自定义' })).toContainText('30 FPS 优先保留细节');
});

test('普通窗口说明可能出现系统边框，一次确认后共享，窄窗口按钮可见', async ({ page }, testInfo) => {
  await page.getByRole('button', { name: '测试窗口', exact: true }).click();
  const start = page.getByRole('button', { name: '开始共享', exact: true });
  await expect(start).toBeEnabled();
  await expect(page.getByRole('dialog')).toContainText('系统边框');
  await expect(page.getByRole('button', { name: '允许边框并共享', exact: true })).toHaveCount(0);
  await page.setViewportSize({ width: 420, height: 720 });
  await expect(start).toBeInViewport();
  expect(await page.getByRole('dialog').evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('picker-window-capture.png') });
  await start.click();
  expect(await page.evaluate(() => (window as unknown as { pickerTest: { settings(): unknown } }).pickerTest.settings()))
    .toMatchObject({ hideBorder: false, windowMethod: 'auto' });
});

test('高级选项提供自动、游戏和窗口采集，重开后恢复自动且不继承手动游戏选择', async ({ page }) => {
  await page.getByRole('button', { name: '游戏窗口', exact: true }).click();
  await page.getByText('高级选项', { exact: true }).click();
  const method = page.getByLabel('窗口采集方式', { exact: true });
  await expect(method.locator('option')).toHaveText(['自动', '游戏采集', '窗口采集']);
  await method.selectOption('game');
  await page.getByRole('button', { name: '开始共享', exact: true }).click();
  expect(await page.evaluate(() => (window as unknown as { pickerTest: { settings(): unknown } }).pickerTest.settings()))
    .toMatchObject({ hideBorder: true, windowMethod: 'game' });
  await page.getByRole('button', { name: '打开选择器' }).click();
  await page.getByText('高级选项', { exact: true }).click();
  await expect(method).toHaveValue('auto');
});

test('已选窗口最小化时显示占位，恢复后重新显示缩略图', async ({ page }, testInfo) => {
  const candidate = page.getByRole('button', { name: '测试窗口', exact: true });
  await candidate.click();
  const minimize = (value: boolean) => page.evaluate(minimized => {
    (window as unknown as { pickerTest: { setMinimized(value: boolean): void } }).pickerTest.setMinimized(minimized);
  }, value);
  await minimize(true);
  await expect(candidate).toHaveAttribute('aria-pressed', 'true');
  await expect(candidate.locator('.capture-source-placeholder svg')).toBeVisible();
  await expect(candidate).toHaveAccessibleDescription('窗口已最小化');
  await expect(candidate.getByText('窗口已最小化')).toHaveCount(0);
  await expect(candidate.locator('img')).toHaveCount(0);
  await page.getByRole('dialog').screenshot({ path: testInfo.outputPath('minimized-window.png') });
  await minimize(false);
  await expect(candidate.locator('img')).toBeVisible();
  await expect(candidate).not.toHaveAttribute('aria-description');
  await expect(candidate).toHaveAttribute('aria-pressed', 'true');
});

test('三档预设与自定义切换、整屏预览、失败阻止确认和恢复', async ({ page }, testInfo) => {
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.screenshot({ path: testInfo.outputPath('picker-wide.png') });
  await expect(page.getByRole('tablist', { name: '共享画质' }).getByRole('tab')).toHaveCount(4);
  await page.getByRole('tab', { name: '高码率', exact: true }).click();
  await expect(dialog).toContainText('1080p · 60 FPS · 上限 12 Mbps');
  await page.getByRole('tab', { name: '整个屏幕', exact: true }).click();
  await expect(dialog.getByRole('button', { name: '测试窗口', exact: true })).toHaveCount(0);
  const screen = page.getByRole('button', { name: '屏幕 1', exact: true });
  await expect(screen.locator('img')).toBeVisible();
  await screen.click();
  await expect(page.getByRole('button', { name: '开始共享', exact: true })).toBeEnabled();
  await page.evaluate(() => (window as unknown as { pickerTest: { fail(): void } }).pickerTest.fail());
  await expect(page.getByRole('button', { name: '开始共享', exact: true })).toBeDisabled();
  await page.evaluate(() => (window as unknown as { pickerTest: { recover(): void } }).pickerTest.recover());
  await page.getByRole('button', { name: '开始共享', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { pickerTest: { confirmed(): boolean } }).pickerTest.confirmed())).toBe(true);
});

test('左下取消、Esc、焦点隔离与窄窗口布局', async ({ page }, testInfo) => {
  const dialog = page.getByRole('dialog');
  const close = dialog.getByRole('button', { name: '取消', exact: true });
  await expect(dialog).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(page.getByRole('checkbox', { name: '共享音频', exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('tab', { name: '应用窗口', exact: true })).toBeFocused();
  expect(await page.locator('#root').evaluate((element) => (element as HTMLElement).inert)).toBe(true);
  await page.setViewportSize({ width: 420, height: 720 });
  expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await expect(page.getByRole('button', { name: '开始共享', exact: true })).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath('picker-narrow.png') });
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('button', { name: '打开选择器' })).toBeFocused();
  expect(await page.locator('#root').evaluate((element) => (element as HTMLElement).inert)).toBe(false);
  await page.getByRole('button', { name: '打开选择器' }).click();
  await close.click();
  await expect(dialog).toHaveCount(0);
});
