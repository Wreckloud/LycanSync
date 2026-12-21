import { test, expect, _electron as electron } from '@playwright/test';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { startDesktopApi } from '../fixtures/authenticatedRtc';
import { desktopTestEnvironment } from './fixtures/desktopTestEnvironment';

test('桌面窗口安全边界、真实控件与退出', async () => {
  const userDataDir = test.info().outputPath('profile');
  mkdirSync(userDataDir, { recursive: true });
  const args = [resolve('electron/main.cjs'), `--user-data-dir=${userDataDir}`];
  const api = await startDesktopApi();
  const application = await electron.launch({ args, env: desktopTestEnvironment(userDataDir, api.url) });
  try {
    const page = await application.firstWindow();
    await expect(page.getByText('使用服主分享的邀请链接即可加入。', { exact: false })).toBeVisible();
    await application.evaluate(({ BrowserWindow }, offer) => {
      BrowserWindow.getAllWindows()[0].webContents.send('auth:access:offer', offer);
    }, api.accessOffer);
    await page.getByRole('button', { name: '确认加入', exact: true }).click();
    await page.getByRole('button', { name: '跳过', exact: true }).click();
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await api.presencePollStarted;
    await expect(page.locator('.entry-shell')).toHaveCount(0);
    await expect(page.locator('.app-content')).toBeVisible();
    if (process.platform === 'win32') {
      // 应用窗口始终允许系统截图；共享时也不能再开启内容保护。
      expect(await application.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].isContentProtected())).toBe(false);
      expect(await application.evaluate(({ app }) => app.commandLine.getSwitchValue('disable-features')))
        .toContain('WebRtcAllowWgcDesktopCapturer');
      expect(await application.evaluate(({ app }) => app.commandLine.getSwitchValue('force-fieldtrials')))
        .toContain('WebRTC-Bwe-LossBasedBweV2/Enabled:false/');
    }
    await expect(page.getByRole('button', { name: '关闭窗口', exact: true })).toBeVisible();
    await expect(page.locator('.brand svg')).toHaveCount(0);
    await expect(page.getByText('本地调试', { exact: true })).toHaveCount(0);
    expect(await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getZoomFactor())).toBe(1);
    await expect(page.getByRole('complementary', { name: '群组成员' })).toBeVisible();
    const chatFontSize = await page.locator('.message-list').evaluate((element) => getComputedStyle(element).fontSize);
    expect(chatFontSize).toBe('15px');
    expect(await page.getByRole('textbox', { name: '消息内容' }).evaluate((element) => getComputedStyle(element).fontSize)).toBe(chatFontSize);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const sizing = await application.evaluate(({ BrowserWindow, screen }) => {
      const bounds = BrowserWindow.getAllWindows()[0].getBounds();
      return { bounds, workArea: screen.getDisplayMatching(bounds).workArea };
    });
    // Windows 的不可见窗口边框会占用少量逻辑像素，工作区边界仍需严格满足。
    expect(Math.abs(sizing.bounds.width - Math.min(1280, sizing.workArea.width - 32))).toBeLessThanOrEqual(8);
    expect(Math.abs(sizing.bounds.height - Math.min(820, sizing.workArea.height - 32))).toBeLessThanOrEqual(8);
    expect(sizing.bounds.x).toBeGreaterThanOrEqual(sizing.workArea.x);
    expect(sizing.bounds.x + sizing.bounds.width).toBeLessThanOrEqual(sizing.workArea.x + sizing.workArea.width);
    expect(sizing.bounds.y + sizing.bounds.height).toBeLessThanOrEqual(sizing.workArea.y + sizing.workArea.height);
    await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(920, 640));
    expect(await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight)).toBe(true);
    await page.locator('.message-list').evaluate((list) => {
      for (let index = 0; index < 40; index++) {
        const message = document.createElement('p');
        message.textContent = '滚动区域测试消息';
        list.append(message);
      }
    });
    expect(await page.locator('.message-list').evaluate((list) => {
      list.scrollTop = list.scrollHeight;
      return list.scrollHeight > list.clientHeight && list.scrollTop > 0
        && getComputedStyle(list, '::-webkit-scrollbar').width === '6px';
    })).toBe(true);
    const composerBounds = await page.locator('.composer').boundingBox();
    expect(composerBounds!.y + composerBounds!.height).toBeLessThanOrEqual(await page.evaluate(() => window.innerHeight));
    expect(await page.evaluate(() => ({
      node: typeof (window as unknown as { require?: unknown }).require,
      bridge: typeof window.lycanDesktop?.close,
      external: typeof window.lycanDesktop?.openExternal,
      secure: window.isSecureContext,
    }))).toEqual({ node: 'undefined', bridge: 'function', external: 'function', secure: true });
    const metrics = await page.evaluate(async () => window.lycanDesktop!.getProcessMetrics());
    expect(metrics).toMatchObject({
      cpuPercent: expect.any(Number), memoryMb: expect.any(Number),
      logicalProcessors: expect.any(Number), entries: expect.any(Array),
    });
    expect(metrics.entries.length).toBeGreaterThan(0);
    expect(metrics.entries).toContainEqual(expect.objectContaining({ role: 'electron-Browser', state: 'running' }));
    expect(await page.evaluate(async () => window.lycanDesktop?.getSystemIdleState())).toEqual({
      state: expect.stringMatching(/^(active|idle|locked|unknown)$/), idleSeconds: expect.any(Number),
    });
    expect(await page.evaluate(async () => window.lycanDesktop?.getAutoStart())).toEqual({
      supported: false, enabled: false,
    });
    expect(await page.evaluate(async () => window.lycanDesktop?.setAutoStart(true))).toEqual({
      supported: false, enabled: false,
    });
    if (!await page.locator('.settings-view').isVisible()) {
      await page.getByRole('button', { name: '设置', exact: true }).click();
    }
    await page.getByRole('button', { name: '账号设置', exact: true }).click();
    await page.getByRole('button', { name: '客户端', exact: true }).click();
    await expect(page.getByLabel('开机自动启动')).toBeDisabled();
    await expect(page.getByText('开机启动仅支持 Windows 安装版。')).toBeVisible();
    const tray = await page.evaluate(() => window.lycanDesktop!.getTraySettings());
    if (tray.supported) {
      expect(tray.enabled).toBe(true);
      await page.getByRole('button', { name: '关闭窗口', exact: true }).click();
      await expect.poll(() => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible())).toBe(false);
      expect(api.presenceHeartbeats.some((heartbeat) => heartbeat.status === 'OFFLINE')).toBe(false);
      await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].show());
      const closeToTray = page.getByRole('checkbox', { name: '关闭时收起到托盘', exact: true });
      await closeToTray.click();
      await expect(closeToTray).not.toBeChecked();
      await expect.poll(() => page.evaluate(() => window.lycanDesktop!.getTraySettings())).toMatchObject({ enabled: false });
    }
    await page.getByRole('button', { name: '语音与音频', exact: true }).click();
    await expect(page.locator('.audio-settings').getByRole('checkbox', { name: '智能声音处理' })).toBeEnabled();
    await expect(page.locator('.audio-settings').getByText('减少噪声和回声，让说话的音量更平稳。', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '返回应用' }).click();
    expect(await page.evaluate(async () => window.lycanDesktop?.getCurrentActivity())).toBeNull();
    expect(await page.evaluate(async () => (await fetch('/api/not-allowed')).status)).toBe(404);
    expect(await page.evaluate(async () => {
      try { const stream = await navigator.mediaDevices.getUserMedia({ video: true }); stream.getTracks().forEach((track) => track.stop()); return 'allowed'; }
      catch (error) { return (error as Error).name; }
    })).toBe('NotAllowedError');
    await page.getByRole('button', { name: '最大化窗口' }).click();
    await expect.poll(() => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMaximized())).toBe(true);
    await expect(page.getByRole('button', { name: '还原窗口' })).toBeVisible();
    await expect(page.locator('.window-actions .lucide-copy')).toBeVisible();
    await page.getByRole('button', { name: '还原窗口' }).click();
    await expect.poll(() => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMaximized())).toBe(false);
    await expect(page.locator('.window-actions .lucide-square')).toBeVisible();
    await page.getByRole('button', { name: '最小化窗口' }).click();
    await expect.poll(() => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMinimized())).toBe(true);
    // Windows 下 Playwright 的父进程可能是命令包装器，直接启动 Electron 本体。
    const secondInstance = spawn(resolve('node_modules/electron/dist/electron.exe'), args, {
      stdio: 'ignore', env: desktopTestEnvironment(userDataDir, api.url),
    });
    const exitCode = await new Promise<number | null>((resolveExit, reject) => {
      secondInstance.once('error', reject);
      secondInstance.once('exit', resolveExit);
    });
    expect(exitCode).toBe(0);
    await expect.poll(() => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMinimized())).toBe(false);
    await page.screenshot({ path: 'test-results/desktop-lobby.png' });
    const closed = application.waitForEvent('close');
    await page.getByRole('button', { name: '关闭窗口', exact: true }).click();
    await closed;
    expect(api.presenceHeartbeats).toContainEqual(expect.objectContaining({ status: 'OFFLINE', activity: null }));
    await expect.poll(api.cancelledPresencePollCount).toBeGreaterThan(0);
  } finally { await application.close(); await api.close(); }
});
