import { expect, test, type Page } from '@playwright/test';
import release from '../release-notes.json' with { type: 'json' };

test('启动下载时在进度条下方展示目标版本日志，允许暂不更新', async ({ page }, testInfo) => {
  await page.route(url => url.pathname.startsWith('/api/'), route => route.abort());
  await page.addInitScript(notes => {
    Object.defineProperty(window, 'lycanDesktop', { value: {
      onAccessLink: () => () => {}, onClose: () => () => {}, onMaximizedChange: () => () => {},
      isMaximized: async () => false, onUpdateState: () => () => {},
      getUpdateState: async () => ({ phase: 'downloading', version: '0.0.1', nextVersion: notes.version,
        percent: 36, message: '正在下载新版…', releaseNotes: notes.changes.join('\n') }),
      runStartupUpdate: () => new Promise(() => {}),
      skipStartupUpdate: () => { document.title = '已跳过更新'; },
    } });
  }, release);
  await page.goto('/');
  const card = page.locator('.startup-update-card');
  await expect(card.getByRole('progressbar')).toHaveAttribute('value', '36');
  await expect(card.getByRole('listitem')).toHaveText(release.changes);
  await card.screenshot({ path: testInfo.outputPath('startup-release-notes.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 480, height: 540 });
  expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().bottom <= innerHeight)).toBe(true);
  await card.getByRole('button', { name: '暂不更新' }).click();
  await expect(page).toHaveTitle('已跳过更新');
});

test('桌面启动连续超时后只显示连接提示，手动重连恢复账号卡片', async ({ page }, testInfo) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'lycanDesktop', { value: {
      getAutoLogin: async () => ({ enabled: true, manualEntryRequired: false }),
      getAccessLink: async () => null, onAccessLink: () => () => {},
      getUpdateState: async () => ({ phase: 'ready' }), runStartupUpdate: async () => ({ phase: 'ready' }),
      onUpdateState: () => () => {}, onClose: () => () => {}, onMaximizedChange: () => () => {},
      isMaximized: async () => false,
      getServerSettings: async () => ({ apiUrl: 'https://test.invalid', editable: true }),
    } });
  });
  let attempts = 0;
  let finishRetry!: () => void;
  const retry = new Promise<void>(resolve => { finishRetry = resolve; });
  await page.route(url => url.pathname.startsWith('/api/'), route => route.fulfill({ status: 503 }));
  await page.route('**/api/auth/options', async route => {
    attempts++;
    if (attempts === 2) await retry;
    await route.fulfill(attempts <= 2 ? { status: 504, json: { message: 'signal timed out' } }
      : { json: { mode: 'invite', initialized: true } });
  });
  await page.route('**/api/auth/me', route => route.fulfill({ json: { id: 'member', nickname: '测试账号', avatar: '' } }));
  await page.goto('/');
  const card = page.locator('.auth-card');
  try {
    await expect(card.getByRole('status')).toHaveText('正在重新连接服务器…');
    await card.screenshot({ path: testInfo.outputPath('login-retry.png'), animations: 'disabled' });
  } finally { finishRetry(); }
  await expect(card.getByRole('alert')).toHaveText('连接服务器超时，请重新连接。');
  await expect(card).not.toContainText(/激活|signal timed out/);
  expect(attempts).toBe(2);
  await card.screenshot({ path: testInfo.outputPath('login-timeout.png'), animations: 'disabled' });
  await card.getByRole('button', { name: '重新连接' }).click();
  await expect(card.getByText('测试账号')).toBeVisible();
  await expect(card.getByRole('alert')).toHaveCount(0);
  expect(attempts).toBe(3);
});

async function entry(page: Page, administrator = true, bound = false, qqAvailable = false) {
  const calls: string[] = [];
  await page.route(url => url.pathname.startsWith('/api/'), route => route.fulfill({ status: 503, json: { detail: '未提供的测试接口' } }));
  await page.route('**/api/auth/options', route => route.fulfill({ json: { mode: 'invite', initialized: true, qqAvailable } }));
  await page.route('**/api/auth/me', route => route.fulfill({ json: { id: 'entry-owner', nickname: '测试账号', avatar: '', administrator } }));
  await page.route('**/api/auth/account', route => route.fulfill({ json: { administrator } }));
  await page.route('**/api/auth/qq/binding', route => route.fulfill({ json: { bound } }));
  await page.route('**/api/auth/logout', route => { calls.push('logout'); return route.fulfill({ status: 204 }); });
  await page.addInitScript(() => {
    Object.defineProperty(window, 'lycanDesktop', { value: {
      getAutoLogin: async () => ({ enabled: true, manualEntryRequired: true }),
      setAutoLogin: async () => {},
      clearSession: async () => { sessionStorage.setItem('test-cleared', 'true'); },
      getAccessLink: async () => null, onAccessLink: () => () => {},
      getUpdateState: async () => ({ phase: 'ready', supported: false }),
      runStartupUpdate: async () => ({ phase: 'ready', supported: false }),
      onUpdateState: () => () => {}, onClose: () => () => {}, onMaximizedChange: () => () => {},
      isMaximized: async () => false,
      getServerSettings: async () => ({ apiUrl: 'https://test.invalid', editable: true }),
    } });
  });
  await page.goto('/');
  await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
  return calls;
}

