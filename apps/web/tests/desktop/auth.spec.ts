import { test, expect, type ElectronApplication } from '@playwright/test';
import { createServer } from 'node:http';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { launchIsolatedDesktop } from './fixtures/isolatedDesktop';

async function createAccountServer(administrator = true, attachment?: { path: string; bytes: Buffer }) {
  const user = { id: randomUUID(), nickname: '行者1001', avatar: '', signature: '', administrator };
  let token = '';
  let revoked = false;
  let holdNextSession = false;
  let releaseOldSession = () => {};
  let delayedStarted = () => {};
  const started = new Promise<void>((resolve) => { delayedStarted = resolve; });
  let logoutCount = 0;
  let redemptions = 0;
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    response.setHeader('Content-Type', 'application/json');
    const reply = (status: number, value?: unknown) => { response.writeHead(status); response.end(value === undefined ? undefined : JSON.stringify(value)); };
    const authenticated = !!token && !revoked && request.headers.authorization === 'Bearer ' + token;
    if (attachment && request.url === attachment.path && request.method === 'GET') {
      if (!authenticated) return reply(401);
      response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': attachment.bytes.length });
      response.end(attachment.bytes);
      return;
    }
    if (request.url === '/api/auth/options') return reply(200, { mode: 'invite', initialized: true, qqAvailable: false });
    if (request.url === '/api/system/initialization') return reply(200, { initialized: true });
    if (request.url === '/api/auth/access/preview') return reply(200, { kind: redemptions ? 'RECOVERY' : administrator ? 'ACTIVATE' : 'INVITE', status: 'PENDING', serverName: '测试服务器' });
    if (request.url === '/api/auth/access/redeem') {
      const redemption = JSON.parse(body);
      if (!/^[A-Za-z0-9_-]{43}$/.test(redemption.redemptionKey)
          || redemption.token !== (redemptions ? 'e' : 'a').repeat(43)) return reply(400);
      token = randomBytes(32).toString('base64url');
      redemptions++;
      revoked = false;
      return reply(200, { sessionToken: token, user });
    }
    if (request.url === '/api/auth/logout') { logoutCount++; return reply(204); }
    if (request.url === '/api/auth/session' && holdNextSession) {
      holdNextSession = false;
      const gate = new Promise<void>((resolve) => { releaseOldSession = resolve; });
      delayedStarted();
      await gate;
      return reply(401, { detail: '旧会话已失效' });
    }
    if (request.url === '/api/auth/me' || request.url === '/api/auth/session') return reply(authenticated ? 200 : 401, authenticated ? user : { detail: '会话已失效' });
    if (request.url === '/api/auth/qq/binding') return reply(200, { bound: false });
    if (request.url === '/api/auth/account') return reply(200, { administrator });
    if (request.url === '/api/presence/heartbeat') return reply(204);
    if (request.url === '/api/groups' || request.url?.startsWith('/api/rtc/room-occupancies')) return reply(200, []);
    return reply(404);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务未启动');
  const origin = 'http://127.0.0.1:' + address.port;
  return { origin, user, get token() { return token; }, get logoutCount() { return logoutCount; },
    get redemptions() { return redemptions; },
    delaySession: () => { holdNextSession = true; }, started, release: () => releaseOldSession(),
    revoke: () => { revoked = true; }, close: async () => {
      releaseOldSession();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    } };
}

async function redeem(application: ElectronApplication, origin: string, recovery = false) {
  const page = await application.firstWindow();
  await expect(page.getByText('使用服主分享的邀请链接即可加入。', { exact: false })).toBeVisible();
  // 协议解析另有冷启动／第二实例用例；此处用受控事件验证真实兑换、加密和会话处理。
  await application.evaluate(({ BrowserWindow }, offer) => {
    BrowserWindow.getAllWindows()[0].webContents.send('auth:access:offer', offer);
  }, { server: origin, token: (recovery ? 'e' : 'a').repeat(43) });
  const confirmation = page.getByRole('button', { name: /^(确认激活|确认加入|恢复登录)$/ });
  await expect(confirmation).toBeVisible();
  if (await confirmation.textContent() === '确认激活') {
    await expect(page.locator('input[type=password]')).toHaveCount(0);
  }
  await confirmation.click();
  if (!recovery) await page.getByRole('button', { name: '跳过', exact: true }).click();
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.locator('.app-content')).toBeAttached();
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('window:visibility', true));
  await expect(page.getByRole('button', { name: '设置', exact: true })).toBeVisible();
  return page;
}

