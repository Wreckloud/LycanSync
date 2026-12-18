import { expect, test } from '@playwright/test';
import qrcode from 'qrcode-generator';

test.skip(process.env.TEST_ANDROID_CHAT !== '1', '使用打包后的 Android 群聊页面');
test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

test('配对前核对测试服，账号退出和移除只使用本机会话，预览不能接管通话', async ({ page }, testInfo) => {
  const user = { id: crypto.randomUUID(), nickname: '小白', avatar: '', administrator: false };
  const friend = { userId: crypto.randomUUID(), nickname: '小灰', avatar: '', role: 'OWNER' };
  const group = { id: crypto.randomUUID(), name: '周末开黑', avatar: '', description: '', role: 'MEMBER',
    memberCount: 2, members: [friend, { userId: user.id, nickname: user.nickname, avatar: '', role: 'MEMBER' }] };
  const token = 't'.repeat(43);
  const calls: string[] = [];
  const back = () => page.evaluate(() => window.dispatchEvent(new Event('lycan:android-back', { cancelable: true })));
  let connected = false;
  let multiDevice = false;
  let revoked = false;
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await page.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    calls.push(path);
    const json = (body: unknown) => route.fulfill({ json: body });
    if (path === '/api/auth/options') {
      if (!connected) return route.abort('connectionrefused');
      return json({ mode: 'invite', initialized: true, multiDevice, qqAvailable: true });
    }
    if (path === '/api/auth/devices/start') return json({ serverName: '测试服', code: '12345678', checkCode: '2468',
      proof: 'test-proof', expiresAt: new Date(Date.now() + 60000).toISOString() });
    if (path === '/api/auth/devices/exchange') {
      expect(request.postDataJSON()).toEqual({ proof: 'test-proof' });
      return json({ user, sessionToken: token });
    }
    if (revoked || request.headers().authorization !== 'Bearer ' + token) return route.fulfill({ status: 401 });
    if (path === '/api/auth/logout') {
      revoked = true;
      return route.fulfill({ status: 204 });
    }
    if (['/api/auth/me', '/api/auth/session', '/api/auth/account'].includes(path)) return json(user);
    if (path === '/api/groups') return json([group]);
    if (path.endsWith(group.id)) return json(group);
    if (path.endsWith('/messages')) {
      if (request.method() === 'POST') {
        const form = await new Response(new Uint8Array(request.postDataBuffer()!), {
          headers: { 'Content-Type': request.headers()['content-type'] },
        }).formData();
        expect(form.get('content')).toBe('我到了');
        return json({ id: form.get('messageId'), content: form.get('content'), senderUserId: user.id,
          senderNickname: user.nickname, type: 'TEXT', createdAt: new Date().toISOString(), attachment: null });
      }
      if (request.url().includes('afterMessageId')) return new Promise<void>(() => {});
      return json({ messages: [], hasMore: false });
    }
    if (path.endsWith('/presences')) return json([{ userId: friend.userId, status: 'ONLINE' }]);
    if (path.endsWith('/presence-changes') || path === '/api/chat/activity') return new Promise<void>(() => {});
    if (path.startsWith('/api/presence/')) return json({ runId: null, privacyVersion: 1, status: 'ONLINE',
      canMigrate: false, invisible: false, showActivity: false, showLastOnline: false });
    if (path === '/api/rtc/room-occupancies') return json([{ groupId: group.id, participantCount: 1 }]);
    if (path === '/api/rtc/room-summary') return json({ participantCount: 1,
      participants: [{ participantIdentity: 'user-' + friend.userId, displayName: friend.nickname }] });
    if (path === '/api/rtc/voice-time') return json({ seconds: 0 });
    return route.fulfill({ status: 404 });
  });

  // MuMu 的 Android 12 系统 WebView 110 缺少组合取消信号和 Popover。
  await page.addInitScript(() => {
    Reflect.deleteProperty(AbortSignal, 'any');
    Reflect.deleteProperty(HTMLElement.prototype, 'showPopover');
    // 测试替身跨刷新保留状态，不将生产凭据写进页面存储。
    Object.assign(window, { lycanSession: {
      restore: () => sessionStorage.getItem('mockSession') ?? '',
      requiresLogin: () => sessionStorage.getItem('mockManual') === 'true',
      remember(token: string) {
        sessionStorage.setItem('mockSession', token);
        return this.setManualLogin(true);
      },
      setManualLogin(manual: boolean) { sessionStorage.setItem('mockManual', String(manual)); return true; },
      clear() { sessionStorage.removeItem('mockSession'); return true; },
    } });
  });
  await page.goto('/');
  await expect(page.getByRole('alert')).toContainText('连接不到本地测试服');
  await button('更多').tap();
  await button('清理缓存').tap();
  await page.getByRole('dialog').getByRole('button', { name: '清理缓存' }).tap();
  await expect(page.getByText(/缓存已清理/)).toBeVisible();
  await button('更多').tap();
  await page.screenshot({ path: testInfo.outputPath('offline.png'), animations: 'disabled' });
  connected = true;
  await button('重新连接').tap();
  await expect(page.getByLabel('邀请或登录链接')).toBeVisible();
  await expect(button('用其他设备登录')).toHaveCount(0);
  multiDevice = true;
  await page.reload();
  await expect(button('用其他设备登录')).toBeVisible();
  await expect(button('QQ 登录')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('login.png'), animations: 'disabled' });
  await button('用其他设备登录').tap();
  await expect(page.getByLabel('设备名称')).toHaveValue('我的设备');
  expect(await back()).toBe(false);
  await button('用其他设备登录').tap();
  await button('获取配对码').tap();
  await button('已确认，登录').tap();
  await expect(button('登录')).toBeVisible();
  await page.reload();
  await button('登录').tap();
  await expect(page.locator('.voice-preview-member strong')).toHaveText(friend.nickname);
  await page.reload();
  await expect(page.locator('.voice-preview-member strong')).toHaveText(friend.nickname);
  await expect(button('加入当前群组语音')).toHaveCount(0);
  const rail = page.locator('.group-button').first();
  await button('群聊').tap();
  await rail.tap();
  await button('群聊').tap();
  await rail.press('Enter');
  await page.getByLabel('消息内容').fill('我到了');
  await button('发送消息').tap();
  await expect(page.locator('.chat-message-content')).toHaveText('我到了');
  await page.screenshot({ path: testInfo.outputPath('chat.png'), animations: 'disabled' });
  const message = page.locator('.chat-message-content');
  const bounds = (await message.boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [
    { x: bounds.x + 8, y: bounds.y + 8 },
  ] });
  const actions = page.locator('.chat-action-dialog[open]');
  await expect(actions).toBeVisible();
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
  await expect(actions).toBeVisible();
  expect(await back()).toBe(false);
  await expect(page.locator('.chat-action-dialog')).toHaveCount(0);
  await expect(page.locator('.chat-message > .chat-message-actions')).toHaveCount(1);
  await message.click({ button: 'right' });
  await expect(actions).toBeVisible();
  await page.touchscreen.tap(8, 8);
  await expect(page.locator('.chat-action-dialog')).toHaveCount(0);
  await page.getByLabel('消息内容').fill('稍等');
  await button('成员').tap();
  await expect(page.getByRole('complementary', { name: '群组成员' })).toBeVisible();
  expect(await back()).toBe(false);
  await button('设置').tap();
  await expect(page.locator('.settings-view')).toBeVisible();
  await button('客户端').tap();
  await expect(button('清理缓存')).toBeVisible();
  await button('清理缓存').scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('cache-settings.png'), animations: 'disabled' });
  expect(await back()).toBe(false);
  await expect(button('客户端')).toBeVisible();
  expect(await back()).toBe(false);
  await expect(page.locator('.settings-view')).toHaveCount(0);
  await expect(page.getByLabel('消息内容')).toHaveValue('稍等');
  expect(await back()).toBe(true);
  await button('个人菜单').tap();
  await expect(button('退出登录')).toBeVisible();
  expect(await back()).toBe(false);
  await expect(button('退出登录')).toHaveCount(0);
  await button('个人菜单').tap();
  await button('退出登录').tap();
  await expect(button('登录')).toBeVisible();
  await page.reload();
  await expect(button('登录')).toBeVisible();
  expect(revoked).toBe(false);
  await button('更多').tap();
  await button('清除本机登录凭据').tap();
  await button('清除登录凭据').tap();
  await expect(button('用其他设备登录')).toBeVisible();
  expect(revoked).toBe(true);
  expect(await page.evaluate(() => sessionStorage.getItem('mockSession'))).toBeNull();
  await expect.poll(() => page.evaluate(async () => {
    const request = indexedDB.open('lycan-content-cache');
    return new Promise<number>((resolve, reject) => {
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const count = request.result.transaction('contents').objectStore('contents').count();
        count.onsuccess = () => resolve(count.result);
        request.result.close();
      };
    });
  })).toBe(0);
  expect(calls.filter(path => /^\/api\/(rtc\/(token|voice-session)|auth\/devices\/remove)/.test(path))).toEqual([]);
});

