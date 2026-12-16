import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { testUser } from './fixtures/authenticatedRtc';

test('音效配置可切换、复制和独立保存，导入的提示音仅在本机播放', async ({ page }, testInfo) => {
  const user = testUser();
  const api: Record<string, unknown> = {
    '/api/auth/options': { mode: 'invite', qqAvailable: false },
    '/api/system/initialization': { initialized: true },
    '/api/auth/me': user, '/api/groups': [], '/api/rtc/room-occupancies': [], '/api/rtc/voice-time': { seconds: 0 },
  };
  const uploads: string[] = [];
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/presence/heartbeat' || path === '/api/chat/activity') return route.fulfill({ status: 204 });
    if (route.request().method() === 'POST') uploads.push(path);
    return path in api ? route.fulfill({ json: api[path] }) : route.fulfill({ status: 404 });
  });
  // 用真实解码器，输出到无声设备。每次实际启动播放时计数。
  await page.addInitScript(() => {
    const prototype = AudioContext.prototype as AudioContext & { setSinkId: (id: { type: string }) => Promise<void> };
    const setSinkId = prototype.setSinkId;
    prototype.setSinkId = function () { return setSinkId.call(this, { type: 'none' }); };
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      start.apply(this, args);
      document.body.dataset.starts = String(Number(document.body.dataset.starts ?? 0) + 1);
    };
  });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const select = page.getByRole('combobox', { name: '提示音配置', exact: true });
  const microphone = page.getByRole('combobox', { name: '麦克风静音音效' });
  const open = async () => {
    await page.goto('/');
    await button('设置').click();
    await button('音效').click();
  };
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open();
  await expect(select).toHaveValue('default');
  await page.screenshot({ path: testInfo.outputPath('default.png'), animations: 'disabled' });
  await select.click();
  await page.screenshot({ path: testInfo.outputPath('options.png'), animations: 'disabled' });
  await page.keyboard.press('Escape');
  await expect(select.locator('option')).toHaveText(['Google Material Design', '新建配置…']);
  await expect(button('整套试听')).toHaveCount(0);
  await expect(button('新建')).toHaveCount(0);
  await button('试听麦克风静音').click();
  await expect(page.locator('body')).toHaveAttribute('data-starts', '1');
  await expect(button('试听麦克风静音')).toBeVisible();
  await select.selectOption({ label: '新建配置…' });
  await button('取消').click();
  await expect(select).toHaveValue('default');
  await button('另存为').click();
  await page.getByLabel('配置名称').fill('夜间语音');
  await button('保存').click();
  await expect(microphone).toHaveValue('material/navigation_backward-selection-minimal.ogg');
  await expect(microphone.locator('option')).toHaveCount(8);
  await expect(microphone.locator('option[value^="material/"]')).toHaveCount(8);
  await microphone.selectOption('material/navigation_hover-tap.ogg');
  await button('试听麦克风静音').click();
  await expect(page.locator('body')).toHaveAttribute('data-starts', '2');
  await expect(select.locator('option').last()).toHaveText('新建配置…');
  await page.getByRole('button', { name: /本机音效库/ }).click();
  const file = { name: '轻提示.wav', mimeType: 'audio/wav', buffer: readFileSync('public/sounds/material/navigation_forward-selection-minimal-short.wav') };
  const picker = page.getByLabel('选择本机提示音');
  await picker.setInputFiles({ ...file, buffer: Buffer.from('invalid') });
  await expect(page.getByText(/无法解码/)).toBeVisible();
  await picker.setInputFiles(file);
  await microphone.selectOption('local:' + file.name);
  await expect(button('移除轻提示.wav')).toBeDisabled();
  await page.getByRole('checkbox', { name: '成员离开语音' }).uncheck();
  await page.screenshot({ path: testInfo.outputPath('custom.png'), animations: 'disabled' });
  await button('试听轻提示.wav').click();
  await expect(page.locator('body')).toHaveAttribute('data-starts', '3');
  await picker.setInputFiles(file);
  await expect(page.getByText(/已有同名提示音/)).toBeVisible();
  await open();
  await expect(microphone).toHaveValue('local:' + file.name);
  await button('试听麦克风静音').click();
  await expect(page.locator('body')).toHaveAttribute('data-starts', '1');
  await page.setViewportSize({ width: 720, height: 860 });
  await page.screenshot({ path: testInfo.outputPath('narrow.png'), animations: 'disabled' });
  expect(await page.locator('.sound-settings').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await select.selectOption('default');
  await expect(page.getByRole('checkbox', { name: '成员离开语音' })).toBeChecked();
  await page.getByRole('button', { name: /本机音效库/ }).click();
  await expect(button('移除轻提示.wav')).toBeDisabled();
  await select.selectOption({ label: '夜间语音' });
  await button('删除配置').click();
  await button('确认删除').click();
  await expect(select).toHaveValue('default');
  await button('移除轻提示.wav').click();
  await expect(button('移除轻提示.wav')).toHaveCount(0);
  await select.selectOption({ label: '新建配置…' });
  await page.getByLabel('配置名称').fill('Google Material Design');
  await expect(button('保存')).toBeDisabled();
  await page.getByLabel('配置名称').fill('测试');
  await button('保存').click();
  await expect(microphone).toHaveValue('material/navigation_backward-selection-minimal.ogg');
  await expect(microphone.locator('option:checked')).toHaveText('navigation_backward-selection-minimal.ogg');
  await page.screenshot({ path: testInfo.outputPath('material.png'), animations: 'disabled' });
  await button('重命名配置').click();
  await page.getByLabel('配置名称').fill('测试二');
  await button('保存').click();
  await expect(select.locator('option:checked')).toHaveText('测试二');
  expect(uploads).toEqual([]);
});