for (const activation of [true, false]) test(activation ? '首次激活服主无需密码' : '服主登录只在确认后兑换，保留原资料', async ({ page }, testInfo) => {
  const kind = activation ? 'ACTIVATE' : 'OWNER_LOGIN';
  let previewKind = kind;
  const user = { id: 'owner', nickname: '原服主', avatar: '', administrator: true };
  const token = 'a'.repeat(43);
  let redemptions = 0;
  let status = 'PENDING';
  await page.route(url => url.pathname.startsWith('/api/'), route => route.fulfill({ status: 503 }));
  await page.route('**/api/auth/options', route => route.fulfill({ json: { mode: 'invite', initialized: !activation, qqAvailable: !activation, multiDevice: true } }));
  await page.route('**/api/auth/me', route => route.fulfill({ status: 401 }));
  await page.route('**/api/auth/access/preview', route => route.fulfill({ json: { kind: previewKind, status, serverName: '周末小队' } }));
  await page.route('**/api/auth/access/redeem', route => {
    redemptions++;
    expect(route.request().postDataJSON()).toEqual({ token, redemptionKey: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
    return route.fulfill({ json: { user } });
  });
  await page.addInitScript(() => {
    Object.defineProperty(window, 'lycanDesktop', { value: {
      setAutoLogin: async () => {}, getAccessLink: async () => null, onAccessLink: () => () => {},
      getUpdateState: async () => ({ phase: 'ready' }), runStartupUpdate: async () => ({ phase: 'ready' }),
      onUpdateState: () => () => {}, onClose: () => () => {}, onMaximizedChange: () => () => {},
      isMaximized: async () => false,
      getServerSettings: async () => ({ apiUrl: 'https://voice.example.com', editable: true }),
      copyText: async (text: string) => { document.body.dataset.command = text; },
      parseAccessLink: async (link: string) => ({ server: new URL(link).origin, token: new URL(link).hash.slice(7) }),
    } });
  });
  await page.goto('/');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const entryButton = button(activation ? '首次激活服主' : '服主登录');
  await expect(entryButton).toBeVisible();
  await expect(button('用其他设备登录')).toHaveCount(activation ? 0 : 1);
  if (!activation) {
    await expect(button('QQ 登录')).toBeVisible();
    await page.locator('.auth-card').screenshot({ path: testInfo.outputPath('owner-welcome.png'), animations: 'disabled' });
  }
  await entryButton.click();
  const instructions = page.locator('.owner-recovery-card');
  await expect(instructions).toContainText(activation ? 'admin-activation.txt' : 'install.py --owner-login');
  if (!activation) await expect(instructions).toContainText('其他设备会退出');
  await instructions.screenshot({ path: testInfo.outputPath(kind + '-guide.png'), animations: 'disabled' });
  await button('复制命令').click();
  await expect(page.locator('body')).toHaveAttribute('data-command', await instructions.locator('code').innerText());
  expect(redemptions).toBe(0);
  const check = async () => {
    await instructions.getByRole('textbox').fill('https://voice.example.com/join#token=' + token);
    await button('检查链接').click();
  };
  if (!activation) {
    await expect(button('使用恢复密码')).toHaveCount(0);
    previewKind = 'INVITE';
    await check();
    await expect(page.locator('.access-prompt')).toContainText('请返回并粘贴服务器终端生成的服主链接');
    await expect(button('用 QQ 注册')).toHaveCount(0);
    await expect(button('确认加入')).toHaveCount(0);
    await button('取消').click();
    previewKind = kind;
    status = 'EXPIRED';
    await check();
    await expect(page.locator('.access-prompt')).toContainText('登录链接已失效');
    await expect(button('确认登录')).toHaveCount(0);
    await button('取消').click();
    status = 'PENDING';
  }
  await check();
  const confirm = button(activation ? '确认激活' : '确认登录');
  await expect(confirm).toBeVisible();
  await expect(page.locator('input[type=password]')).toHaveCount(0);
  if (!activation) await expect(page.locator('.access-prompt')).toContainText('待确认的服主转让将自动取消');
  await page.locator('.access-prompt').screenshot({ path: testInfo.outputPath(kind + '-confirm.png'), animations: 'disabled' });
  await button('取消').click();
  await expect(instructions.getByRole('textbox')).toHaveValue('');
  expect(redemptions).toBe(0);
  await page.setViewportSize({ width: 360, height: 740 });
  expect(await instructions.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await check();
  await confirm.click();
  if (activation) await button('跳过').click();
  await expect(button('登录')).toBeVisible();
  await expect(page.locator('.account-preview')).toContainText('原服主');
  expect(redemptions).toBe(1);
});

async function confirmClear(page: Page) {
  await page.getByRole('button', { name: '更多', exact: true }).click();
  await page.getByRole('button', { name: '清除本机登录凭据', exact: true }).click();
  return page.getByRole('dialog', { name: '清除本机登录凭据？', exact: true });
}

test('登录操作集中底部，清除按钮位于更多末尾并占满一行', async ({ page }, testInfo) => {
  await entry(page);
  const card = page.locator('.auth-card');
  const preview = (await page.locator('.account-preview').boundingBox())!;
  const actions = (await page.locator('.account-entry-actions').boundingBox())!;
  expect(actions.y).toBeGreaterThan(preview.y + preview.height);
  await card.screenshot({ path: testInfo.outputPath('entry-compact.png'), animations: 'disabled' });
  await page.getByRole('button', { name: '更多', exact: true }).click();
  const clear = page.getByRole('button', { name: '清除本机登录凭据', exact: true });
  await expect(clear).toBeVisible();
  await expect(clear).toHaveCSS('background-color', 'rgb(26, 32, 39)');
  await expect(clear).toHaveCSS('min-height', '32px');
  const content = page.locator('.auth-more-content');
  expect(await content.evaluate(element => element.lastElementChild?.textContent)).toBe('清除本机登录凭据');
  expect((await clear.boundingBox())!.width).toBeCloseTo((await content.boundingBox())!.width, 0);
  await card.screenshot({ path: testInfo.outputPath('entry-expanded.png'), animations: 'disabled' });
  for (const width of [420, 360]) {
    await page.setViewportSize({ width, height: 780 });
    expect(await card.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await expect(clear).toBeInViewport();
  }
  await card.screenshot({ path: testInfo.outputPath('entry-narrow.png') });
});

test('没有其他登录方式时，服主确认能操作服务器后才可清除，取消不影响原账号', async ({ page }, testInfo) => {
  const calls = await entry(page);
  const confirmation = await confirmClear(page);
  await expect(confirmation).toContainText('清除后需要在服务器终端生成登录链接');
  await confirmation.screenshot({ path: testInfo.outputPath('owner-clear.png'), animations: 'disabled' });
  await page.keyboard.press('Escape');
  await expect(confirmation).toHaveCount(0);
  expect(calls).toEqual([]);
  expect(await page.evaluate(() => sessionStorage.getItem('test-cleared'))).toBeNull();
  await page.getByRole('button', { name: '清除本机登录凭据', exact: true }).click();
  await confirmation.getByRole('button', { name: '我能操作服务器，继续清除' }).click();
  await expect(confirmation).toHaveCount(0);
  expect(calls).toEqual(['logout']);
  expect(await page.evaluate(() => sessionStorage.getItem('test-cleared'))).toBe('true');
});

for (const scenario of [
  { name: '服主已绑定可用 QQ', administrator: true, bound: true, available: true, needsServer: false },
  { name: '绑定 QQ 但服务器已关闭登录', administrator: true, bound: true, available: false, needsServer: true },
  { name: '普通成员使用恢复链接', administrator: false, bound: false, available: false, needsServer: false },
]) test(scenario.name, async ({ page }) => {
  const calls = await entry(page, scenario.administrator, scenario.bound, scenario.available);
  const confirmation = await confirmClear(page);
  if (!scenario.administrator) await expect(confirmation).toContainText('服主提供的恢复链接或已绑定的登录方式');
  if (scenario.needsServer) {
    await expect(confirmation).toContainText('清除后需要在服务器终端生成登录链接');
    expect(calls).toEqual([]);
  } else {
    await confirmation.getByRole('button', { name: '清除登录凭据', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(calls).toEqual(['logout']);
  }
});

test('恢复方式检查失败可重试，不提前撤销会话或清除本机信息', async ({ page }) => {
  const calls = await entry(page, true, true, true);
  await page.route('**/api/auth/account', route => route.fulfill({ status: 503, json: { detail: '账号状态暂时无法读取' } }));
  const confirmation = await confirmClear(page);
  await expect(page.getByRole('alert')).toContainText('账号状态暂时无法读取');
  await expect(confirmation).toHaveCount(0);
  expect(calls).toEqual([]);
  expect(await page.evaluate(() => sessionStorage.getItem('test-cleared'))).toBeNull();
  await page.unroute('**/api/auth/account');
  await page.route('**/api/auth/account', route => route.fulfill({ json: { administrator: true } }));
  await page.getByRole('button', { name: '清除本机登录凭据', exact: true }).click();
  await confirmation.getByRole('button', { name: '清除登录凭据', exact: true }).click();
  await expect(confirmation).toHaveCount(0);
  expect(calls).toEqual(['logout']);
});

test('账号卡片还是普通成员时也核对最新服主身份', async ({ page }) => {
  const calls = await entry(page, false);
  await page.route('**/api/auth/account', route => route.fulfill({ json: { administrator: true } }));
  const confirmation = await confirmClear(page);
  await expect(confirmation.getByRole('button', { name: '我能操作服务器，继续清除' })).toBeVisible();
  await expect(confirmation.getByRole('button', { name: '取消' })).toBeFocused();
  expect(calls).toEqual([]);
});