test('原生语音仅主动加入时接管，本机切群需确认，撤销登录释放通话', async ({ page }, testInfo) => {
  const token = 's'.repeat(43);
  const user = { id: crypto.randomUUID(), nickname: '小白', avatar: '', administrator: false };
  const groups = ['周末开黑', '闲聊'].map(name => ({ id: crypto.randomUUID(), name, avatar: '', description: '',
    role: 'MEMBER', memberCount: 1, members: [{ userId: user.id, nickname: user.nickname, avatar: '', role: 'MEMBER' }] }));
  let multiDevice = false;
  let revoked = false;
  const webRtc: string[] = [];
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    const json = (body: unknown) => route.fulfill({ json: body });
    if (path === '/api/auth/options') return json({ mode: 'invite', initialized: true, multiDevice });
    if (revoked) return route.fulfill({ status: 401 });
    if (path.startsWith('/api/auth/')) return json(user);
    if (path === '/api/groups') return json(groups);
    const group = groups.find(item => path.endsWith(item.id));
    if (group) return json(group);
    if (path.endsWith('/messages')) return json({ messages: [], hasMore: false });
    if (path.endsWith('/presences') || path.endsWith('/room-occupancies')) return json([]);
    if (path.endsWith('/room-summary')) return json({ participantCount: 0, participants: [] });
    if (path.endsWith('/presence-changes') || path === '/api/chat/activity') return new Promise<void>(() => {});
    if (path.startsWith('/api/presence/')) return json({ privacyVersion: 1, status: 'ONLINE', invisible: false });
    if (/^\/api\/rtc\/(token|voice-session)/.test(path)) webRtc.push(path);
    return route.fulfill({ status: 404 });
  });
  await page.addInitScript(login => {
    let groupId: string | null = null;
    const calls: string[] = [];
    let shares = false;
    const layouts: string[][] = [];
    const publish = (phase: string, microphone: boolean) => window.dispatchEvent(new CustomEvent('lycan:voice', {
      detail: { phase, microphone, groupId, notice: '', members: groupId ? [
        { identity: 'a', name: '小灰', screen: shares ? 'screen-a' : undefined, audio: shares, speaking: true, mic: true, self: false },
        { identity: 'b', name: '阿夏', screen: shares ? 'screen-b' : undefined, speaking: false, mic: true, self: false },
        { identity: 'c', name: '小白', speaking: false, mic: microphone, self: true },
      ] : [] },
    }));
    Object.assign(window, {
      lycanSession: { restore: () => login, requiresLogin: () => false, clear: () => true },
      lycanVoice: {
        sync() { publish('idle', false); },
        watch(id: string, layout: string, audio: string, covered: boolean) {
          document.body.dataset.covered = String(covered);
          if (id !== groupId) throw new Error('观看目标群不匹配');
          layouts.push([audio, ...JSON.parse(layout).map((tile: string[]) => tile[0])]);
        },
        fullscreen(on: boolean) { document.body.dataset.fullscreen = String(on); },
        join(id: string, session: string) {
          calls.push(session === login ? id : 'wrong-session');
          groupId = id;
          publish('connected', true);
        },
        microphone(enabled: boolean) { calls.push(String(enabled)); publish('connected', enabled); },
        leave() { calls.push('leave'); groupId = null; publish('idle', false); },
      },
      voiceCalls: calls, layouts,
      share(on: boolean) { shares = on; publish('connected', false); },
    });
  }, token);
  const calls = () => page.evaluate(() => Reflect.get(window, 'voiceCalls') as string[]);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const join = button('加入当前群组语音');
  const rail = page.getByRole('navigation', { name: '群组' }).getByRole('button', { name: /打开群聊/ });
  await page.goto('/');
  await button('群聊').tap();
  await expect(rail).toHaveCount(2);
  await button('返回群聊').tap({ position: { x: 370, y: 240 } });
  await expect(join).toHaveCount(0);
  multiDevice = true;
  await page.reload();
  await button('群聊').tap();
  await page.screenshot({ path: testInfo.outputPath('groups.png'), animations: 'disabled' });
  await rail.first().press('Enter');
  expect(await calls()).toEqual([]);
  await join.tap();
  await expect(page.getByTestId('callbar')).toContainText(groups[0].name);
  await button('关闭麦克风').tap();
  await page.screenshot({ path: testInfo.outputPath('voice.png'), animations: 'disabled' });
  await expect(page.locator('.viewing-fold')).toHaveCount(0);
  const grip = page.locator('.mobile-grip');
  await expect(page.locator('.mobile-cards .is-speaking strong')).toHaveText('小灰');
  await grip.tap();
  await expect(button('展开成员卡片')).toBeVisible();
  await grip.tap();
  await expect(button('收起成员卡片')).toBeVisible();
  const layout = () => page.evaluate(() => (Reflect.get(window, 'layouts') as string[][]).at(-1));
  await page.evaluate(() => Reflect.get(window, 'share')(true));
  await expect(button('观看小灰的共享画面')).toBeVisible();
  expect(await layout()).toBeUndefined();
  await button('观看小灰的共享画面').tap();
  await expect.poll(layout).toEqual(['screen-a', 'screen-a']);
  await grip.tap();
  await expect.poll(layout).toEqual(['']);
  await grip.hover(); // 等收起动画结束再取拖动起点。
  const bounds = (await grip.boundingBox())!;
  await page.mouse.move(190, bounds.y + 16);
  await page.mouse.down();
  await page.mouse.move(190, bounds.y + 180, { steps: 8 });
  await page.mouse.up();
  await expect.poll(layout).toEqual(['screen-a', 'screen-a']);
  await expect(page.locator('.stage-space')).toHaveCSS('height', '164px');
  await button('成员').tap();
  await expect(page.locator('body')).toHaveAttribute('data-covered', 'true');
  expect(await layout()).toEqual(['screen-a', 'screen-a']);
  await page.evaluate(() => window.dispatchEvent(new Event('lycan:android-back', { cancelable: true })));
  await expect(page.locator('body')).toHaveAttribute('data-covered', 'false');
  expect(await layout()).toEqual(['screen-a', 'screen-a']);
  await button('网格观看').tap();
  await expect.poll(layout).toEqual(['screen-a', 'screen-a', 'screen-b']);
  await button('关闭共享声音').tap();
  await expect.poll(layout).toEqual(['', 'screen-a', 'screen-b']);
  await button('全屏观看').tap();
  await expect(page.locator('body')).toHaveAttribute('data-fullscreen', 'true');
  await page.setViewportSize({ width: 844, height: 390 });
  await button('聚焦阿夏').tap();
  await expect.poll(layout).toEqual(['', 'screen-b']);
  await page.evaluate(() => window.dispatchEvent(new Event('lycan:android-back', { cancelable: true })));
  await expect(page.locator('body')).toHaveAttribute('data-fullscreen', 'false');
  await page.setViewportSize({ width: 390, height: 844 });
  await grip.tap();
  await expect.poll(layout).toEqual(['']);
  await grip.tap();
  await expect.poll(layout).toEqual(['', 'screen-b']);
  await page.evaluate(() => Reflect.get(window, 'share')(false));
  await expect.poll(layout).toEqual(['']);
  await expect(grip).toBeVisible();
  await button('打开麦克风').tap();
  await button('群聊').tap();
  await rail.last().tap();
  await expect(grip).toHaveCount(0);
  await join.tap();
  await button('取消').tap();
  expect(await calls()).toEqual([groups[0].id, 'false', 'true']);
  await join.tap();
  await button('切换').tap();
  await expect(page.getByTestId('callbar')).toContainText(groups[1].name);
  await page.locator('.mobile-bar .call-state').tap();
  await page.screenshot({ path: testInfo.outputPath('actions.png'), animations: 'disabled' });
  await button('离开语音').tap();
  await expect(page.getByTestId('callbar')).toHaveCount(0);
  await join.tap();
  await button('个人菜单').tap();
  await button('退出登录').tap();
  await expect(page.getByRole('dialog')).toContainText('退出将结束语音通话');
  await page.getByRole('dialog').getByText('取消').tap();
  await button('群聊').tap();
  revoked = true;
  await rail.first().tap();
  await expect(button('用其他设备登录')).toBeVisible();
  expect(await calls()).toEqual([groups[0].id, 'false', 'true', groups[1].id, 'leave', groups[1].id, 'leave']);
  expect(webRtc).toEqual([]);
});