test('桌面登录后可把群聊附件完整保存到所选位置', async () => {
  const path = '/api/groups/' + randomUUID() + '/files/' + randomUUID();
  const bytes = randomBytes(18 * 1024 * 1024);
  const api = await createAccountServer(false, { path, bytes });
  const directory = test.info().outputPath('chat-download');
  const target = resolve(directory, '诊断.bin');
  let application: ElectronApplication | undefined;
  try {
    ({ application } = await launchIsolatedDesktop(directory, api.origin));
    const page = await redeem(application, api.origin);
    await application.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath });
    }, target);
    const download = await page.evaluate(async ({ path, size }) => {
      let loaded = 0;
      const result = await window.lycanDesktop!.downloadChatFile(crypto.randomUUID(), path, '诊断.bin', size, bytes => { loaded = bytes; });
      return { result, loaded };
    }, { path, size: bytes.length });
    expect(download).toEqual({ result: 'saved', loaded: bytes.length });
    expect(createHash('sha256').update(readFileSync(target)).digest('hex')).toBe(createHash('sha256').update(bytes).digest('hex'));
  } finally { await application?.close(); await api.close(); }
});

test('跨服务器邀请落盘失败时保留新地址并提示重新打开邀请', async () => {
  const api = await createAccountServer();
  const directory = test.info().outputPath('server-switch');
  let application: ElectronApplication | undefined;
  try {
    const link = `lycansync://access?server=https%3A%2F%2Fexample.com#token=${'a'.repeat(43)}`;
    ({ application } = await launchIsolatedDesktop(directory, api.origin, link));
    const page = await application.firstWindow();
    const button = page.getByRole('button', { name: '连接并重启', exact: true });
    await expect(button).toBeVisible();
    await application.evaluate(({ app }) => { app.relaunch = () => {}; });
    // 仅在隔离目录用同名文件夹阻止邀请落盘。
    const profile = resolve(directory, 'profile');
    mkdirSync(resolve(profile, 'pending-access.bin'));
    await button.click();
    await expect(page.getByRole('alert')).toHaveText('服务器地址已保存，但邀请未能保存。请重启应用，再从网页重新打开邀请。');
    expect(JSON.parse(readFileSync(resolve(profile, 'server-config.json'), 'utf8')).apiUrl).toBe('https://example.com');
    await page.locator('.access-prompt').screenshot({ path: test.info().outputPath('switch-failed.png') });
  } finally {
    await application?.close();
    await api.close();
  }
});

test('跨服务器邀请保存新地址与加密链接，再请求重启', async () => {
  const api = await createAccountServer();
  const directory = test.info().outputPath('server-switch');
  let application: ElectronApplication | undefined;
  try {
    ({ application } = await launchIsolatedDesktop(directory, api.origin));
    const page = await application.firstWindow();
    await expect(page.getByText('使用服主分享的邀请链接即可加入。', { exact: false })).toBeVisible();
    const offer = { server: 'https://new-server.invalid', token: 'a'.repeat(43) };
    await application.evaluate(({ app, BrowserWindow }, offer) => {
      // 保留真实的 IPC、加密和退出流程，只阻止重新启动测试进程。
      app.relaunch = () => {};
      BrowserWindow.getAllWindows()[0].webContents.send('auth:access:offer', offer);
    }, offer);
    const button = page.getByRole('button', { name: '连接并重启', exact: true });
    await expect(button).toBeVisible();
    const closed = application.waitForEvent('close', { timeout: 8000 });
    await Promise.all([closed, button.click()]);
    const profile = resolve(directory, 'profile');
    expect(JSON.parse(readFileSync(resolve(profile, 'server-config.json'), 'utf8'))).toEqual({ apiUrl: offer.server });
    const pendingLink = readFileSync(resolve(profile, 'pending-access.bin'));
    expect(pendingLink.length).toBeGreaterThan(0);
    expect(pendingLink.includes(offer.token)).toBe(false);
  } finally {
    await application?.close();
    await api.close();
  }
});

