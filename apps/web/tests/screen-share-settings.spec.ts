import { expect, test } from '@playwright/test';

declare global {
  interface Window {
    shareSettingsTest: { active: boolean; sharedAudio: boolean; rejectChange: boolean;
      rtc: { screenShareActive: boolean; screenShareQualityBusy: boolean; currentScreenShareAudioMode: string; notice: string } };
  }
}

test.beforeEach(async ({ page }) => {
  // 仅挂载设置组件与模拟的共享状态，不创建采集、音频或网络会话。
  await page.route(url => url.pathname.startsWith('/api/'), route => route.abort());
  await page.route('**/src/main.ts*', async route => {
    const original = await (await route.fetch()).text();
    const vuePath = original.match(/from ["']([^"']*\/vue\.js[^"']*)["']/)?.[1];
    if (!vuePath) throw new Error('未找到 Vite Vue 模块');
    await route.fulfill({ contentType: 'text/javascript', body: `
import { createApp, h, reactive } from ${JSON.stringify(vuePath)};
import ScreenShareSettings from '/src/components/settings/ScreenShareSettings.vue';
import { readScreenShareQuality, saveScreenShareQuality } from '/src/rtc/screenShareQuality.ts';
import '/src/styles.css';
import '/src/settings/settings.css';
window.lycanDesktop = { getCaptureAccess: async () => ({ enabled: false, available: true }) };
createApp({ setup() {
  const state = reactive({ active:true, sharedAudio:true, rejectChange:false, allowScreenAnnotations:true, showDesktopAnnotations:true,
    ...readScreenShareQuality(), rtc:{ screenShareActive:false, screenShareQualityBusy:false, screenShareSourceBusy:false,
      busySources:[], currentScreenShareAudioMode:'process', screenShareAudioRestricted:false, screenShareNeedsFrameRateRecovery:false, notice:'' } });
  window.shareSettingsTest = state;
  return () => h('main', { style:'padding:24px;max-width:868px;margin:auto' }, [h(ScreenShareSettings, {
    desktop:true, allowScreenAnnotations:state.allowScreenAnnotations, showDesktopAnnotations:state.showDesktopAnnotations,
    changeScreenAnnotations:enabled => { state.allowScreenAnnotations=enabled; },
    changeDesktopAnnotations:visible => { state.showDesktopAnnotations=visible; },
    active:state.active, rtc:state.rtc, sharedAudio:state.sharedAudio, quality:state.quality, customQuality:state.customQuality,
    changeQuality:async (quality, custom) => {
      if (state.rejectChange) return false;
      saveScreenShareQuality(quality, custom); state.quality=quality; state.customQuality=custom; return true;
    },
    changeAudio:async enabled => { if (state.rejectChange) return false; state.sharedAudio=enabled; return true; }
  })]);
}}).mount('#root');` });
  });
  await page.goto('/');
});

test('共享默认画质、自定义参数与光标保存后恢复', async ({ page }, testInfo) => {
  const presets = page.getByRole('group', { name: '共享画质' });
  await expect(presets.getByRole('button', { name: '标准', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await presets.getByRole('button', { name: '自定义', exact: true }).click();
  await page.getByLabel('分辨率上限').selectOption('1440');
  await page.getByLabel('目标帧率').selectOption('120');
  await page.getByRole('button', { name: '码率设置' }).click();
  await page.getByLabel('主画面码率上限').fill('25');
  await page.getByRole('button', { name: '应用', exact: true }).click();
  const cursor = page.getByRole('checkbox', { name: /隐藏共享画面中的光标/ });
  await cursor.check();
  await page.reload();
  await expect(presets.getByRole('button', { name: '自定义', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByLabel('分辨率上限')).toHaveValue('1440');
  await expect(page.getByLabel('目标帧率')).toHaveValue('120');
  await page.getByRole('button', { name: '码率设置' }).click();
  await expect(page.getByRole('button', { name: '恢复推荐' })).toBeVisible();
  const controls = page.locator('.segmented-control button, .custom-share-quality :is(select, input, button)');
  const brightness = () => controls.evaluateAll(nodes => nodes.map(node => getComputedStyle(node).opacity));
  const beforeSave = await brightness();
  await page.evaluate(() => { window.shareSettingsTest.rtc.screenShareQualityBusy = true; });
  await expect(page.getByLabel('目标帧率')).toBeDisabled();
  expect(await brightness()).toEqual(beforeSave);
  await page.evaluate(() => { window.shareSettingsTest.rtc.screenShareQualityBusy = false; });
  await expect(page.getByRole('button', { name: '码率设置' })).toContainText('25 Mbps');
  await expect(cursor).toBeChecked();
  await page.setViewportSize({ width: 800, height: 720 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(800);
  await page.screenshot({ path: testInfo.outputPath('share-settings.png') });
});

test('共享中切换失败保持实际状态，重试可恢复，重复点击当前画质不报错', async ({ page }) => {
  await page.evaluate(() => { window.shareSettingsTest.rtc.screenShareActive = true; window.shareSettingsTest.rejectChange = true; });
  const current = page.getByRole('button', { name: '标准', exact: true });
  const economy = page.getByRole('button', { name: '省流', exact: true });
  await current.click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await economy.click();
  await expect(current).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('alert')).toContainText('保留原画质');
  const audio = page.getByRole('checkbox', { name: '共享声音', exact: true });
  await audio.click();
  await expect(audio).toBeChecked();
  await expect(page.getByText('共享声音未能切换，请重试。')).toBeVisible();
  await page.evaluate(() => { window.shareSettingsTest.rejectChange = false; });
  await economy.click();
  await expect(economy).toHaveAttribute('aria-pressed', 'true');
  await audio.uncheck();
  await expect(audio).not.toBeChecked();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('未开始共享时不提供跨会话的声音开关', async ({ page }) => {
  await expect(page.getByRole('checkbox', { name: '共享声音', exact: true })).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: /隐藏共享画面中的光标/ })).toBeVisible();
});
