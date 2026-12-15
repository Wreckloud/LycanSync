import { expect, test } from '@playwright/test';

test('账号资料卡预览与本机识别分开，隐身提示覆盖所有设备', async ({ page }, testInfo) => {
  const state = { runId: null, canMigrate: false, privacyVersion: 1, invisible: false, showActivity: true,
    showLastOnline: false, status: 'ONLINE', activityName: '最终幻想14', activityType: 'GAME',
    activityStartedAt: '2026-12-15T08:00:00Z' };
  await page.route(url => url.pathname.startsWith('/api/'), route => route.fulfill({ status: 503 }));
  await page.route('**/api/rtc/voice-time', route => route.fulfill({ json: { seconds: 7200 } }));
  await page.route('**/api/presence/state', route => route.fulfill({ json: state }));
  await page.route('**/api/presence/device', route => route.fulfill({ json: state }));
  await page.route('**/api/presence/privacy', route => {
    const update = route.request().postDataJSON();
    Object.assign(state, update, { privacyVersion: state.privacyVersion + 1,
      status: update.invisible ? 'OFFLINE' : 'ONLINE' });
    return route.fulfill({ json: state });
  });
  await page.route('**/src/main.ts*', async route => {
    const original = await (await route.fetch()).text();
    const vuePath = original.match(/from ["']([^"']*\/vue\.js[^"']*)["']/)?.[1];
    if (!vuePath) throw new Error('未找到 Vite Vue 模块');
    await route.fulfill({ contentType: 'text/javascript', body: `
import { createApp, ref, h } from ${JSON.stringify(vuePath)};
import ActivitySettings from '/src/components/settings/ActivitySettings.vue';
import '/src/styles.css';
import '/src/settings/settings.css';
import { setMultiDeviceEnabled } from '/src/auth/multiDevice.ts';
import { useActivityMappings } from '/src/settings/useActivityMappings.ts';
import { useOwnPresence } from '/src/presence/useOwnPresence.ts';
setMultiDeviceEnabled(true);
createApp({ setup() {
  const visibility = { showActivity: ref(true), showLastOnline: ref(true) };
  const bridge = {
    getServerSettings: async () => ({ apiUrl: location.origin }),
    getSystemIdleState: async () => ({ state: 'idle', idleSeconds: 600 }),
    getCurrentActivity: async () => ({ type: 'MUSIC', name: '本机音乐', startedAt: new Date().toISOString() }),
    onActivityChange: () => () => {},
    listActivityWindows: async () => [],
    configureActivityMappings: async () => {}
  };
  const own = useOwnPresence('test', visibility, bridge);
  const mappings = useActivityMappings('test', bridge, localStorage);
  own.startPresenceHeartbeat();
  return () => h('main', { style: 'padding:32px;max-width:1000px;margin:auto' }, [h(ActivitySettings, {
    user: { id: 'test', nickname: '测试成员', avatar: '', administrator: false },
    desktop: true, active: true, activity: own.currentActivity.value, publicActivity: own.sharedActivity.value,
    presenceMode: own.presenceMode.value, presenceReady: own.presenceReady.value, status: own.publicPresenceStatus.value,
    onPresenceMode: own.changePresenceMode, showActivity: visibility.showActivity.value,
    onVisibility: own.device.setShowActivity, showLastOnline: visibility.showLastOnline.value,
    onLastOnlineVisibility: own.device.setShowLastOnline, error: own.presencePreferenceError.value, mappings,
  })]);
} }).mount('#root');
` });
  });
  await page.goto('/');
  const preview = page.getByRole('region', { name: '资料卡预览' });
  await expect(preview).toContainText('正在玩 最终幻想14');
  await expect(page.locator('.activity-current')).toContainText('当前识别：本机音乐');
  await expect(page.locator('#activity-presence-description')).toContainText('所有设备');
  await expect(preview).toContainText('累计已与朋友开黑了 2 小时');
  await page.locator('main').screenshot({ path: testInfo.outputPath('account-device-presence.png'), animations: 'disabled' });
  await page.getByRole('button', { name: '隐身', exact: true }).click();
  await expect(preview).not.toContainText('正在玩');
  await expect(page.locator('.activity-current')).toContainText('当前识别：本机音乐');
  await page.getByRole('checkbox', { name: '显示动态', exact: true }).uncheck();
  await expect.poll(() => state.showActivity).toBe(false);
  await page.setViewportSize({ width: 420, height: 850 });
  await expect(page.locator('#activity-presence-description')).toContainText('语音名单');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.locator('main').screenshot({ path: testInfo.outputPath('account-device-invisible.png'), animations: 'disabled' });
});
