import { expect, test } from '@playwright/test';
import jsQR from 'jsqr';

for (const role of ['成员', '服主', '旧服务器服主']) test(`${role}在原设备核对配对、允许登录后可以单独移除新设备`, async ({ page, browser }, testInfo) => {
  const owner = role !== '成员';
  const legacy = role === '旧服务器服主';
  const context = await browser.newContext({ viewport: { width: 760, height: 780 } });
  const second = await context.newPage();
  const user = { id: '2d983469-4442-44f5-b5a8-f3819f16a611', nickname: '小狼', avatar: '', administrator: owner };
  const proof = 'p'.repeat(43);
  const session = 'c26dfd52-94a8-41d8-9ff6-fe21f94b30ac';
  let invalidPreview = legacy;
  let terminalConfirmed = false;
  const pairing = { id: 'f7da7bc8-1437-4a36-b342-d224b7a54002', deviceName: '客厅电脑', checkCode: '0327' };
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
          case '/api/auth/account': return json({ administrator: owner, ownedGroups: [] });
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
            return json({ pairing: invalidPreview ? { ...pairing, id: pairing.id + '; invalid' } : pairing,
              nickname: user.nickname, serverName: '测试服', ...(legacy ? { owner } : { administrator: owner }) });
          case '/api/auth/devices/approve':
            expect(route.request().postDataJSON()).toEqual({ id: pairing.id });
            if (legacy && !terminalConfirmed) return route.fulfill({ status: 409, json: { detail: '请先在服务器终端确认本次配对。已确认仍无法登录时，请在新设备重新申请。' } });
            approved = true;
            return done();
          case '/api/auth/devices/exchange':
            expect(route.request().postDataJSON()).toEqual({ proof });
            expect(approved).toBe(true);
            paired = true;
            return json({ user, sessionToken: 'b'.repeat(43) });
          case '/api/auth/devices':
            return json([{ id: session, current: true, deviceName: '书房电脑', lastUsedAt: '2026-12-15T01:00:00Z' },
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
    await second.emulateMedia({ reducedMotion: owner ? 'reduce' : 'no-preference' });
    const form = second.locator('.pairing-card form');
    const initialHeight = await form.evaluate(el => el.clientHeight);
    if (!owner) await second.addStyleTag({ content: '.pairing-card { --motion-layout-duration: 5s; }' });
    await second.getByRole('button', { name: '获取配对码' }).click();
    await expect(second.getByText('0123 4567')).toBeVisible();
    const heights = await form.evaluate(el => {
      const motion = el.getAnimations().find(a => (a.effect as KeyframeEffect).getKeyframes().some(k => k.height));
      if (!motion) return [];
      motion.pause();
      motion.currentTime = 1000;
      const middle = el.clientHeight;
      motion.finish();
      return [middle, el.clientHeight];
    });
    if (owner) expect(heights).toEqual([]);
    else {
      expect(heights[0]).toBeGreaterThan(initialHeight);
      expect(heights[0]).toBeLessThan(heights[1]);
    }
    const codePosition = await second.locator('.pair-code').evaluate((el: HTMLElement) => el.offsetTop);
    const pixels = await second.getByAltText('设备配对二维码').evaluate(async (image: HTMLImageElement) => {
      await image.decode();
      const canvas = document.createElement('canvas');
      const size = canvas.width = canvas.height = image.clientWidth;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(image, 0, 0, size, size);
      return { size, values: [...ctx.getImageData(0, 0, size, size).data] };
    });
    expect(jsQR(new Uint8ClampedArray(pixels.values), pixels.size, pixels.size)?.data)
      .toBe('LycanSync:pair:1:' + new URL(second.url()).origin + '#01234567');
    expect(await second.locator('.pair-code').evaluate((el: HTMLElement) => el.offsetTop)).toBe(codePosition);
    await second.locator('.pairing-card').screenshot({ path: testInfo.outputPath('pair-code.png'), animations: 'disabled' });
    await page.goto('/');
    await page.getByRole('button', { name: '设置', exact: true }).click();
    const open = page.getByRole('button', { name: '管理设备' });
    await open.click();
    const dialog = page.getByRole('dialog', { name: '登录设备' });
    await dialog.getByPlaceholder('8 位配对码').fill('01234567');
    await dialog.getByRole('button', { name: '核对设备' }).click();
    if (legacy) {
      await expect(dialog).toContainText('配对申请或当前登录无效');
      await expect(dialog.locator('code')).toHaveCount(0);
      invalidPreview = false;
      await dialog.getByRole('button', { name: '核对设备' }).click();
    }
    await expect(dialog).toContainText('核对码 0327');
    await expect(dialog.locator('input[type=password]')).toHaveCount(0);
    if (legacy) {
      await expect(dialog.locator('code')).toHaveText('sudo python3 install.py --confirm-device ' + pairing.id + ' ' + session);
      await dialog.screenshot({ path: testInfo.outputPath('owner-confirm.png'), animations: 'disabled' });
      await dialog.getByRole('button', { name: '允许登录' }).click();
      await expect(dialog).toContainText('请先在服务器终端确认本次配对。');
      terminalConfirmed = true;
    } else {
      await expect(dialog.locator('code')).toHaveCount(0);
      await expect(dialog).not.toContainText('服务器终端');
      await expect(dialog.getByText(/新设备也将拥有服主管理权限/)).toHaveCount(owner ? 1 : 0);
    }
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
    if (owner) {
      await dialog.getByRole('button', { name: '关闭' }).click();
      await page.getByRole('button', { name: '服主管理', exact: true }).click();
      const actions = page.locator('.owner-account-actions');
      await expect(actions).toContainText('添加设备请到「账号设置 → 管理设备」配对');
      await expect(actions).toContainText('确认登录会退出其他设备并取消待确认的服主转让');
      await expect(actions).toContainText('sudo python3 install.py --owner-login');
    }
  } finally { await context.close(); }
});