test('快捷键真实桌面桥接：初始化、模式切换和重启恢复不因响应式对象失效', async () => {
  test.setTimeout(60_000);
  const api = await createAccountServer(false);
  const directory = test.info().outputPath('shortcuts');
  let application: ElectronApplication | undefined;
  const errors: string[] = [];
  try {
    ({ application } = await launchIsolatedDesktop(directory, api.origin));
    (await application.firstWindow()).on('pageerror', error => errors.push(error.message));
    let page = await redeem(application, api.origin);
    const openShortcuts = async () => {
      await page.getByRole('button', { name: '设置', exact: true }).click();
      await page.getByRole('button', { name: '快捷键', exact: true }).click();
      await expect(page.locator('.shortcut-settings [role="alert"]')).toHaveCount(0);
    };
    await openShortcuts();
    const binding = page.getByRole('button', { name: '设置麦克风静音／恢复快捷键', exact: true });
    await binding.click();
    await binding.press('Control+Alt+Shift+F10');
    await expect(binding).toHaveText('Ctrl+Alt+Shift+F10');
    const talkBinding = page.getByRole('button', { name: '设置按键说话快捷键', exact: true });
    await talkBinding.click();
    await talkBinding.press('Control+Alt+Shift+F9');
    await expect(talkBinding).toHaveText('Ctrl+Alt+Shift+F9');
    await page.getByRole('group', { name: '发言模式', exact: true }).getByRole('button', { name: /^按键说话/ }).click();
    await expect(page.locator('.shortcut-settings [role="alert"]')).toHaveCount(0);
    await application.close();
    ({ application } = await launchIsolatedDesktop(directory, api.origin));
    page = await application.firstWindow();
    page.on('pageerror', error => errors.push(error.message));
    await expect(page.locator('.app-content')).toBeAttached();
    await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('window:visibility', true));
    await expect(page.getByRole('button', { name: '设置', exact: true })).toBeVisible();
    await openShortcuts();
    await expect(page.getByRole('group', { name: '发言模式', exact: true }).getByRole('button', { name: /^按键说话/ })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('button', { name: '设置麦克风静音／恢复快捷键', exact: true })).toHaveText('Ctrl+Alt+Shift+F10');
    await page.getByRole('group', { name: '发言模式', exact: true }).getByRole('button', { name: '自由发言', exact: true }).click();
    await expect(page.locator('.shortcut-settings [role="alert"]')).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally { await application?.close(); await api.close(); }
});

