import { test, expect, _electron as electron } from '@playwright/test';
import { resolve } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { startDesktopApi } from '../fixtures/authenticatedRtc';
import { desktopTestEnvironment } from './fixtures/desktopTestEnvironment';

declare global {
  var chatTestNotices: Electron.Notification[];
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
    'const setAppUserModelId = app.setAppUserModelId.bind(app);',
    'app.setAppUserModelId = id => { globalThis.chatTestWindowsAppId = id; setAppUserModelId(id); };',
    `require(${JSON.stringify(resolve('electron/main.cjs'))});`,
  ].join('\n'));
  const sequences = [30, 40];
  const wakeups = new Set<() => void>();
  let requests = 0;
  const api = await startDesktopApi('霜原', async (body, response) => {
    const { cursors } = JSON.parse(body) as { cursors?: Record<string, number> };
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
    }))));
  });
  const application = await electron.launch({ args: [entry, `--user-data-dir=${profile}`],
    env: desktopTestEnvironment(profile, api.url) }).catch(async (failure: unknown) => { await api.close(); throw failure; });

  try {
    // 真实桌面窗口、鉴权代理和 IPC；只记录系统通知调用，防止测试打扰本机桌面。
    await application.evaluate(({ Notification }) => {
      globalThis.chatTestNotices = [];
      Notification.prototype.show = function (this: Electron.Notification) { globalThis.chatTestNotices.push(this); };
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

    const publish = async (groupIndex: number, count = 1) => {
      const previous = requests;
      sequences[groupIndex] += count;
      for (const wake of wakeups) wake();
      await expect.poll(() => requests).toBeGreaterThan(previous);
    };
    const notices = () => application.evaluate(() => globalThis.chatTestNotices.map(({ title, body, silent }) => ({ title, body, silent })));
    await expect.poll(() => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isFocused())).toBe(true);
    await publish(0);
    await expect(page.locator('.group-unread-badge')).toHaveCount(0);
    await publish(1, 2);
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
    await openClientSettings();
    await expect(toggle).toBeChecked();
    const systemSettings = page.locator('.settings-block').filter({ has: page.getByRole('heading', { name: '系统设置' }) });
    await systemSettings.screenshot({ path: testInfo.outputPath('desktop-notifications-on.png'), animations: 'disabled' });
    await toggle.uncheck();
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
      await main.evaluate(window => window.focus());
      await toggle.check();
      await closeSettings.click();
      await expect(other).toHaveAccessibleName(/3 条新消息未读/);
      await blurred.evaluate(window => window.focus());
      await expect.poll(() => main.evaluate(window => window.isFocused())).toBe(false);
      await publish(1);
      await expect.poll(notices).toEqual([{ title: 'LycanSync · 周末车队', body: '4 条新消息未读', silent: true }]);
    } finally { await blurred.evaluate(window => window.destroy()); }

    await main.evaluate(window => window.minimize());
    await expect.poll(() => main.evaluate(window => window.isMinimized())).toBe(true);
    await publish(1);
    await expect.poll(async () => (await notices()).at(-1)?.body).toBe('5 条新消息未读');
    await main.evaluate(window => { window.restore(); window.focus(); });
    await expect.poll(() => main.evaluate(window => window.isMinimized())).toBe(false);

    await main.evaluate(window => window.close());
    await expect.poll(() => main.evaluate(window => window.isVisible())).toBe(false);
    await publish(1);
    await expect.poll(async () => (await notices()).at(-1)?.body).toBe('6 条新消息未读');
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