test('安卓 QQ 仅接收当前浏览器授权，取消、错配和重复返回不能兑换', async ({ page }, testInfo) => {
  const token = 's'.repeat(43);
  const user = { id: crypto.randomUUID(), nickname: '已绑定账号', avatar: '', administrator: false };
  const requests = ['a', 'b', 'c'].map(letter => letter.repeat(43));
  let starts = 0;
  let exchanges = 0;
  let challenge = '';
  await page.addInitScript(() => {
    Object.assign(window, {
      lycanSession: {
        restore: () => sessionStorage.getItem('session') ?? '', requiresLogin: () => true,
        remember(token: string) { sessionStorage.setItem('session', token); return true; },
      },
      lycanQq: { open(id: string) { sessionStorage.setItem('opened', id); return true; } },
    });
  });
  await page.route('**/api/**', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname.endsWith('/options')) return route.fulfill({ json: {
      mode: 'invite', initialized: true, multiDevice: true, qqAvailable: true,
    } });
    if (url.pathname.endsWith('/qq/start')) {
      expect(req.postDataJSON()).toMatchObject({ desktop: true, binding: false });
      challenge = req.postDataJSON().challenge;
      const request = requests[starts++];
      const server = starts === 1 ? 'https://wrong.invalid' : url.origin;
      return route.fulfill({ json: { request, authorizationUrl: server + '/api/auth/qq/authorize?request=' + request } });
    }
    if (url.pathname.endsWith('/qq/exchange')) {
      exchanges++;
      const { request, verifier } = req.postDataJSON();
      expect(request).toBe(requests[2]);
      const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
      expect(Buffer.from(hash).toString('hex')).toBe(challenge);
      return route.fulfill({ json: { user, sessionToken: token, newAccount: false } });
    }
    if (req.headers().authorization === 'Bearer ' + token) return route.fulfill({ json: user });
    return route.fulfill({ status: 401 });
  });
  const login = page.getByRole('button', { name: 'QQ 登录', exact: true });
  const callback = (detail: string) => page.evaluate(detail =>
    window.dispatchEvent(new CustomEvent('lycan:qq-return', { detail })), detail);
  await page.goto('/');
  await expect(login).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('qq-login.png'), animations: 'disabled' });
  await login.tap();
  await expect(page.getByText('QQ 授权地址与当前服务器不匹配。')).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('opened'))).toBeNull();
  await login.tap();
  await page.getByRole('button', { name: '取消授权等待' }).tap();
  await callback(requests[1]);
  await login.tap();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('opened'))).toBe(requests[2]);
  await callback(requests[1]);
  await callback(requests[2]);
  await callback(requests[2]);
  await expect(page.getByText(user.nickname)).toBeVisible();
  await page.reload();
  await expect(page.getByText(user.nickname)).toBeVisible();
  expect(exchanges).toBe(1);
});

