import { expect, test, type Page } from '@playwright/test';

test('同账号三端独立配对、收发、已读与隐身同步、离线补齐和单端撤销', async ({ page, browser, request }, testInfo) => {
  test.skip(!process.env.TEST_READER || !process.env.TEST_OBSERVER, '由 MultiDeviceBrowserIT 提供临时账号');
  test.setTimeout(90_000);
  const reader = { Authorization: 'Bearer ' + process.env.TEST_READER };
  const observer = { Authorization: 'Bearer ' + process.env.TEST_OBSERVER };
  const group = await request.post('/api/groups', { headers: observer, data: { name: '周末开黑' } });
  expect(group.status()).toBe(201);
  const groupId = (await group.json()).id;
  const invite = await request.post('/api/groups/' + groupId + '/account-invitations', { headers: observer });
  expect(invite.ok()).toBe(true);
  const code = new URLSearchParams(new URL((await invite.json()).url).hash.slice(1)).get('group');
  expect(code).toBeTruthy();
  const joined = await request.post('/api/groups/join', { headers: reader, data: { code } });
  expect(joined.ok()).toBe(true);
  expect(await joined.json()).toMatchObject({ id: groupId, role: 'MEMBER' });
  const other = await browser.newContext({ baseURL: testInfo.project.use.baseURL });
  const second = await other.newPage();
  const streamedIds = new Set<string>();
  let queries = 0;
  second.on('websocket', socket => {
    if (new URL(socket.url()).pathname !== '/api/chat/stream') return;
    socket.on('framereceived', frame => {
      const page = JSON.parse(String(frame.payload));
      for (const message of page.messages) streamedIds.add(message.id);
    });
  });
  second.on('request', req => {
    if (req.method() === 'GET' && new URL(req.url()).pathname.endsWith('/messages')) queries++;
  });
  const clientIds = new Map<Page, string>();
  const calls: string[] = [];
  async function send(client: Page, text: string) {
    const field = client.getByLabel('消息内容');
    await field.click();
    await field.fill(text);
    await expect(field).toHaveValue(text);
    await expect(client.getByRole('button', { name: '发送消息', exact: true })).toBeEnabled();
    const sent = client.waitForResponse(response => response.url().endsWith('/messages')
      && response.request().method() === 'POST', { timeout: 10000 });
    await field.press('Enter');
    expect((await sent).ok()).toBe(true);
    await expect(client.getByText(text, { exact: true })).toBeVisible();
  }
  try {
    for (const client of [page, second]) {
      client.on('request', req => {
        const path = new URL(req.url()).pathname;
        if (path.startsWith('/api/')) calls.push(path);
        if (path === '/api/chat/activity') clientIds.set(client, req.postDataJSON().clientId);
      });
      // 未启用媒体服务，名单与时长使用空房间。其余请求交给随机端口的真实 API。
      await client.route('**/api/rtc/room-*', route => route.fulfill({
        json: route.request().url().includes('occupancies') ? [] : { participantCount: 0, participants: [] },
      }));
      await client.route('**/api/rtc/voice-time*', route => route.fulfill({ json: { seconds: 0 } }));
    }
    await page.route(url => url.origin === testInfo.project.use.baseURL && url.pathname.startsWith('/api/') && !url.pathname.startsWith('/api/rtc/'),
      route => route.continue({ headers: { ...route.request().headers(), ...reader } }));
    await page.addInitScript(() => localStorage.setItem('lycansync.own-messages-right.v1', 'true'));
    await page.goto('/');
    await expect(page.getByLabel('消息内容')).toBeVisible();
    await second.goto('/');
    await second.getByRole('button', { name: '用其他设备登录' }).click();
    await second.getByLabel('设备名称').fill('测试设备乙');
    await second.getByRole('button', { name: '获取配对码' }).click();
    const code = (await second.locator('.pair-code').innerText()).replaceAll(' ', '');
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await page.getByRole('button', { name: '管理设备' }).click();
    const dialog = page.getByRole('dialog', { name: '登录设备' });
    await dialog.getByPlaceholder('8 位配对码').fill(code);
    await dialog.getByRole('button', { name: '核对设备' }).click();
    await expect(dialog).toContainText('测试设备乙');
    await expect(dialog).toContainText(await second.locator('.pairing-card p strong').innerText());
    await dialog.getByRole('button', { name: '允许登录' }).click();
    await expect(dialog).toContainText('已确认。');
    await second.getByRole('button', { name: '已确认，登录' }).click();
    await second.getByRole('button', { name: '登录', exact: true }).click();
    await expect(second.getByLabel('消息内容')).toBeVisible();
    await page.reload();
    await expect(page.locator('.chat-panel article').first()).toBeVisible();
    const beforeDelivery = queries;
    await send(page, '今晚八点在西门集合');
    const original = page.locator('.chat-message').filter({ hasText: '今晚八点在西门集合' });
    const id = await original.getAttribute('data-message-id');
    const row = (client: Page) => client.locator(`[data-message-id="${id}"]`);
    await row(second).hover();
    expect(streamedIds.has(id!)).toBe(true);
    expect(queries).toBe(beforeDelivery);
    await row(second).locator('.chat-reply-action').click();
    await send(second, '收到，八点见。');
    await expect(page.locator('.chat-reply-link')).toContainText('西门');

    // 同时编辑同一条消息，另一端保存后，本机的旧稿不能覆盖新版本。
    for (const client of [second, page]) {
      await row(client).hover();
      await row(client).locator('.chat-more-action').click();
      await row(client).getByRole('button', { name: '修改消息' }).click();
      await expect(client.getByLabel('消息内容')).toHaveValue('今晚八点在西门集合');
    }
    await second.getByLabel('消息内容').fill('乙端还没保存的内容');
    await page.getByLabel('消息内容').fill('今晚八点在北门集合');
    await page.getByRole('button', { name: '保存修改' }).click();
    for (const client of [page, second]) {
      await expect(row(client).locator('.chat-message-content')).toHaveText('今晚八点在北门集合');
      await expect(row(client).locator('.chat-edited')).toBeVisible();
      await expect(client.locator('.chat-reply-link')).toContainText('今晚八点在北门集合 · 原消息已修改');
    }
    await second.getByRole('button', { name: '保存修改' }).click();
    await expect(second.locator('.chat-edit-error')).toContainText('原消息已变化');
    await expect(second.getByLabel('消息内容')).toHaveValue('乙端还没保存的内容');
    const captureEdit = async (client: Page, name: string) => {
      const clip = await client.locator('.chat-panel').evaluate(panel => {
        const bounds = panel.getBoundingClientRect();
        const top = panel.querySelector('.chat-message.is-own')!.getBoundingClientRect().top - 40;
        return { x: bounds.left, y: top, width: bounds.width, height: bounds.bottom - top };
      });
      await client.screenshot({ path: testInfo.outputPath(name), clip, animations: 'disabled' });
    };
    await captureEdit(second, 'edit-conflict.png');
    await second.getByRole('button', { name: '取消修改' }).click();
    await expect(row(second).locator('.chat-message-content')).toHaveText('今晚八点在北门集合');
    await expect(page.locator('.group-unread-badge')).toHaveCount(0);
    await expect(second.locator('.group-unread-badge')).toHaveCount(0);
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await second.getByRole('button', { name: '设置', exact: true }).click();
    // 第三端仅通过公开接口配对和读取快照，不打开聊天，也不能因此推进已读。
    const start = await request.post('/api/auth/devices/start', { data: { deviceName: '测试设备丙' } });
    expect(start.ok()).toBe(true);
    const { code: tabletCode, proof } = await start.json();
    const preview = await request.post('/api/auth/devices/preview', { headers: reader, data: { code: tabletCode } });
    expect(preview.ok()).toBe(true);
    const { pairing } = await preview.json();
    const approved = await request.post('/api/auth/devices/approve', { headers: reader, data: { id: pairing.id } });
    expect(approved.status()).toBe(204);
    const exchange = await request.post('/api/auth/devices/exchange', { data: { proof } });
    expect(exchange.ok()).toBe(true);
    const tablet = { Authorization: 'Bearer ' + (await exchange.json()).sessionToken };
    const peerMessage = await request.post('/api/groups/' + groupId + '/messages', {
      headers: observer, multipart: { content: '群友发来消息' },
    });
    expect(peerMessage.ok()).toBe(true);
    const snapshot = async () => {
      const response = await request.post('/api/chat/activity', { headers: tablet,
        data: { snapshot: true, clientId: crypto.randomUUID(), requestId: 1 } });
      expect(response.ok()).toBe(true);
      return (await response.json())[0].unreadCount;
    };
    await expect.poll(snapshot).toBe(1);
    await expect(page.locator('.group-unread-badge')).toHaveText('1');
    await expect(second.locator('.group-unread-badge')).toHaveText('1');
    expect(calls).not.toContain('/api/chat/activity/read');
    await second.keyboard.press('Escape');
    await expect(second.getByText('群友发来消息', { exact: true })).toBeVisible();
    await expect.poll(snapshot).toBe(0);
    await expect(page.locator('.group-unread-badge')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(page.getByText('群友发来消息', { exact: true })).toBeVisible();
    await expect(page.locator('.group-unread-badge')).toHaveCount(0);
    await other.setOffline(true);
    await second.evaluate(() => window.dispatchEvent(new Event('offline')));
    await row(page).hover();
    await row(page).locator('.chat-more-action').click();
    await row(page).getByRole('button', { name: '修改消息' }).click();
    await expect(page.getByRole('button', { name: '贴纸', exact: true })).toBeDisabled();
    await page.locator('.composer input[type=file]').setInputFiles('public/stickers/laugh.png');
    await page.getByRole('button', { name: '保存修改' }).click();
    await expect(row(page).locator('.chat-image-open img')).toBeVisible();
    await row(page).hover();
    await captureEdit(page, 'edit-image.png');
    await send(page, '断线期间发送');
    await other.setOffline(false);
    await second.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(second.getByText('断线期间发送', { exact: true })).toBeVisible();
    await expect(row(second).locator('.chat-image-open img')).toBeVisible();
    await expect(second.locator('.chat-reply-link')).toContainText('图片 · 原消息已修改');
    await page.getByRole('button', { name: '贴纸', exact: true }).click();
    await page.getByRole('button', { name: '添加贴纸：大笑' }).click();
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect(second.locator('.chat-sticker')).toHaveAttribute('alt', '[大笑]');
    await second.locator('.chat-sticker').hover();
    await second.locator('.chat-message').filter({ has: second.locator('.chat-sticker') }).locator('.chat-reply-action').click();
    await send(second, '这次是贴纸');
    await expect(page.locator('.chat-reply-link').last()).toContainText('[大笑]');
    expect(clientIds.size).toBe(2);
    expect(clientIds.get(page)).toBeTruthy();
    expect(clientIds.get(second)).toBeTruthy();
    expect(clientIds.get(page)).not.toEqual(clientIds.get(second));
    expect(calls).not.toContain('/api/rtc/token');
    await expect(second.locator('.chat-sync-status')).toHaveCount(0);
    await second.screenshot({ path: testInfo.outputPath('paired-chat.png') });
    const presence = await (await request.get('/api/presence/state', { headers: tablet })).json();
    expect(presence.invisible).toBe(false);
    const hidden = await request.post('/api/presence/privacy', { headers: tablet, data: {
      privacyVersion: presence.privacyVersion, invisible: true,
      showActivity: presence.showActivity, showLastOnline: presence.showLastOnline,
    } });
    expect(hidden.ok()).toBe(true);
    // 等待正常的设备心跳取回第三端的偏好，不能靠刷新页面或重新登录。
    for (const client of [page, second]) {
      await expect(client.locator('.personal-copy small')).toHaveText('隐身', { timeout: 30_000 });
    }
    const devices: { id: string; deviceName: string | null }[] =
      await (await request.get('/api/auth/devices', { headers: reader })).json();
    expect(devices).toHaveLength(3);
    const target = devices.find(device => device.deviceName === '测试设备乙');
    expect(target).toBeDefined();
    const removed = await request.post('/api/auth/devices/remove', { headers: reader, data: { id: target!.id } });
    expect(removed.status()).toBe(204);
    await expect(second.getByRole('button', { name: '用其他设备登录' })).toBeVisible({ timeout: 30000 });
    for (const headers of [reader, tablet]) {
      const state = await request.get('/api/presence/state', { headers });
      expect(state.ok()).toBe(true);
      expect(await state.json()).toMatchObject({ invisible: true, status: 'OFFLINE' });
    }
    const sent = await request.post('/api/groups/' + groupId + '/messages', {
      headers: tablet, multipart: { content: '平板仍可发言' },
    });
    expect(sent.ok()).toBe(true);
    await expect(page.getByText('平板仍可发言', { exact: true })).toBeVisible();
    await send(page, '撤销后仍可聊天');
  } finally { await other.close(); }
});
