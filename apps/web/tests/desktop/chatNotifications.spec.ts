import { test, expect, _electron as electron } from '@playwright/test';
import { resolve } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { startDesktopApi } from '../fixtures/authenticatedRtc';
import { desktopTestEnvironment } from './fixtures/desktopTestEnvironment';

declare global {
  var chatTestNotices: Electron.Notification[];
  var chatTestClosed: Electron.Notification[];
  var setChatTestSource: (kind?: 'monitor' | 'window') => void;
  var chatTestWindowsAppId: string | undefined;
}

test('群聊红点、Windows 通知打开目标群及桌面通知设置', async ({}, testInfo) => {
  test.skip(process.platform !== 'win32', '原生通知是 Windows 桌面功能');
  test.setTimeout(60_000);
  const profile = testInfo.outputPath('profile');
  mkdirSync(profile, { recursive: true });
  const entry = testInfo.outputPath('entry.cjs');
  writeFileSync(entry, [
    "const { app } = require('electron');",
    'app.disableHardwareAcceleration();',
    'app.commandLine.appendSwitch("mute-audio");',
    'const setAppUserModelId = app.setAppUserModelId.bind(app);',
    'app.setAppUserModelId = id => { globalThis.chatTestWindowsAppId = id; setAppUserModelId(id); };',
    // 只替换来源状态，不启动本机采集，保留主进程的通知判断。
    `const video = require(${JSON.stringify(resolve('electron/native-video-session.cjs'))});`,
    'const create = video.createNativeVideoSession;',
    'video.createNativeVideoSession = options => {',
    '  const session = create(options);',
    '  let current;',
    '  globalThis.setChatTestSource = kind => {',
    '    current = kind && { sourceKind: kind };',
    '  };',
    "  return Object.defineProperty(session, 'current', { get: () => current });",
    '};',
    `require(${JSON.stringify(resolve('electron/main.cjs'))});`,
  ].join('\n'));
  const sequences = [30, 40];
  let supportsPreview = true;
  const wakeups = new Set<() => void>();
  let requests = 0;
  const api = await startDesktopApi('霜原', async (body, response) => {
    const { cursors, includePreview } = JSON.parse(body) as { cursors?: Record<string, number>; includePreview?: boolean };
    requests++;
    if (cursors && api.groupIds.every((id, index) => cursors[id] === sequences[index])) {
      await new Promise<void>((done) => {
        const wake = () => { wakeups.delete(wake); response.off('close', wake); done(); };
        wakeups.add(wake);
        response.once('close', wake);
      });
    }
    if (response.destroyed) return;
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(api.groupIds.map((groupId, index) => ({ groupId, cursor: sequences[index],
      newMessages: sequences[index] - (cursors?.[groupId] ?? sequences[index]),
      preview: supportsPreview && includePreview && cursors
        ? { messageId: String(sequences[index]), senderNickname: '小狼', type: 'TEXT', content: '今晚八点开黑吗？' } : undefined,
    }))));
  });
  const application = await electron.launch({ args: [entry, `--user-data-dir=${profile}`],
    env: desktopTestEnvironment(profile, api.url) }).catch(async (failure: unknown) => { await api.close(); throw failure; });

  try {
    // 真实桌面窗口、鉴权代理和 IPC；只记录系统通知调用，防止测试打扰本机桌面。
    await application.evaluate(({ Notification }) => {
      globalThis.chatTestNotices = [];
      globalThis.chatTestClosed = [];
      Notification.prototype.close = function (this: Electron.Notification) { globalThis.chatTestClosed.push(this); };
      Notification.prototype.show = function (this: Electron.Notification) {
        globalThis.chatTestNotices.push(this);
        this.emit('show');
      };
    });
    const page = await application.firstWindow();
    expect(await application.evaluate(() => globalThis.chatTestWindowsAppId)).toBe('com.lycansync.desktop.dev');
    await expect(page.getByText('使用服主分享的邀请链接即可加入。', { exact: false })).toBeVisible();
    await application.evaluate(({ BrowserWindow }, offer) => {
      BrowserWindow.getAllWindows()[0].webContents.send('auth:access:offer', offer);
    }, api.accessOffer);
    await page.getByRole('button', { name: '确认加入', exact: true }).click();
    await page.getByRole('button', { name: '跳过', exact: true }).click();
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('button', { name: /开黑小队，单击预览/ })).toHaveAttribute('aria-pressed', 'true');
    const other = page.getByRole('button', { name: /^周末车队/ });
    await expect(other).toBeVisible();
    await expect(page.locator('.group-unread-badge')).toHaveCount(0);
    await expect.poll(() => requests).toBeGreaterThanOrEqual(2);
    await page.evaluate(() => {
      const start = AudioBufferSourceNode.prototype.start;
      AudioBufferSourceNode.prototype.start = function (...args) {
        start.apply(this, args);
        document.body.dataset.played = String(Number(document.body.dataset.played ?? 0) + 1);
        document.body.dataset.lastSound = String(performance.now());
      };
    });
    const played = () => page.evaluate(() => Number(document.body.dataset.played ?? 0));

    const publish = async (groupIndex: number, count = 1) => {
      const previous = requests;
      sequences[groupIndex] += count;
      for (const wake of wakeups) wake();
      await expect.poll(() => requests).toBeGreaterThan(previous);
    };
    const notices = () => application.evaluate(() => globalThis.chatTestNotices.map(({ title, body, silent }) => ({ title, body, silent })));
    await expect.poll(() => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isFocused())).toBe(true);
    await publish(0);
    expect(await played()).toBe(0);
    await expect(page.locator('.group-unread-badge')).toHaveCount(0);
    await publish(1, 2);
    await expect.poll(played).toBe(1);
    await expect(other).toHaveAccessibleName(/2 条新消息未读/);
    await expect(other.locator('.group-unread-badge')).toHaveText('2');
    expect(await notices()).toEqual([]);
    await other.hover();
    await expect(page.getByRole('tooltip')).toContainText('2 条新消息未读');
    await page.screenshot({ path: testInfo.outputPath('group-unread.png'), animations: 'disabled' });

    const main = await application.browserWindow(page);
    const openClientSettings = async () => {
      await page.getByRole('button', { name: '设置', exact: true }).click();
      await page.getByRole('button', { name: '客户端', exact: true }).click();
    };
    const closeSettings = page.getByRole('button', { name: '返回应用', exact: true });
    const toggle = page.getByRole('checkbox', { name: '桌面消息通知' });
    const preview = page.getByRole('checkbox', { name: '显示消息内容' });
    const hideOnMonitor = page.getByRole('checkbox', { name: '整屏共享时隐藏消息内容' });
    await openClientSettings();
    await expect(toggle).toBeChecked();
    await expect(preview).toBeChecked();
    await expect(hideOnMonitor).not.toBeChecked();
    const systemSettings = page.locator('.settings-block').filter({ has: page.getByRole('heading', { name: '系统设置' }) });
    await systemSettings.screenshot({ path: testInfo.outputPath('desktop-notifications-on.png'), animations: 'disabled' });
    await toggle.uncheck();
    await expect(preview).toBeDisabled();
    await expect(hideOnMonitor).toBeDisabled();
    await main.evaluate(window => window.setSize(920, 640));
    await expect(toggle).not.toBeChecked();
    await systemSettings.screenshot({ path: testInfo.outputPath('desktop-notifications-off-narrow.png'), animations: 'disabled' });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(await page.evaluate(() => localStorage.getItem('lycansync.desktop-chat-notifications.v1'))).toBe('false');

    const blurred = await application.evaluateHandle(({ BrowserWindow }) => new BrowserWindow({ width: 240, height: 120 }));
    try {
      await expect.poll(() => main.evaluate(window => window.isFocused())).toBe(false);
      await publish(1);
      expect(await notices()).toEqual([]);
      expect(await played()).toBe(1);
      await main.evaluate(window => window.focus());
      await toggle.check();
      await closeSettings.click();
      await expect(other).toHaveAccessibleName(/3 条新消息未读/);
      await application.evaluate(() => globalThis.setChatTestSource('monitor'));
      await blurred.evaluate(window => window.focus());
      await expect.poll(() => main.evaluate(window => window.isFocused())).toBe(false);
      await publish(1);
      await expect.poll(notices).toEqual([{ title: 'LycanSync · 周末车队（4 条未读）', body: '小狼：今晚八点开黑吗？', silent: true }]);
      await main.evaluate(window => window.focus());
      await openClientSettings();
      await hideOnMonitor.check();
      await expect.poll(() => application.evaluate(() => globalThis.chatTestClosed.includes(globalThis.chatTestNotices[0]))).toBe(true);
      await closeSettings.click();
      await blurred.evaluate(window => window.focus());
      await expect.poll(() => main.evaluate(window => window.isFocused())).toBe(false);
      await publish(1);
      await expect.poll(async () => (await notices()).at(-1)?.body).toBe('5 条新消息未读');
      await application.evaluate(() => globalThis.setChatTestSource('window'));
      await publish(1);
      await expect.poll(async () => (await notices()).at(-1)?.body).toBe('小狼：今晚八点开黑吗？');
      await application.evaluate(() => globalThis.setChatTestSource());
    } finally { await blurred.evaluate(window => window.destroy()); }

    await main.evaluate(window => window.focus());
    await openClientSettings();
    await preview.uncheck();
    await expect(hideOnMonitor).toBeDisabled();
    await expect(hideOnMonitor).toBeChecked();
    expect(await page.evaluate(() => localStorage.getItem('lycansync.desktop-chat-preview.v1'))).toBe('false');
    await closeSettings.click();
    await main.evaluate(window => window.minimize());
    await expect.poll(() => main.evaluate(window => window.isMinimized())).toBe(true);
    // 最小化后，原先正在看的群也应响。紧接着另一群来消息只更新横幅和计数。
    await expect.poll(() => page.evaluate(() => performance.now() - Number(document.body.dataset.lastSound))).toBeGreaterThan(3000);
    const before = await played();
    await publish(0);
    await expect.poll(played).toBe(before + 1);
    await publish(1);
    await expect.poll(async () => (await notices()).at(-1)?.body).toBe('7 条新消息未读');
    expect(await played()).toBe(before + 1);
    await main.evaluate(window => { window.restore(); window.focus(); });
    await expect.poll(() => main.evaluate(window => window.isMinimized())).toBe(false);

    await openClientSettings();
    await preview.check();
    await expect(hideOnMonitor).toBeEnabled();
    await expect(hideOnMonitor).toBeChecked();
    await closeSettings.click();
    // 旧服务没有摘要时仍能打开对应群。
    supportsPreview = false;
    await main.evaluate(window => window.close());
    await expect.poll(() => main.evaluate(window => window.isVisible())).toBe(false);
    await publish(1);
    await expect.poll(async () => (await notices()).at(-1)?.body).toBe('8 条新消息未读');
    await application.evaluate(() => { globalThis.chatTestNotices.at(-1)!.emit('click'); });
    await expect(other).toHaveAttribute('aria-pressed', 'true');
    await expect(other.locator('.group-unread-badge')).toHaveCount(0);
    await expect.poll(() => main.evaluate(window => [window.isMinimized(), window.isVisible()])).toEqual([false, true]);

    await expect(page.locator('.app-content')).toBeVisible();
  } finally {
    try { await application.close(); }
    finally { await api.close(); }
  }
});
