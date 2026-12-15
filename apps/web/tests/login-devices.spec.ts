import { expect, test } from '@playwright/test';

test('两个独立窗口核对配对码，取消移除保留登录，确认后只退出另一端', async ({ page, browser }, testInfo) => {
  const context = await browser.newContext({ viewport: { width: 760, height: 780 } });
  const second = await context.newPage();
  const user = { id: '2d983469-4442-44f5-b5a8-f3819f16a611', nickname: '小狼', avatar: '', administrator: false };
  const proof = 'p'.repeat(43);
  const pairing = { id: 'pair', deviceName: '客厅电脑', checkCode: '0327' };
  let approved = false;
  let paired = false;
  try {
    for (const client of [page, second]) {
      await client.route(url => url.pathname.startsWith('/api/'), async route => {
        const path = new URL(route.request().url()).pathname;
        const json = (value: unknown) => route.fulfill({ json: value });
        const done = () => route.fulfill({ status: 204 });
        switch (path) {
          case '/api/auth/options': return json({ mode: 'invite', multiDevice: true, initialized: true });
          case '/api/auth/me': return client === page || paired ? json(user) : route.fulfill({ status: 401 });
          case '/api/auth/session': return json(user);
          case '/api/auth/account': return json({ administrator: false, ownedGroups: [] });
          case '/api/auth/qq/binding': return json({ bound: false });
          case '/api/groups': case '/api/rtc/room-occupancies': return json([]);
          case '/api/rtc/voice-time': return json({ seconds: 0 });
          case '/api/presence/state': case '/api/presence/device':
            return json({ runId: null, status: 'ONLINE', privacyVersion: 1, invisible: false, showActivity: false, showLastOnline: false });
          case '/api/auth/devices/start':
            expect(route.request().postDataJSON().deviceName).toBe(pairing.deviceName);
            return json({ ...pairing, code: '01234567', serverName: '测试服', proof, expiresAt: new Date(Date.now() + 180000) });
          case '/api/auth/devices/preview':
            expect(route.request().postDataJSON()).toEqual({ code: '01234567' });
            return json({ pairing, nickname: user.nickname, serverName: '测试服', owner: false });
          case '/api/auth/devices/approve':
            expect(route.request().postDataJSON()).toEqual({ id: pairing.id });
            approved = true;
            return done();
          case '/api/auth/devices/exchange':
            expect(route.request().postDataJSON()).toEqual({ proof });
            expect(approved).toBe(true);
            paired = true;
            return json({ user, sessionToken: 'b'.repeat(43) });
          case '/api/auth/devices':
            return json([{ id: 'a', current: true, deviceName: '书房电脑', lastUsedAt: '2026-12-15T01:00:00Z' },
              ...(paired ? [{ id: 'b', current: false, deviceName: pairing.deviceName, lastUsedAt: '2026-12-15T01:15:00Z' }] : [])]);
          case '/api/auth/devices/remove':
            expect(route.request().postDataJSON()).toEqual({ id: 'b' });
            paired = false;
            return done();
          default: return route.fulfill({ status: 503 });
        }
      });
    }
    await second.goto('/');
    await second.getByRole('button', { name: '用其他设备登录' }).click();
    await second.getByLabel('设备名称').fill(pairing.deviceName);
    await second.getByRole('button', { name: '获取配对码' }).click();
    await expect(second.getByText('0123 4567')).toBeVisible();
    await second.locator('.pairing-card').screenshot({ path: testInfo.outputPath('pair-code.png'), animations: 'disabled' });
    await page.goto('/');
    await page.getByRole('button', { name: '设置', exact: true }).click();
    const open = page.getByRole('button', { name: '管理设备' });
    await open.click();
    const dialog = page.getByRole('dialog', { name: '登录设备' });
    await dialog.getByPlaceholder('8 位配对码').fill('01234567');
    await dialog.getByRole('button', { name: '核对设备' }).click();
    await expect(dialog).toContainText('核对码 0327');
    expect(approved).toBe(false);
    await dialog.screenshot({ path: testInfo.outputPath('confirm.png'), animations: 'disabled' });
    await dialog.getByRole('button', { name: '允许登录' }).click();
    await expect(dialog).toContainText('已确认。');
    await second.getByRole('button', { name: '已确认，登录' }).click();
    await expect(second.locator('.account-preview')).toContainText(user.nickname);
    await dialog.getByRole('button', { name: '关闭' }).click();
    await open.click();
    await expect(dialog).toContainText(pairing.deviceName);
    await dialog.screenshot({ path: testInfo.outputPath('list.png'), animations: 'disabled' });
    await dialog.getByRole('button', { name: '退出', exact: true }).click();
    await dialog.getByRole('button', { name: '取消' }).click();
    expect(paired).toBe(true);
    await dialog.getByRole('button', { name: '退出', exact: true }).click();
    await dialog.getByRole('button', { name: '确认退出' }).click();
    await expect(dialog).toContainText('已退出该设备');
    await expect(dialog).not.toContainText(pairing.deviceName);
    await expect(dialog).toContainText('书房电脑');
    expect(paired).toBe(false);
  } finally { await context.close(); }
});