for (const administrator of [true, false]) {
  test(`${administrator ? '服主激活' : '成员邀请'}兑换后加密保存、重启恢复、退出保留并清除`, async () => {
    test.setTimeout(60_000);
    const api = await createAccountServer(administrator);
    const directory = test.info().outputPath('account');
    const sessionFile = resolve(directory, 'profile/session.bin');
    let application: ElectronApplication | undefined;
    try {
      ({ application } = await launchIsolatedDesktop(directory, api.origin));
      const page = await redeem(application, api.origin);
      expect(existsSync(sessionFile)).toBe(true);
      expect(readFileSync(sessionFile).includes(Buffer.from(api.token))).toBe(false);
      await application.close();
      const unusedLink = `lycansync://access?server=https%3A%2F%2Fexample.com#token=${'b'.repeat(43)}`;
      ({ application } = await launchIsolatedDesktop(directory, api.origin, unusedLink));
      const restored = await application.firstWindow();
      await expect(restored.getByText('本机已保存 行者1001 的账号。', { exact: false })).toBeVisible();
      await restored.getByRole('button', { name: '返回', exact: true }).click();
      await restored.getByRole('button', { name: '登录', exact: true }).click();
      await expect(restored.locator('.app-content')).toBeAttached();
      await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('window:visibility', true));
      await expect(restored.getByRole('button', { name: '设置', exact: true })).toBeVisible();
      await expect(restored.locator('.access-prompt')).toHaveCount(0);
      // 冷启动携带链接和运行中收到链接都不覆盖已有账号，也不触发兑换。
      await application.evaluate(({ BrowserWindow }, offer) => {
        BrowserWindow.getAllWindows()[0].webContents.send('auth:access:offer', offer);
      }, { server: api.origin, token: 'b'.repeat(43) });
      await expect(restored.locator('.access-prompt')).toHaveCount(0);
      await expect(restored.getByRole('button', { name: '设置', exact: true })).toBeVisible();
      expect(api.redemptions).toBe(1);
      await restored.getByRole('button', { name: '设置', exact: true }).click();
      await restored.getByRole('button', { name: '账号设置', exact: true }).click();
      await restored.getByRole('button', { name: '退出登录', exact: true }).click();
      await restored.getByRole('dialog', { name: '退出当前账号？' }).getByRole('button', { name: '退出登录', exact: true }).click();
      await expect(restored.getByRole('button', { name: '登录', exact: true })).toBeVisible();
      expect(existsSync(sessionFile)).toBe(true);
      expect(api.logoutCount).toBe(0);
      const rememberAccount = restored.getByRole('checkbox', { name: '记住账号', exact: true });
      await rememberAccount.uncheck();
      await expect(rememberAccount).toBeEnabled();
      await application.close();
      ({ application } = await launchIsolatedDesktop(directory, api.origin));
      const entry = await application.firstWindow();
      await expect(entry.getByRole('button', { name: '登录', exact: true })).toBeVisible();
      await expect(entry.locator('.app-content')).toHaveCount(0);
      await entry.getByText('更多', { exact: true }).click();
      await entry.getByRole('button', { name: '清除本机登录凭据', exact: true }).click();
      await entry.getByRole('dialog', { name: '从此设备移除账号？' }).getByRole('button', { name: '清除登录信息', exact: true }).click();
      if (administrator) await entry.getByRole('button', { name: '我能登录服务器，继续清除' }).click();
      await expect(entry.getByText('使用服主分享的邀请链接即可加入。', { exact: false })).toBeVisible();
      await expect.poll(() => api.logoutCount).toBe(1);
      await expect.poll(() => existsSync(sessionFile)).toBe(false);
      expect(await page.isClosed()).toBe(true);
    } finally { await application?.close(); await api.close(); }
  });
}

test('旧桌面会话的延迟 401 不退出新会话，当前会话 401 仍会退出', async () => {
  test.setTimeout(60_000);
  const api = await createAccountServer(false);
  const directory = test.info().outputPath('race');
  const { application } = await launchIsolatedDesktop(directory, api.origin);
  try {
    const page = await application.firstWindow();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.clock.install();
    await redeem(application, api.origin);
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await page.getByRole('button', { name: '账号设置', exact: true }).click();
    await page.getByRole('button', { name: '退出登录', exact: true }).click();
    await page.getByRole('dialog', { name: '退出当前账号？' }).getByRole('button', { name: '退出登录', exact: true }).click();
    await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
    await page.getByText('更多', { exact: true }).click();
    await page.getByRole('button', { name: '清除本机登录凭据', exact: true }).click();
    // 旧请求从清除确认前挂起，保留十五秒期限，不混入打开设置与退出的动效耗时。
    api.delaySession();
    const delayed = page.waitForResponse((response) => response.url().endsWith('/api/auth/session'));
    await page.evaluate(() => { void fetch('/api/auth/session'); });
    await api.started;
    await page.getByRole('dialog', { name: '从此设备移除账号？' }).getByRole('button', { name: '清除登录信息', exact: true }).click();
    await redeem(application, api.origin, true);
    api.release();
    const oldResponse = await delayed;
    expect(oldResponse.status()).toBe(401);
    expect(await oldResponse.headerValue('X-Lycan-Session-Expired')).toBe('false');
    await expect(page.getByRole('button', { name: '设置', exact: true })).toBeVisible();
    expect(existsSync(resolve(directory, 'profile/session.bin'))).toBe(true);
    api.revoke();
    const current = page.waitForResponse((r) => r.url().endsWith('/api/auth/session') && r.status() === 401);
    await page.clock.fastForward(20_100);
    expect(await (await current).headerValue('X-Lycan-Session-Expired')).toBe('true');
    await expect(page.getByText('使用服主分享的邀请链接即可加入。', { exact: false })).toBeVisible();
    expect(existsSync(resolve(directory, 'profile/session.bin'))).toBe(false);
  } finally { api.release(); await application.close(); await api.close(); }
});
