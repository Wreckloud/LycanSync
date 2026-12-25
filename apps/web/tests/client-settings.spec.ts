import { expect, test } from '@playwright/test';
import notes from '../release-notes.json' with { type: 'json' };

const nextVersion = notes.version.replace(/\d+$/, patch => String(Number(patch) + 1));

test('客户端按应用、系统、聊天布局、日志、缓存排列，诊断选项可收起且不改变系统偏好', async ({ page }, testInfo) => {
  await page.route(url => url.pathname.startsWith('/api/'), route => route.abort());
  await page.route('**/src/main.ts*', async route => {
    const original = await (await route.fetch()).text();
    const vuePath = original.match(/from ["']([^"']*\/vue\.js[^"']*)["']/)?.[1];
    if (!vuePath) throw new Error('未找到 Vite Vue 模块');
    await route.fulfill({ contentType: 'text/javascript', body: `
import { createApp, h, ref } from ${JSON.stringify(vuePath)};
import ClientSettings from '/src/components/settings/ClientSettings.vue';
import '/src/styles.css';
import '/src/settings/settings.css';
const calls = ref([]);
let updateListener;
let offerUpdate = false;
let failNext = false;
let autoUpdate = true;
let finishTraySave;
let finishReading;
const reading = new Promise(resolve => { finishReading = resolve; });
const defaultPath = ['D:', 'LycanSync', 'data', 'exports'].join(String.fromCharCode(92));
const customPath = ['E:', '游戏记录', '语音日志'].join(String.fromCharCode(92));
let logPath = defaultPath;
let chooseAttempts = 0;
window.lycanDesktop = {
  saveDirectory: async (kind, action) => {
    if (kind !== 'diagnostics') throw new Error('目录类型错误');
    if (action === 'choose' && ++chooseAttempts > 1) logPath = customPath;
    if (action === 'reset') logPath = defaultPath;
    if (action === 'open') calls.value.push('open:'+logPath);
    return { path:logPath, defaultPath, isDefault:logPath === defaultPath, restored:action === 'read' };
  },
  getAutoStart: async () => { await reading; return { supported:true, enabled:false }; },
  getTraySettings: async () => { await reading; return { supported:true, enabled:true, error:'' }; },
  setAutoStart: async () => { throw new Error('不应修改开机启动'); },
  setCloseToTray: enabled => new Promise(resolve => {
    finishTraySave = () => resolve({ supported:true, enabled, error:'' });
  }),
  getUpdateState: async () => { await reading; return { phase:'ready', version:'${notes.version}', supported:true, autoUpdate, message:'' }; },
  setAutoUpdate: async enabled => {
    autoUpdate = enabled;
    calls.value.push('autoUpdate:'+enabled);
    return { phase:'ready', version:'${notes.version}', supported:true, autoUpdate, message:'' };
  },
  onUpdateState: callback => { updateListener = callback; return () => { updateListener = undefined; }; },
  checkUpdates: async () => {
    calls.value.push('check');
    const state = { phase:'ready', version:'${notes.version}', supported:true, autoUpdate };
    if (failNext) {
      failNext = false;
      return { ...state, error:true, message:'无法检查更新，请检查网络后重试。' };
    }
    return offerUpdate ? { ...state, nextVersion:'${nextVersion}', message:'发现新版本',
      releaseNotes:'狼王的 12 张贴纸全部到齐了。\\n鼠标停在贴纸上，就能看到它的名字。\\n点击左下角的语音状态，就能回到通话所在的群。' }
      : { ...state, message:'当前已是最新版本' };
  },
  restartForUpdate: () => {
    calls.value.push('install');
    updateListener({ phase:'installing', version:'${notes.version}', supported:true, message:'正在安装更新，完成后将自动打开 LycanSync…' });
    return new Promise(() => {});
  },
  openExternal: async url => { calls.value.push(url); },
};
createApp({ setup() {
  const active = ref(true);
  const report = {
    automaticUpload:{ available:ref(true), enabled:ref(true), error:ref(''),
      setEnabled:enabled => { report.automaticUpload.enabled.value=enabled; } },
    recording:ref(true), automaticEnabled:ref(true), reason:ref(''), error:ref(''), saving:ref(false), notes:ref(''), latest:ref(null),
    savedReport:ref({ kind:'screen-media', endedAt:'2026-11-14T00:00:00Z', bytes:4096, clientVersion:'0.4.19' }),
    savedSizeBytes:ref(4096), persistenceError:ref(''), problemMarkers:ref([]),
    setViewing:open => { calls.value.push('view:'+open); }, setAutomatic:enabled => { report.automaticEnabled.value=enabled;report.recording.value=enabled; },
    exportStatus:ref(''), save:async notes => { calls.value.push('export:'+notes); report.exportStatus.value='已导出'; },
    upload:async (notes = '') => { calls.value.push('upload:'+notes); report.exportStatus.value='日志已上传给服主。'; },
  };
  return () => h('main', { style:'padding:24px;max-width:868px;margin:auto' }, [
    h(ClientSettings,{ desktop:true,active:active.value,userId:'client-layout-test',room:null,report,
      onOpenAbout:()=>calls.value.push('open:about') }),
    h('button',{onClick:()=>{active.value=!active.value;}},'切换测试页'),
    h('button',{onClick:()=>finishReading()},'完成系统设置读取'),
    h('button',{onClick:()=>finishTraySave()},'完成托盘保存'),
    h('button',{onClick:()=>{failNext=true;}},'模拟检查失败'),
    h('button',{onClick:()=>{offerUpdate=true;}},'模拟发现新版'),
    h('output',{'data-testid':'calls'},calls.value.join('|')),
  ]);
} }).mount('#root');` });
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 2 })).toHaveText(['应用信息', '系统设置', '聊天布局', '应用日志', '本地缓存']);
  const preferences = page.getByRole('checkbox', { name: /^(自动更新|开机自动启动|关闭时收起到托盘)$/ });
  await expect(preferences).toHaveCount(0);
  await expect(page.locator('.client-settings')).not.toContainText('—');
  await page.getByRole('button', { name: '完成系统设置读取' }).click();
  await expect(preferences).toHaveCount(3);
  await expect(page.locator('.app-details strong')).toHaveText(`LycanSync · ${notes.version}`);
  const authorLink = page.getByRole('link', { name: 'Wreckloud', exact: true });
  await expect(authorLink).toHaveAttribute('href', 'https://space.bilibili.com/177822535');
  const authorIcon = await authorLink.evaluate(link => getComputedStyle(link, '::before').maskImage);
  expect(authorIcon).toContain('bilibili.svg');
  expect(await page.getByRole('link', { name: '@Airthead' })
    .evaluate(link => getComputedStyle(link, '::before').maskImage)).toBe(authorIcon);
  await expect.poll(() => page.locator('.app-icon').evaluate((icon: HTMLImageElement) => icon.naturalWidth)).toBeGreaterThan(0);
  await page.locator('.settings-block').filter({ has: page.getByRole('heading', { name: '应用信息' }) })
    .screenshot({ path: testInfo.outputPath('app-brand.png') });
  const autoUpdates = page.getByRole('checkbox', { name: '自动更新', exact: true });
  await expect(autoUpdates).toBeChecked();
  await expect(page.getByTestId('calls')).toHaveText('');
  await autoUpdates.uncheck();
  await expect(page.getByTestId('calls')).toHaveText('autoUpdate:false');
  await page.getByRole('button', { name: '切换测试页', exact: true }).click();
  await page.getByRole('button', { name: '切换测试页', exact: true }).click();
  await expect(autoUpdates).not.toBeChecked();
  await expect(page.getByTestId('calls')).toHaveText('autoUpdate:false');
  await expect(page.getByRole('checkbox', { name: '开机自动启动', exact: true })).not.toBeChecked();
  const closeToTray = page.getByRole('checkbox', { name: '关闭时收起到托盘', exact: true });
  await expect(closeToTray).toBeChecked();
  const chatNotifications = page.getByRole('checkbox', { name: '桌面消息通知', exact: true });
  const systemSettings = page.locator('.settings-block').filter({ has: page.getByRole('heading', { name: '系统设置' }) });
  await expect(chatNotifications).toBeChecked();
  await systemSettings.screenshot({ path: testInfo.outputPath('desktop-notifications-on.png'), animations: 'disabled' });
  await closeToTray.click();
  await expect(closeToTray).toBeDisabled();
  await expect(systemSettings.getByRole('status')).toContainText('正在保存托盘设置');
  await expect(closeToTray).toBeChecked();
  await systemSettings.screenshot({ path: testInfo.outputPath('tray-saving.png'), animations: 'disabled' });
  await page.getByRole('button', { name: '完成托盘保存' }).click();
  await expect(closeToTray).not.toBeChecked();
  await expect(closeToTray).toBeEnabled();
  await expect(systemSettings.getByRole('status')).not.toContainText('正在保存');
  await chatNotifications.uncheck();
  expect(await page.evaluate(() => localStorage.getItem('lycansync.desktop-chat-notifications.v1'))).toBe('false');
  await expect(page.getByRole('checkbox', { name: '自动记录诊断', exact: true })).toBeHidden();
  const exportReport = page.getByRole('button', { name: '导出全部报告', exact: true });
  await expect(exportReport).toBeHidden();
  await page.locator('.diagnostic-report-settings').screenshot({ path: testInfo.outputPath('app-logs.png') });
  const allowRequest = page.getByRole('checkbox', { name: /自动发送诊断摘要/ });
  await expect(allowRequest).toBeChecked();
  await allowRequest.uncheck();
  await expect(allowRequest).not.toBeChecked();
  await expect(page.getByTestId('calls')).not.toContainText('upload');
  await page.getByRole('button', { name: '上传最新日志', exact: true }).click();
  await expect(page.getByTestId('calls')).toContainText('upload');
  const check = page.getByRole('button', { name: '检查更新', exact: true });
  const update = page.getByRole('dialog', { name: '检查更新' });
  await check.click();
  await expect(update).toContainText('正在检查更新…');
  await update.screenshot({ path: testInfo.outputPath('checking.png'), animations: 'disabled' });
  await expect(update).toContainText('当前已是最新版本');
  await expect(update).toContainText(notes.changes[0]);
  await update.screenshot({ path: testInfo.outputPath('latest.png'), animations: 'disabled' });
  await page.keyboard.press('Escape');
  await expect(check).toBeFocused();
  await page.getByRole('button', { name: '模拟检查失败' }).click();
  await check.click();
  await expect(update.getByRole('alert')).toContainText('无法检查更新');
  await update.screenshot({ path: testInfo.outputPath('failed.png'), animations: 'disabled' });
  await update.getByRole('button', { name: '重新检查' }).click();
  await expect(update).toContainText('当前已是最新版本');
  await update.getByRole('button', { name: '关闭' }).click();
  await expect(update).toBeHidden();
  const dialog = page.getByRole('dialog', { name: '诊断报告' });
  await expect(dialog).toBeHidden();
  await page.getByRole('button', { name: '展开诊断选项', exact: true }).click();
  const collapseLogs = page.getByRole('button', { name: '收起诊断选项', exact: true });
  await expect(collapseLogs).toHaveAttribute('aria-expanded', 'true');
  expect(await collapseLogs.evaluate(button => Boolean(button.previousElementSibling?.classList.contains('expand-section')))).toBe(true);
  const location = page.getByRole('group', { name: '手动导出位置' });
  const choose = location.getByRole('button', { name: /^更改手动导出位置/ });
  const reset = location.getByRole('button', { name: '恢复默认' });
  await expect(choose).toContainText('exports');
  await expect(location.getByRole('status')).toHaveText('原保存位置配置已损坏，已恢复默认位置。');
  await location.screenshot({ path: testInfo.outputPath('logs-restored.png'), animations: 'disabled' });
  await choose.click();
  await expect(reset).toBeHidden();
  await choose.click();
  await expect(choose).toContainText('语音日志');
  await expect(location.getByRole('status')).toHaveCount(0);
  await location.getByRole('button', { name: '打开文件夹' }).click();
  await expect(page.getByTestId('calls')).toContainText('open:E:');
  await location.screenshot({ path: testInfo.outputPath('logs-directory.png') });
  await reset.click();
  const confirmation = location.getByRole('group', { name: '恢复默认保存位置？' });
  await expect(confirmation).toContainText('已有文件保留在原处');
  await expect(confirmation).toContainText('exports');
  await expect(choose).toBeHidden();
  const cancelReset = confirmation.getByRole('button', { name: '取消' });
  await expect(cancelReset).toBeFocused();
  const restore = confirmation.getByRole('button', { name: '恢复默认' });
  const [cancelBox, restoreBox] = await Promise.all([cancelReset.boundingBox(), restore.boundingBox()]);
  expect(cancelBox!.x).toBeLessThan(restoreBox!.x);
  await confirmation.screenshot({ path: testInfo.outputPath('restore-directory.png'), animations: 'disabled' });
  await cancelReset.click();
  await expect(choose).toContainText('语音日志');
  await expect(reset).toBeFocused();
  await reset.click();
  await page.keyboard.press('Escape');
  await expect(choose).toContainText('语音日志');
  await expect(reset).toBeFocused();
  await reset.click();
  await restore.click();
  await expect(reset).toBeHidden();
  await expect(choose).toContainText('exports');
  await expect(choose).toBeFocused();
  await exportReport.click();
  await expect(page.getByTestId('calls')).toContainText('export:');
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('checkbox', { name: '自动记录诊断', exact: true })).toBeChecked();
  await expect(page.getByRole('button', { name: '查看媒体诊断', exact: true })).toBeDisabled();
  await page.locator('.diagnostic-report-settings').screenshot({ path: testInfo.outputPath('app-logs-options.png') });
  await page.getByRole('textbox', { name: /问题说明/ }).fill('共享卡顿');
  await exportReport.click();
  await expect(page.getByTestId('calls')).toContainText('export:共享卡顿');
  await page.getByRole('button', { name: '上传最新日志' }).click();
  await expect(page.getByTestId('calls')).toContainText('upload:共享卡顿');
  await expect(dialog).toBeHidden();
  await collapseLogs.click();
  await expect(exportReport).toBeHidden();
  await expect(page.getByRole('button', { name: '上传最新日志', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '切换测试页', exact: true }).click();
  await page.getByRole('button', { name: '切换测试页', exact: true }).click();
  await expect(dialog).toBeHidden();
  await page.setViewportSize({ width: 600, height: 820 });
  await expect(chatNotifications).not.toBeChecked();
  await systemSettings.screenshot({ path: testInfo.outputPath('desktop-notifications-off-narrow.png'), animations: 'disabled' });
  await page.getByRole('button', { name: '展开诊断选项', exact: true }).click();
  await expect(choose).toContainText('exports');
  await expect(page.locator('main')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(600);
  await page.screenshot({ path: testInfo.outputPath('client-settings-narrow.png'), fullPage: true });
  await authorLink.click();
  await expect(page.getByTestId('calls')).toContainText('https://space.bilibili.com/177822535');
  await page.getByRole('button', { name: '关于', exact: true }).click();
  await expect(page.getByTestId('calls')).toContainText('open:about');
  await page.getByRole('button', { name: '模拟发现新版' }).click();
  await page.getByRole('button', { name: '检查更新', exact: true }).click();
  await expect(update).toContainText(`发现新版本 ${nextVersion}`);
  await expect(update).toContainText('狼王的 12 张贴纸');
  await expect(page.getByTestId('calls')).not.toContainText('install');
  await update.screenshot({ path: testInfo.outputPath('update-confirm.png'), animations: 'disabled' });
  await page.getByRole('button', { name: '立即更新', exact: true }).click();
  await expect(update).toBeHidden();
  await expect(page.getByTestId('calls')).toContainText('install');
});