test('扫码只核对设备，授权前停止相机，取消及迟到权限不保留视频轨道', async ({ page, baseURL }, testInfo) => {
  const user = { id: crypto.randomUUID(), nickname: '小白', avatar: '', administrator: false, ownedGroups: [] };
  const pairing = { id: crypto.randomUUID(), deviceName: '书房电脑', checkCode: '0327' };
  const qr = qrcode(0, 'M');
  qr.addData('LycanSync:pair:1:' + baseURL + '#01234567');
  qr.make();
  const image = qr.createDataURL(6);
  let finishPreview!: () => void;
  const previewGate = new Promise<void>(resolve => { finishPreview = resolve; });
  let previews = 0;
  let approvals = 0;
  await page.route('**/api/**', async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const json = (body: unknown) => route.fulfill({ json: body });
    if (path === '/api/auth/options') return json({ mode: 'invite', initialized: true, multiDevice: true });
    if (path === '/api/auth/devices') return json([{ id: 'a', deviceName: '手机', current: true }]);
    if (path === '/api/auth/devices/preview') {
      expect(req.postDataJSON()).toEqual({ code: '01234567' });
      previews++;
      await previewGate;
      return json({ pairing, serverName: '测试服', nickname: user.nickname });
    }
    if (path === '/api/auth/devices/approve') {
      expect(req.postDataJSON()).toEqual({ id: pairing.id });
      approvals++;
      return route.fulfill({ status: 204 });
    }
    if (path.startsWith('/api/auth/')) return json(user);
    if (path === '/api/groups' || path.endsWith('/room-occupancies')) return json([]);
    if (path.startsWith('/api/presence/')) return json({ privacyVersion: 1, status: 'ONLINE', invisible: false });
    return route.fulfill({ status: 404 });
  });
  await page.addInitScript(() => {
    Object.assign(window, { lycanSession: { restore: () => 's'.repeat(43), requiresLogin: () => false } });
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 480;
    const ctx = canvas.getContext('2d')!;
    const tracks: CanvasCaptureMediaStreamTrack[] = [];
    let grant: (() => void) | undefined;
    Object.assign(navigator.mediaDevices, {
      async getUserMedia(constraints: MediaStreamConstraints) {
        if (constraints.audio !== false || !constraints.video) throw new Error('只允许视频');
        if (sessionStorage.mode === 'denied') throw new DOMException('denied', 'NotAllowedError');
        if (sessionStorage.mode === 'pending') await new Promise<void>(resolve => {
          grant = resolve;
          sessionStorage.waiting = 'yes';
        });
        ctx.fillStyle = 'white';
        ctx.fillRect(0, 0, 480, 480);
        const stream = canvas.captureStream(0);
        tracks.push(stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack);
        return stream;
      },
    });
    window.addEventListener('grant', () => grant?.());
    window.addEventListener('show-qr', async event => {
      const img = new Image();
      img.src = (event as CustomEvent<string>).detail;
      await img.decode();
      tracks.at(-1)!.requestFrame();
      ctx.drawImage(img, 50, 50, 380, 380);
    });
    Object.defineProperty(window, 'testTracks', { get: () => tracks.map(track => track.readyState) });
  });
  await page.goto('/');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const scan = button('扫码添加设备');
  const tracks = () => page.evaluate(() => Reflect.get(window, 'testTracks'));
  await button('设置').tap();
  await button('账号设置').tap();
  await button('管理设备').tap();
  await expect(scan).toBeVisible();
  expect(await tracks()).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('scan-entry.png'), animations: 'disabled' });
  await page.evaluate(() => { sessionStorage.mode = 'denied'; });
  await scan.tap();
  await expect(page.getByText(/无法使用相机/)).toBeVisible();
  await expect(page.getByPlaceholder('8 位配对码')).toBeEditable();
  await page.evaluate(() => { sessionStorage.mode = 'pending'; });
  await scan.tap();
  await expect.poll(() => page.evaluate(() => sessionStorage.waiting)).toBe('yes');
  await button('取消扫码').tap();
  await page.evaluate(() => { sessionStorage.mode = ''; window.dispatchEvent(new Event('grant')); });
  await expect.poll(tracks).toEqual(['ended']);
  await scan.tap();
  await expect(page.getByText(/放入取景框/)).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('lycan:scan-stop')));
  await expect.poll(tracks).toEqual(['ended', 'ended']);
  await scan.tap();
  await expect(page.getByText(/放入取景框/)).toBeVisible();
  const other = qrcode(0, 'M');
  other.addData('LycanSync:pair:1:https://other.invalid#01234567');
  other.make();
  await page.evaluate(detail => window.dispatchEvent(new CustomEvent('show-qr', { detail })), other.createDataURL(6));
  await expect(page.getByText(/请扫描同一服务器/)).toBeVisible();
  expect(previews).toBe(0);
  await scan.tap();
  await expect(page.getByText(/放入取景框/)).toBeVisible();
  await expect(page.getByText(/扫码已超时/)).toBeVisible({ timeout: 35_000 });
  expect(await tracks()).toEqual(['ended', 'ended', 'ended', 'ended']);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await scan.tap();
  await expect(page.getByText(/放入取景框/)).toBeVisible();
  const dialog = page.locator('.login-devices');
  expect(await dialog.evaluate(el => el.getAnimations().length)).toBe(0);
  await page.keyboard.press('Escape');
  await expect(scan).toBeVisible();
  expect(await tracks()).toEqual(Array(5).fill('ended'));
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.addStyleTag({ content: '.login-devices { --motion-layout-duration: 5s; }' });
  await scan.tap();
  await expect(page.getByText(/放入取景框/)).toBeVisible();
  expect(await dialog.evaluate(el => el.getAnimations().some(a =>
    (a.effect as KeyframeEffect).getKeyframes().some(k => k.height)))).toBe(true);
  await page.evaluate(detail => window.dispatchEvent(new CustomEvent('show-qr', { detail })), image);
  await expect(page.getByText('正在核对设备…')).toBeVisible();
  await expect(scan).toHaveCount(0);
  await expect(button('允许登录')).toHaveCount(0);
  expect(await tracks()).toEqual(Array(6).fill('ended'));
  await page.evaluate(detail => window.dispatchEvent(new CustomEvent('show-qr', { detail })), image);
  finishPreview();
  await expect(page.getByText('核对码 0327')).toBeVisible();
  expect(await tracks()).toEqual(Array(6).fill('ended'));
  expect(previews).toBe(1);
  expect(approvals).toBe(0);
  await page.screenshot({ path: testInfo.outputPath('scan-confirm.png'), animations: 'disabled' });
  await button('允许登录').tap();
  await expect(page.getByText(/已确认。请在新设备/)).toBeVisible();
  expect(approvals).toBe(1);
});

test('启动期间断网保留凭据，服务器明确撤销后才清除', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, { lycanSession: {
      restore: () => 's'.repeat(43), requiresLogin: () => false,
      clear() { sessionStorage.setItem('cleared', 'yes'); return true; },
    } });
  });
  let revoked = false;
  await page.route('**/api/**', async route => {
    if (route.request().url().endsWith('/options')) {
      expect(route.request().headers().authorization).toBeUndefined();
      return route.fulfill({ json: { mode: 'invite', initialized: true, multiDevice: true } });
    }
    expect(route.request().headers().authorization).toBe('Bearer ' + 's'.repeat(43));
    return revoked ? route.fulfill({ status: 401 }) : route.abort('connectionrefused');
  });
  await page.goto('/');
  await expect(page.getByRole('alert')).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('cleared'))).toBeNull();
  await expect(page.getByRole('button', { name: '用其他设备登录' })).toHaveCount(0);
  revoked = true;
  await page.getByRole('button', { name: '重新连接' }).tap();
  await expect(page.getByRole('button', { name: '用其他设备登录' })).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('cleared'))).toBe('yes');
});

test('单端服只检查本服链接，取消不兑换，确认服主登录前说明旧设备会退出', async ({ page }, testInfo) => {
  const token = 'x'.repeat(43);
  const user = { id: crypto.randomUUID(), nickname: '小狼', administrator: true, avatar: '' };
  let previews = 0;
  let redemptions = 0;
  await page.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/auth/options') return route.fulfill({ json: { mode: 'invite', initialized: true, multiDevice: false } });
    if (path === '/api/auth/access/preview') {
      expect(request.postDataJSON()).toEqual({ token });
      previews++;
      return route.fulfill({ json: { kind: 'OWNER_LOGIN', status: 'PENDING', serverName: '测试服' } });
    }
    if (path === '/api/auth/access/redeem') {
      expect(request.postDataJSON().token).toBe(token);
      redemptions++;
      return route.fulfill({ json: { user, sessionToken: 's'.repeat(43) } });
    }
    return route.fulfill({ status: 401 });
  });
  await page.goto('/');
  const input = page.getByLabel('邀请或登录链接');
  await expect(input).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('single.png'), animations: 'disabled' });
  const link = new URL('/join#token=' + token, page.url()).href;
  for (const invalid of ['https://other.invalid/join#token=' + token, link + '&token=' + token]) {
    await input.fill(invalid);
    await page.getByRole('button', { name: '检查链接' }).tap();
    await expect(page.getByText('请粘贴本服完整的邀请或登录链接。')).toBeVisible();
  }
  expect(previews).toBe(0);
  for (const action of ['取消', '确认登录']) {
    await input.fill(link);
    await page.getByRole('button', { name: '检查链接' }).tap();
    await expect(page.getByText(/旧设备会退出登录/)).toBeVisible();
    expect(redemptions).toBe(0);
    await page.getByRole('button', { name: action, exact: true }).tap();
  }
  await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
  expect(redemptions).toBe(1);
});
