import { readFileSync } from 'node:fs';
import { expect, test, type Page, type Route } from '@playwright/test';
import type { ChatMessage } from '../src/chat/chatApi';

test.beforeEach(async ({ page }) => {
  // 未提供模拟的业务请求明确失败，不能落到 Vite 的真实服务器代理。
  await page.route(url => url.pathname.startsWith('/api/'), (route) => route.fulfill({ status: 503, json: { detail: '未提供的测试接口' } }));
  await page.route('**/api/presence/heartbeat', (route) => route.fulfill({ status: 204 }));
  await page.route('**/api/rtc/room-occupancies', (route) => route.fulfill({ json: [] }));
});

const groupId = '01b08c29-d1e5-4bca-987f-64946541e93b';
const user = { id: '2d983469-4442-44f5-b5a8-f3819f16a611', nickname: '群主', avatar: '', administrator: true };
const group = { id: groupId, name: '周末开黑', description: '', avatar: '', role: 'OWNER', memberCount: 1,
  createdAt: '2026-09-12T00:00:00Z', updatedAt: '2026-09-12T00:00:00Z',
  members: [{ userId: user.id, nickname: user.nickname, avatar: '', role: 'OWNER', joinedAt: '2026-09-12T00:00:00Z' }] };

function chatMessage(number: number, prefix = 'A'): ChatMessage {
  return { id: `${prefix}${String(number).padStart(2, '0')}`, senderUserId: user.id,
    senderNickname: user.nickname, type: 'TEXT', content: `${prefix}消息 ${number}`,
    createdAt: new Date(Date.UTC(2026, 8, 14, 0, 0, number)).toISOString(), attachment: null };
}

function imageMessage(number: number, attachmentId: string, width = 1600, height = 900, prefix = 'A'): ChatMessage {
  return { ...chatMessage(number, prefix), type: 'IMAGE', content: '',
    attachment: { id: attachmentId, contentType: 'image/png', width, height, byteSize: 68 } };
}

function fileMessage(id: string, attachmentId: string, fileName: string, content = ''): ChatMessage {
  return { id, senderUserId: user.id, senderNickname: user.nickname, type: 'FILE', content,
    createdAt: '2026-09-14T12:00:00Z', attachment: {
      id: attachmentId, contentType: 'application/octet-stream', byteSize: 3, fileName,
    } };
}

async function mockFileDeclaration(route: Route) {
  if (route.request().method() === 'DELETE') return route.fulfill({ status: 204 });
  if (route.request().method() === 'GET') return route.fulfill({ json: [] });
  const id = new URL(route.request().url()).pathname.split('/').at(-1)!;
  const body = route.request().postDataJSON();
  const pending = fileMessage(id, id, Buffer.from(body.encodedName, 'base64url').toString('utf8'), body.content);
  pending.attachment!.transferStatus = 'PENDING';
  return route.fulfill({ json: pending });
}

// 在各用例的群组通配路由之后注册，避免未模拟的状态读取返回 404 触发退群。
async function mockTransferPresences(page: Page) {
  await page.route('**/api/groups/*/presences', route => route.fulfill({ json: [{ userId: user.id, status: 'ONLINE' }] }));
  await page.route('**/api/groups/*/presence-changes*', () => new Promise<void>(() => {}));
}

async function mockChatShell(page: Page) {
  await page.route('**/api/chat/upload-limits', route => route.fulfill({ json: { maxFileBytes: 512 * 1024 ** 2, maxStorageBytes: 10 * 1024 ** 3 } }));
  await page.route('**/api/auth/options', (route) => route.fulfill({ json: { mode: 'invite', qqAvailable: false } }));
  await page.route('**/api/system/initialization', (route) => route.fulfill({ json: { initialized: true } }));
  await page.route('**/api/auth/me', (route) => route.fulfill({ json: user }));
  await page.route('**/api/rtc/room-summary*', (route) => route.fulfill({ json: { participantCount: 0, participants: [] } }));
}

for (const side of ['左', '右']) test(`靠${side}时纯文字修改保留发送时间，时间与工具栏同时显示`, async ({ page }, testInfo) => {
  if (side === '右') await page.addInitScript(() => localStorage.setItem('lycansync.own-messages-right.v1', 'true'));
  await page.setViewportSize({ width: 1040, height: 720 });
  await mockChatShell(page);
  const time = new Date();
  time.setHours(20, 34, 9, 0);
  const source = { ...chatMessage(1), senderNickname: '维克罗德', content: '走西门，门口集合。', createdAt: time.toISOString(),
    senderAvatar: 'data:image/png;base64,' + readFileSync('../../services/api/src/main/resources/account/default.png').toString('base64') };
  const content = '走北门，过桥集合。';
  await page.route('**/api/auth/me', route => route.fulfill({ json: { ...user, nickname: source.senderNickname,
    avatar: source.senderAvatar } }));
  await page.route('**/api/groups**', route => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (pathname.endsWith(groupId)) return route.fulfill({ json: group });
    if (pathname.endsWith('/messages/A01/edit')) {
      const data = route.request().postDataBuffer()!.toString();
      expect(data).toContain(content);
      expect(data).not.toContain('name="image"');
      return route.fulfill({ json: { ...source, content, editSequence: 2, editedAt: new Date(+time + 120000).toISOString() } });
    }
    if (pathname.endsWith('/messages')) return route.fulfill({ json: {
      messages: searchParams.has('afterMessageId') ? [] : [source], hasMore: false, replySupported: true,
      deletionCursor: 0, editCursor: 0 } });
    return route.fulfill({ status: 404 });
  });
  await mockTransferPresences(page);
  await page.goto('/');
  const row = page.locator('[data-message-id="A01"]');
  const input = page.getByRole('textbox', { name: '消息内容' });
  const stamp = row.locator('.chat-message-status time');
  const hint = page.getByRole('tooltip');
  const more = row.getByRole('button', { name: '更多', exact: true });
  const edit = row.getByRole('button', { name: '修改消息' });
  const menu = row.locator('.chat-more-menu');
  await input.hover();
  await expect(stamp).toHaveText('20:34:09');
  await expect(stamp).toHaveCSS('opacity', '0');
  await expect(stamp).not.toHaveAttribute('title');
  await expect(row.locator('.chat-edited')).toHaveCount(0);
  const originalBounds = await row.boundingBox();
  await row.screenshot({ path: testInfo.outputPath('time-rest.png'), animations: 'disabled' });
  const actions = row.locator('.chat-message-actions');
  for (const dismiss of ['outside', 'escape']) {
    await row.locator('.chat-message-content').click({ button: 'right' });
    await expect(actions).toHaveJSProperty('popover', 'auto');
    if (dismiss === 'outside') await input.click();
    else await page.keyboard.press('Escape');
    await expect(actions).toHaveJSProperty('popover', null);
    await expect(actions).toHaveCSS('border-top-width', '0px');
    expect(await row.boundingBox()).toEqual(originalBounds);
  }
  await row.hover();
  await expect(more).toHaveCSS('opacity', '1');
  await expect(row.locator('.chat-message-action:visible')).toHaveClass([
    /chat-copy-action/, /chat-reply-action/, /chat-more-action/,
  ]);
  await expect(hint).toHaveCount(0);
  await row.screenshot({ path: testInfo.outputPath('text-actions.png'), animations: 'disabled' });
  await expect(stamp).toHaveCSS('opacity', '1');
  await expect(stamp).toHaveAttribute('aria-label', /年\d+月\d+日周. 20:34:09/);
  const clock = (await stamp.boundingBox())!;
  const outer = (await more.boundingBox())!;
  if (side === '左') expect(clock.x).toBeGreaterThanOrEqual(outer.x + outer.width);
  else expect(clock.x + clock.width).toBeLessThanOrEqual(outer.x);
  expect(await row.boundingBox()).toEqual(originalBounds);
  await more.hover();
  await expect(stamp).toHaveCSS('opacity', '1');
  await page.mouse.down();
  const opacity = await actions.evaluate(async bar => {
    await Promise.all(bar.getAnimations({ subtree: true }).map(animation => animation.finished));
    return [...bar.querySelectorAll(':scope > button')].map(button => getComputedStyle(button).opacity);
  });
  await page.mouse.up();
  expect(opacity).toEqual(['1', '1', '1']);
  await expect(hint).toHaveCount(0);
  await expect(menu.getByRole('button')).toHaveClass([/chat-edit-action/, /chat-delete-action/]);
  await expect(menu).toHaveCSS('box-shadow', 'none');
  await expect(edit).toHaveCSS('height', '32px');
  await expect(edit).toBeFocused();
  expect(await row.boundingBox()).toEqual(originalBounds);
  const rect = (await row.boundingBox())!;
  const popup = (await menu.boundingBox())!;
  expect(popup.width).toBeLessThanOrEqual(110);
  const y = Math.min(rect.y, popup.y) - 10;
  await page.screenshot({ path: testInfo.outputPath('more.png'), animations: 'disabled', clip: {
    x: rect.x - 10, y, width: rect.width + 20, height: Math.max(rect.y + rect.height, popup.y + popup.height) - y + 10,
  } });
  await more.click();
  await expect(menu).toBeHidden();
  await more.press('Enter');
  await expect(edit).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await row.hover();
  const submit = page.locator('.composer > button[type="submit"]');
  const sendIcon = await submit.locator('svg').evaluate(icon => icon.outerHTML);
  const sendWidth = await submit.evaluate(button => button.clientWidth);
  await row.locator('.chat-reply-action').click();
  await expect(page.locator('.chat-reply-draft')).toContainText(source.content);
  await row.hover();
  await more.click();
  await edit.click();
  await expect(input).toHaveValue(source.content);
  await expect(page.locator('.chat-panel textarea')).toHaveCount(1);
  await expect(submit).toHaveText('');
  expect(await submit.locator('svg').evaluate(icon => icon.outerHTML)).toBe(sendIcon);
  expect(await submit.evaluate(button => button.clientWidth)).toBe(sendWidth);
  await input.fill(content);
  await page.locator('.composer').screenshot({ path: testInfo.outputPath('editing-text.png'), animations: 'disabled' });
  await input.press('Enter');
  await expect(row).toContainText(content);
  const mark = row.locator('.chat-edited');
  await row.hover();
  await expect(mark).toHaveText('已修改');
  await expect(hint).toHaveCount(0);
  await expect(row.locator('.chat-message-content')).toHaveCSS('padding-inline-end', '0px');
  const savedBounds = await row.boundingBox();
  const markBounds = await mark.boundingBox();
  await row.screenshot({ path: testInfo.outputPath('edited-rest.png'), animations: 'disabled' });
  await mark.hover();
  await expect(hint).toHaveText(/^最后修改于 .*20:36:09$/);
  await expect(stamp).toHaveText('20:34:09');
  expect(await mark.boundingBox()).toEqual(markBounds);
  expect(await row.boundingBox()).toEqual(savedBounds);
  await input.hover();
  await expect(hint).toHaveCount(0);
  await expect(stamp).toHaveAttribute('datetime', source.createdAt);
  await expect(input).toHaveValue('');
  await expect(page.locator('.chat-reply-draft')).toContainText(content, { timeout: 2000 });
  await page.setViewportSize({ width: 680, height: 720 });
  const name = row.locator('.chat-message-meta strong');
  const nameBounds = await name.boundingBox();
  await row.hover();
  await expect(stamp).toHaveCSS('opacity', '1');
  await expect(more).toHaveCSS('opacity', '1');
  await expect(hint).toHaveCount(0);
  expect(await name.boundingBox()).toEqual(nameBounds);
  expect(nameBounds!.height).toBeLessThan(22);
  expect(await row.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await row.screenshot({ path: testInfo.outputPath('narrow-hover.png'), animations: 'disabled' });
});

test('底部修改原消息并换图，保留引用、位置和未发草稿', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1040, height: 840 });
  await mockChatShell(page);
  // 换图使用实际宽高与消息一致的普通图片，避免把拉宽的贴纸当作聊天效果。
  const mapImage = async (gate: string) => Buffer.from(await page.evaluate(label => {
    const canvas = document.createElement('canvas');
    canvas.width = 350;
    canvas.height = 180;
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#c6e3db';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#213e36';
    context.font = 'bold 26px sans-serif';
    context.fillText(label, 34, 94);
    return canvas.toDataURL().split(',')[1]!;
  }, gate), 'base64');
  const original = await mapImage('西门集合');
  const replacement = await mapImage('北门集合');
  const when = (minute: number) => {
    const time = new Date();
    time.setHours(20, minute, 0, 0);
    return time.toISOString();
  };
  const peer = { senderUserId: 'peer', senderNickname: '归芒' };
  const first = { ...chatMessage(1), ...peer, content: '今晚从哪个门进？', createdAt: when(32) };
  const source = { ...imageMessage(2, 'old', 350, 180), content: '走西门，门口集合。', createdAt: when(34) };
  source.attachment!.byteSize = original.length;
  const reply = { ...chatMessage(3), ...peer, content: '这张是昨天的吧？今天好像走北门。', createdAt: when(36),
    replyTo: { id: source.id, available: true, senderNickname: '维克罗德', type: source.type, preview: null, fileName: null } };
  const updated = { ...source, content: '走北门，过桥集合。', editSequence: 4, editedAt: when(39),
    attachment: { ...source.attachment!, id: 'new', byteSize: replacement.length } };
  let saved = false;
  let attempts = 0;
  await page.route('**/api/auth/me', route => route.fulfill({ json: { ...user, nickname: '维克罗德',
    avatar: 'data:image/png;base64,' + readFileSync('../../services/api/src/main/resources/account/default.png').toString('base64') } }));
  await page.route('**/api/groups**', route => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (pathname.endsWith(groupId)) return route.fulfill({ json: group });
    if (pathname.includes('/attachments/')) return route.fulfill({ contentType: 'image/png',
      body: pathname.includes('/new') ? replacement : original });
    if (pathname.endsWith('/messages/A02/edit')) {
      const data = route.request().postDataBuffer()!.toString();
      expect(data).toContain('name="version"');
      expect(data).toContain('name="image"');
      expect(data).toContain(updated.content);
      if (!attempts++) return route.fulfill({ status: 503, json: { detail: '保存失败，请重试。' } });
      saved = true;
      return route.fulfill({ json: updated });
    }
    if (pathname.endsWith('/messages')) return route.fulfill({ json: {
      messages: searchParams.has('afterMessageId') ? [] : [first, source, reply], hasMore: false,
      replySupported: true, deletionCursor: 0, editCursor: saved ? 4 : 0, editedMessages: [] } });
    return route.fulfill({ status: 404 });
  });
  await mockTransferPresences(page);
  await page.goto('/');
  const row = page.locator('[data-message-id="A02"]');
  const quote = page.locator('[data-message-id="A03"] .chat-reply-link');
  const input = page.getByRole('textbox', { name: '消息内容' });
  const edit = row.getByRole('button', { name: '修改消息' });
  const save = page.getByRole('button', { name: '保存修改' });
  await expect(page.locator('.chat-more-action')).toHaveCount(1);
  await expect(row.locator('img.chat-image')).toBeVisible();
  await row.hover();
  await expect(row.locator('.chat-more-action')).toHaveCSS('opacity', '1');
  await expect(edit).toBeHidden();
  await row.screenshot({ path: testInfo.outputPath('actions.png'), animations: 'disabled' });
  await input.fill('我先进语音等你。');
  await row.locator('.chat-more-action').click();
  await edit.click();
  await expect(input).toHaveValue(source.content);
  await input.press('Escape');
  await expect(input).toHaveValue('我先进语音等你。');
  await row.hover();
  await row.locator('.chat-more-action').click();
  await edit.click();
  await page.getByRole('button', { name: '移除原附件' }).click();
  await input.fill('');
  await input.press('Enter');
  const dialog = page.getByRole('dialog', { name: '删除这条消息？' });
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(dialog).toHaveCount(0);
  await page.getByRole('button', { name: '取消修改' }).click();
  await row.hover();
  await row.locator('.chat-more-action').click();
  await edit.click();
  await expect(page.locator('.composer-edit-thumbnail')).toBeVisible();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: '换图' }).click();
  await (await chooser).setFiles({ name: '北门路线.png', mimeType: 'image/png', buffer: replacement });
  await input.fill(updated.content);
  await expect(save).toBeEnabled();
  await expect(row).toContainText(source.content);
  await expect(page.locator('.composer .composer-attachment-preview img')).toBeVisible();
  const capture = async (name: string) => {
    await page.mouse.move(5, 5);
    const panel = (await page.locator('.chat-panel').boundingBox())!;
    const firstRow = (await page.locator('[data-message-id="A01"]').boundingBox())!;
    await page.screenshot({ path: testInfo.outputPath(name), animations: 'disabled',
      clip: { x: panel.x, y: firstRow.y - 12, width: panel.width, height: panel.y + panel.height - firstRow.y + 12 } });
  };
  await capture('editing.png');
  await save.click();
  await expect(page.locator('.chat-edit-error')).toContainText('保存失败');
  await expect(input).toHaveValue(updated.content);
  await expect(row).toContainText(source.content);
  await save.click();
  await row.locator('.chat-edited').hover();
  await expect(page.getByRole('tooltip')).toHaveText(/^最后修改于 .*20:39:00$/);
  await expect(input).toHaveValue('我先进语音等你。');
  await expect(quote).toContainText('原消息已修改');
  await expect(row).toContainText(updated.content);
  await expect(row.locator('.chat-message-status time')).toHaveAttribute('datetime', source.createdAt);
  await expect(row.locator('img.chat-image')).toBeVisible();
  expect(await page.locator('[data-message-id]').evaluateAll(rows => rows.map(row => row.getAttribute('data-message-id'))))
    .toEqual(['A01', 'A02', 'A03']);
  await capture('saved.png');
  await quote.click();
  await expect(row).toBeFocused();
});

test('群聊系统记录在两个客户端居中显示，并保留普通消息分组', async ({ page, context }, testInfo) => {
  const peer = await context.newPage();
  const first = { ...chatMessage(1), content: '晚上有空吗？' };
  const changes: ChatMessage[] = [
    { ...chatMessage(2), type: 'MEMBER_JOINED', senderUserId: 'peer', content: '归芒加入了群聊' },
    { ...chatMessage(3), type: 'GROUP_RENAMED', content: '群名改为“周末开黑”' },
    { ...chatMessage(4), type: 'OWNER_CHANGED', content: '维克罗德成为了群主' },
    { ...chatMessage(5), type: 'GROUP_EDITED', content: '归芒将群名改为“周末联机”，更换了群头像，清空了群描述' },
    { ...chatMessage(6), content: '都到齐了，开黑吧。' },
  ];
  let records = [first];
  for (const tab of [page, peer]) {
    await mockChatShell(tab);
    if (tab === peer) await tab.route('**/api/auth/me', route => route.fulfill({ json: { ...user, id: 'peer', nickname: '归芒' } }));
    await tab.route('**/api/groups**', route => {
      const { pathname, searchParams } = new URL(route.request().url());
      if (pathname === '/api/groups') return route.fulfill({ json: [group] });
      if (pathname.endsWith(groupId)) return route.fulfill({ json: group });
      if (pathname.endsWith('/presences')) return route.fulfill({ json: [] });
      if (pathname.endsWith('/presence-changes')) return route.fulfill({ json: { changed: false, version: 0, serverInstanceId: 'group-system-notice' } });
      if (pathname.endsWith('/messages')) {
        const lastId = searchParams.get('afterMessageId');
        return route.fulfill({ json: { messages: records.slice(records.findIndex(row => row.id === lastId) + 1),
          hasMore: false, replySupported: true, deletionCursor: 0 } });
      }
      return route.fulfill({ status: 404 });
    });
    await tab.goto('/');
    await expect(tab.getByText(first.content, { exact: true })).toBeVisible();
  }
  records = [first, ...changes];
  for (const tab of [page, peer]) {
    await tab.bringToFront();
    const rows = tab.locator('[data-message-id]');
    await expect(rows).toHaveCount(6);
    const notices = tab.locator('.chat-system-notice');
    await expect(notices).toHaveText(changes.slice(0, 4).map(row => row.content));
    await expect(notices.getByRole('button')).toHaveCount(0);
    await expect(notices.first()).toHaveCSS('text-align', 'center');
    await expect(rows.last().locator('.chat-message-meta')).toBeVisible();
  }
  const firstRow = peer.locator('[data-message-id="A01"]');
  const lastRow = peer.locator('[data-message-id="A06"]');
  const top = (await firstRow.boundingBox())!;
  const bottom = (await lastRow.boundingBox())!;
  await peer.screenshot({ path: testInfo.outputPath('group-system-notices.png'), animations: 'disabled',
    clip: { x: top.x, y: top.y, width: top.width, height: bottom.y + bottom.height - top.y } });
  await peer.close();
});

test('删除自己的消息需确认，两个客户端同步移除整行并清空回复摘要', async ({ page, context }, testInfo) => {
  const peer = await context.newPage();
  const before = { ...chatMessage(0), content: '今晚几点上线？' };
  const target = { ...chatMessage(1), content: '刚才那条发错了' };
  const reply = { ...chatMessage(2), senderUserId: 'peer', senderNickname: '队友', content: '看到了',
    replyTo: { id: target.id, available: true, senderNickname: user.nickname, type: target.type, preview: target.content, fileName: null } };
  let deletions = 0;
  for (const tab of [page, peer]) {
    await mockChatShell(tab);
    if (tab === peer) await tab.route('**/api/auth/me', route => route.fulfill({ json: { ...user, id: 'peer', nickname: '队友' } }));
    await tab.route('**/api/groups**', route => {
      const { pathname, searchParams } = new URL(route.request().url());
      if (pathname === '/api/groups') return route.fulfill({ json: [group] });
      if (pathname.endsWith(groupId)) return route.fulfill({ json: group });
      if (pathname.endsWith('/presences')) return route.fulfill({ json: [] });
      if (pathname.endsWith('/presence-changes')) return route.fulfill({ json: { changed: false, version: 0, serverInstanceId: 'chat-delete' } });
      if (pathname.endsWith('/messages/' + target.id) && route.request().method() === 'DELETE' && tab === page) {
        deletions++;
        return route.fulfill({ status: 204 });
      }
      if (pathname.endsWith('/messages')) {
        const incremental = searchParams.has('afterMessageId');
        const tombstone = { ...target, deleted: true, content: '' };
        const replyRow = deletions ? { ...reply, replyTo: { ...reply.replyTo, available: false, preview: null } } : reply;
        return route.fulfill({ json: { messages: incremental ? [] : [before, deletions ? tombstone : target, replyRow],
          hasMore: false, replySupported: true, deletionCursor: deletions ? 3 : 0,
          deletedMessageIds: deletions && incremental && searchParams.get('afterDeletion') === '0' ? [target.id] : [] } });
      }
      return route.fulfill({ status: 404 });
    });
    await tab.goto('/');
    await expect(tab.getByText(target.content, { exact: true }).first()).toBeVisible();
  }
  await page.bringToFront();
  const own = page.locator('[data-message-id="A01"]'), other = peer.locator('[data-message-id="A01"]');
  await expect(other.getByRole('button', { name: '删除消息' })).toHaveCount(0);
  await own.hover();
  await expect(other.locator('.chat-more-action')).toHaveCount(0);
  await expect(own.locator('.chat-more-action')).toHaveCSS('opacity', '1');
  await own.screenshot({ path: testInfo.outputPath('delete-action.png'), animations: 'disabled' });
  await own.locator('.chat-more-action').click();
  await expect(own.locator('.chat-more-menu button')).toHaveCount(1);
  await own.getByRole('button', { name: '删除消息' }).click();
  const dialog = page.getByRole('dialog', { name: '删除这条消息？' });
  await expect(dialog.getByText('删除后，群内所有成员都无法再查看这条消息。')).toBeVisible();
  await expect(dialog.getByRole('button', { name: '取消' })).toBeFocused();
  await dialog.screenshot({ path: testInfo.outputPath('delete-confirm.png'), animations: 'disabled' });
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(dialog).toHaveCount(0);
  expect(deletions).toBe(0);
  await own.hover();
  await own.locator('.chat-more-action').click();
  await expect(own.locator('.chat-more-menu button')).toHaveCount(1);
  await own.getByRole('button', { name: '删除消息' }).click();
  await dialog.getByRole('button', { name: '删除消息', exact: true }).click();
  await expect(own).toHaveCount(0);
  expect(deletions).toBe(1);
  await peer.bringToFront();
  await expect(other).toHaveCount(0);
  for (const tab of [page, peer]) {
    await expect(tab.locator('[data-message-id="A02"]').getByRole('button', { name: '原消息已不可用' })).toBeDisabled();
    await expect(tab.getByText('消息已删除', { exact: true })).toHaveCount(0);
  }
  const top = (await peer.locator('[data-message-id="A00"]').boundingBox())!;
  const bottom = (await peer.locator('[data-message-id="A02"]').boundingBox())!;
  await peer.screenshot({ path: testInfo.outputPath('deleted-message.png'), animations: 'disabled',
    clip: { x: top.x - 12, y: top.y - 12, width: 502, height: bottom.y + bottom.height - top.y + 24 } });
  await peer.close();
});

test('整页已删除时仍可查看更早消息，日期和连续发言只按可见消息分组', async ({ page }) => {
  await mockChatShell(page);
  const removed = { ...chatMessage(4), createdAt: '2026-09-16T00:00:00Z', deleted: true, content: '' };
  const older = [chatMessage(1), { ...chatMessage(2), senderUserId: 'peer', deleted: true, content: '' }, chatMessage(3)];
  await page.route('**/api/groups**', route => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (pathname.endsWith(groupId)) return route.fulfill({ json: group });
    if (pathname.endsWith('/messages')) {
      if (searchParams.get('beforeMessageId') === removed.id) return route.fulfill({ json: { messages: older, hasMore: false } });
      const messages = searchParams.has('afterMessageId') ? [] : [removed];
      return route.fulfill({ json: { messages, hasMore: true } });
    }
    return route.fulfill({ status: 404 });
  });
  await mockTransferPresences(page);
  await page.goto('/');
  const history = page.getByRole('button', { name: '查看更早消息' });
  await expect(history).toBeVisible();
  await expect(page.getByText('还没有消息')).toHaveCount(0);
  await expect(page.locator('.chat-date-divider, [data-message-id]')).toHaveCount(0);
  await history.click();
  await expect(page.locator('[data-message-id]')).toHaveCount(2);
  await expect(page.locator('.chat-date-divider')).toHaveCount(1);
  await expect(page.locator('[data-message-id="A03"]')).toHaveClass(/is-grouped/);
});

test('跨消息复制完整记录和附件说明，单段文字仍按选区复制', async ({ page }, testInfo) => {
  await mockChatShell(page);
  const records = [chatMessage(1), { ...chatMessage(2), content: '**A消息** 2' }, imageMessage(3, 'image'),
    fileMessage('A04', 'video', '合练.mp4', '第二局'), fileMessage('A05', 'notes', '战术.txt'),
    { ...chatMessage(6), senderUserId: 'friend', senderNickname: '队友' }, chatMessage(7)];
  await page.route('**/api/groups**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (url.pathname.endsWith(groupId)) return route.fulfill({ json: group });
    if (url.pathname.endsWith('/messages')) return route.fulfill({ json: {
      messages: url.searchParams.has('afterMessageId') ? [] : records, hasMore: false } });
    return route.fulfill({ status: 404 });
  });
  await mockTransferPresences(page);
  await page.goto('/');
  await expect(page.locator('article[data-message-id]')).toHaveCount(records.length);
  await expect(page.locator('.chat-reply-action')).toHaveCount(0);
  await expect(page.locator('[data-message-id="A02"] .chat-message-content strong')).toHaveText('A消息');
  await expect(page.locator('[inert] .message-list')).toHaveCount(0);
  async function copy() {
    await page.evaluate(() => {
      // 使用真实快捷键的派发目标，在内存剪贴板中检查结果。
      document.addEventListener('copy', event => {
        event.preventDefault();
        event.stopImmediatePropagation();
        const clipboardData = new DataTransfer();
        const handled = !event.target!.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData }));
        document.body.dataset.copied = handled ? clipboardData.getData('text/plain') : window.getSelection()!.toString();
      }, { capture: true, once: true });
    });
    await page.keyboard.press('Control+c');
    return page.locator('body').getAttribute('data-copied');
  }
  const first = '[data-message-id="A02"] .chat-message-content';
  const last = '[data-message-id="A06"] .chat-message-content';
  const textBox = async (selector: string) => page.locator(selector).evaluate(element => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const box = range.getBoundingClientRect();
    return { left: box.left, right: box.right, middle: box.top + box.height / 2, bottom: element.getBoundingClientRect().bottom };
  });
  const drag = async (x: number, y: number, endX: number, endY: number) => {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(endX, endY, { steps: 12 });
    await page.mouse.up();
  };
  await page.locator(first).scrollIntoViewIfNeeded();
  const start = await textBox(first), end = await textBox(last);
  for (const [x, y] of [[end.right - 1, end.middle], [end.right + 24, end.middle], [end.right + 24, end.bottom + 3]]) {
    await drag(x, y, end.left, end.middle);
    expect((await page.evaluate(() => getSelection()!.toString())).trim()).toBe('A消息 6');
    await page.mouse.click(end.left, end.middle);
  }
  await drag(end.right + 24, end.middle, start.left + 4, start.middle);
  const transcript = await copy();
  const entries = transcript!.split('\n\n');
  expect(entries.map(entry => entry.slice(entry.indexOf('\n') + 1))).toEqual([
    '**A消息** 2', '[图片]', '第二局\n[视频] 合练.mp4', '[文件] 战术.txt', 'A消息 6']);
  expect(entries[0]).toMatch(/^群主  .*2026.*:\d{2}:02\n/);
  expect(entries.at(-1)).toMatch(/^队友  .*:\d{2}:06\n/);
  await page.mouse.click(end.left, end.middle);
  await drag(end.right - 1, end.middle, end.right - 7, end.middle);
  expect(await page.evaluate(() => getSelection()!.toString())).toBe('6');
  expect(await copy()).toBe('6');
  const name = await textBox('[data-message-id="A06"] .chat-message-meta strong');
  await drag(name.right + 3, name.middle, name.left, name.middle);
  expect((await copy())?.trim()).toBe('队友');
  await page.locator(`${first} strong`).evaluate(element => {
    const range = document.createRange();
    range.selectNodeContents(element);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
  });
  expect(await copy()).toBe('A消息');
  await page.locator('.message-list').screenshot({ path: testInfo.outputPath('markdown-chat-copy.png') });

  const lastName = await textBox('[data-message-id="A06"] .chat-message-meta strong');
  const line = await textBox(last);
  const directions = [[line.right + 24, line.left - 4], [line.left, line.right + 24]] as const;
  for (const [from, to] of directions) {
    await drag(from, line.middle, to, lastName.middle);
    expect((await page.evaluate(() => getSelection()!.toString())).trim()).toBe('A消息 6');
    expect(await copy()).toBe('A消息 6');
  }
  const selectedRow = (await page.locator('[data-message-id="A06"]').boundingBox())!;
  await page.screenshot({ path: testInfo.outputPath('single-message-selection.png'), clip: {
    x: selectedRow.x, y: selectedRow.y, width: Math.min(380, selectedRow.width), height: selectedRow.height,
  } });
  await page.locator(last).evaluate(element => {
    const nextHeader = document.querySelector('[data-message-id="A07"] .chat-message-meta strong')!;
    const focus = nextHeader.firstChild!;
    window.getSelection()!.setBaseAndExtent(element.firstChild!, 2, focus, focus.textContent!.length);
  });
  expect(await copy()).toBe('息 6');

  const list = (await page.locator('.message-list').boundingBox())!;
  const outsideLeft = list.x - 6;
  await page.mouse.click(line.left, line.middle);
  await page.mouse.move(line.right - 1, line.middle);
  await page.mouse.down();
  await page.mouse.move(outsideLeft, lastName.middle, { steps: 12 });
  await expect.poll(() => page.evaluate(() => getSelection()!.toString()), { timeout: 1500 }).toContain('队友');
  await page.mouse.move(start.left + 4, start.middle, { steps: 12 });
  await page.mouse.up();
  expect(await copy()).toBe(transcript);
  await page.screenshot({ path: testInfo.outputPath('selection-after-leaving-chat.png'), clip: {
    x: list.x, y: start.middle - 36, width: Math.min(560, list.width), height: line.bottom - start.middle + 44,
  } });
});

test('回复引用按聊天宽度展开，同一行优先显示完整昵称', async ({ page }, testInfo) => {
  await mockChatShell(page);
  const quote = { id: 'original', available: true, senderNickname: 'Airthead', preview: null, fileName: null, type: 'IMAGE' } as const;
  const replies: ChatMessage[] = [
    { ...chatMessage(1), content: '这个截图很清楚。', replyTo: quote },
    { ...chatMessage(2), content: '我也从北门过去。', replyTo: { ...quote, type: 'TEXT',
      preview: '今晚到北门集合，穿过桥之后沿着河往前走，在路边的石头旁等其他人。'.repeat(3) } },
  ];
  await page.route('**/api/groups**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (url.pathname === `/api/groups/${groupId}`) return route.fulfill({ json: group });
    if (url.pathname === `/api/groups/${groupId}/messages`) return route.fulfill({ json: {
      messages: url.searchParams.has('afterMessageId') ? [] : replies, hasMore: false, replySupported: true,
    } });
    if (url.pathname.endsWith('/presences')) return route.fulfill({ json: [] });
    if (url.pathname.endsWith('/presence-changes')) return new Promise<void>(() => {});
    return route.fulfill({ status: 404 });
  });
  const quoteLinks = page.locator('.chat-reply-link');
  const layouts = async (width: number) => {
    await page.setViewportSize({ width, height: 760 });
    await expect(quoteLinks).toHaveCount(2);
    const measurements = await quoteLinks.evaluateAll(links => links.map(link => {
      const nickname = link.querySelector('strong')!;
      const summary = link.querySelector('span')!;
      return { quoteWidth: link.clientWidth, quoteHeight: link.clientHeight,
        nicknameClipped: nickname.scrollWidth > nickname.clientWidth, summaryClipped: summary.scrollWidth > summary.clientWidth };
    }));
    const messages = page.locator('.chat-message');
    const first = (await messages.first().boundingBox())!;
    const last = (await messages.last().boundingBox())!;
    await page.screenshot({ path: testInfo.outputPath(`reply-width-${width}.png`), animations: 'disabled',
      clip: { x: first.x, y: first.y - 6, width: first.width, height: last.y + last.height - first.y + 12 } });
    return measurements;
  };
  await page.goto('/');
  await expect(page.locator('.app-content')).not.toHaveAttribute('inert');
  const [shortNarrow, longNarrow] = await layouts(650);
  const [shortWide, longWide] = await layouts(1050);
  expect(shortNarrow).toMatchObject({ nicknameClipped: false, summaryClipped: false });
  expect(shortWide).toEqual(shortNarrow);
  expect(longNarrow).toMatchObject({ nicknameClipped: false, summaryClipped: true, quoteHeight: shortNarrow!.quoteHeight });
  expect(longWide!.quoteWidth).toBeGreaterThan(longNarrow!.quoteWidth);
  expect(longWide!.quoteHeight).toBe(shortNarrow!.quoteHeight);
});

test('查找引用一次最多翻三页，继续时从上次位置找，失败不自动翻页', async ({ page }) => {
  await mockChatShell(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const records = Array.from({ length: 150 }, (_, i) => chatMessage(i + 1));
  const target = records[15];
  records[149].replyTo = { id: target.id, available: true, senderNickname: user.nickname,
    type: target.type, preview: target.content, fileName: null };
  const cursors: string[] = [];
  await page.route('**/api/groups**', route => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (pathname.endsWith(groupId)) return route.fulfill({ json: group });
    if (!pathname.endsWith('/messages')) return route.fulfill({ status: 404 });
    if (searchParams.has('afterMessageId')) return route.fulfill({ json: { messages: [], hasMore: false, replySupported: true } });
    const before = searchParams.get('beforeMessageId');
    if (before) {
      cursors.push(before);
      if (cursors.length === 1) return route.fulfill({ status: 503, json: { detail: '暂时无法读取历史' } });
    }
    const end = before ? records.findIndex(row => row.id === before) : records.length;
    return route.fulfill({ json: { messages: records.slice(Math.max(0, end - 30), end), hasMore: end > 30, replySupported: true } });
  });
  await mockTransferPresences(page);
  await page.goto('/');
  const link = page.locator('.chat-reply-link');
  const notice = page.locator('.chat-reply-notice');
  await link.click();
  await expect(notice).toContainText('暂时无法读取历史');
  expect(cursors).toEqual(['A121']);
  await link.click();
  await expect(notice).toContainText('再点一次继续查找');
  expect(cursors).toEqual(['A121', 'A121', 'A91', 'A61']);
  await link.click();
  await expect(page.locator('[data-message-id="A16"]')).toBeFocused();
  await expect(notice).toHaveCount(0);
  expect(cursors.at(-1)).toBe('A31');
});

test('群聊回复保留原文和目标，失败重试后仍可跳到原消息', async ({ page }, testInfo) => {
  await mockChatShell(page);
  await page.setViewportSize({ width: 650, height: 760 });
  const original = { ...chatMessage(1), senderUserId: 'friend', senderNickname: '队友', content: '今晚几点集合？' };
  const historicalReply = { ...chatMessage(2), content: '晚点见。', replyTo: {
    id: original.id, available: true, senderNickname: original.senderNickname, type: original.type, preview: original.content, fileName: null,
  } };
  const attempts: Array<{ id: string; replyTo: string; text: string }> = [];
  let historyLoads = 0;
  await page.route('**/api/groups**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (url.pathname.endsWith(groupId)) return route.fulfill({ json: group });
    if (url.pathname.endsWith('/presences')) return route.fulfill({ json: [{ userId: user.id, status: 'ONLINE' }] });
    if (url.pathname.endsWith('/presence-changes')) return new Promise<void>(() => {});
    if (!url.pathname.endsWith('/messages')) return route.fulfill({ status: 404 });
    if (request.method() === 'POST') {
      const form = await new Response(new Uint8Array(request.postDataBuffer()!), {
        headers: { 'Content-Type': (await request.allHeaders())['content-type']! },
      }).formData();
      attempts.push({ id: String(form.get('messageId')), replyTo: String(form.get('replyToMessageId')), text: String(form.get('content')) });
      if (attempts.length === 1) return route.fulfill({ status: 500, json: { detail: '回复暂未发出' } });
      const sent = attempts.at(-1)!;
      return route.fulfill({ status: 201, json: { ...chatMessage(30), id: sent.id, content: sent.text, replyTo: historicalReply.replyTo } });
    }
    if (url.searchParams.has('beforeMessageId')) {
      historyLoads++;
      return route.fulfill({ json: { messages: [original], hasMore: false, replySupported: true } });
    }
    return route.fulfill({ json: { messages: url.searchParams.has('afterMessageId') ? [] : [historicalReply],
      hasMore: true, replySupported: true } });
  });
  await page.goto('/');
  const source = page.locator('[data-message-id="A01"]');
  await page.getByRole('button', { name: '跳到队友的原消息' }).click();
  await expect(source).toBeFocused();
  expect(historyLoads).toBe(1);
  const input = page.getByRole('textbox', { name: '消息内容' });
  await input.fill('九点到。');
  const arrow = source.getByRole('button', { name: '回复队友的消息' });
  const body = source.locator('.chat-message-content');
  const beforeHover = await body.boundingBox();
  await expect(arrow).toHaveCSS('opacity', '0');
  await source.hover();
  await expect(arrow).toHaveCSS('opacity', '1');
  expect(await body.boundingBox()).toEqual(beforeHover);
  await arrow.click();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('九点到。');
  await expect(page.locator('.chat-reply-draft')).toContainText('今晚几点集合？');
  await page.locator('.chat-panel').screenshot({ path: testInfo.outputPath('reply-composer.png'), animations: 'disabled' });
  await input.press('Enter');
  await expect(page.getByText('回复暂未发出', { exact: true })).toBeVisible();
  const pending = page.locator('article').last();
  await expect(pending.locator('.chat-reply-link')).toContainText('今晚几点集合？');
  await expect(pending.locator('.chat-reply-action')).toHaveCount(0);
  await pending.getByRole('button', { name: '重试' }).click();
  await expect(page.getByText('回复暂未发出', { exact: true })).toHaveCount(0);
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual(attempts[0]);
  expect(attempts[0]).toMatchObject({ replyTo: original.id, text: '九点到。' });
  await pending.screenshot({ path: testInfo.outputPath('reply-sent.png'), animations: 'disabled' });
  await pending.getByRole('button', { name: '跳到队友的原消息' }).click();
  await expect(source).toBeFocused();
  expect(historyLoads).toBe(1);
});

test('自己的消息可切到右侧，连续文字、引用、贴纸和文件对齐并保留草稿', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1180, height: 900 });
  await mockChatShell(page);
  const friend = { senderUserId: 'friend', senderNickname: '小北' };
  const question = { ...chatMessage(1), ...friend, content: '今晚几点出发？我在北门等你们。' };
  const messages: ChatMessage[] = [
    question,
    { ...chatMessage(2), content: '八点见！' },
    { ...chatMessage(3), content: '我来开房间。', editedAt: '2026-09-14T00:02:17Z', editSequence: 8 },
    { ...chatMessage(4), ...friend, content: '好，把路线也发一下吧。' },
    { ...chatMessage(5), content: '从北门出发，沿着河一直走到木桥。\n过桥后往左，在营地集合。', replyTo: {
      id: question.id, available: true, senderNickname: friend.senderNickname, type: 'TEXT', preview: question.content, fileName: null } },
    { ...chatMessage(6), type: 'STICKER', content: 'cheer' },
    { ...fileMessage('A07', 'route', '周末小队路线图.pdf'), createdAt: chatMessage(7).createdAt },
  ];
  await page.route('**/api/groups**', route => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (pathname.endsWith(groupId)) return route.fulfill({ json: group });
    if (pathname.endsWith('/messages')) return route.fulfill({ json: {
      messages: searchParams.has('afterMessageId') ? [] : messages, hasMore: false, deletionCursor: 0, replySupported: true,
    } });
    return route.fulfill({ status: 404 });
  });
  await mockTransferPresences(page);
  await page.goto('/');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const toggle = page.getByRole('checkbox', { name: '自己的消息靠右显示' });
  const panel = page.locator('.chat-panel');
  const list = page.locator('.message-list');
  const text = page.locator('#chat-message-A02 .chat-message-content');
  const quotedReply = list.locator('#chat-message-A05');
  const quote = quotedReply.locator('.chat-reply-link');
  const input = page.getByRole('textbox', { name: '消息内容' });
  const openSettings = async () => {
    await button('设置').click();
    await button('客户端').click();
  };
  await expect(list.locator('.chat-sticker')).toBeVisible();
  await expect.poll(() => list.locator('.chat-sticker').evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await expect(list.locator('.chat-message.is-own').first()).toHaveCSS('flex-direction', 'row');
  await text.hover();
  const actions = list.locator('#chat-message-A02 .chat-message-actions');
  const reply = actions.locator('.chat-reply-action');
  await expect(reply).toHaveCSS('opacity', '1');
  const original = await actions.evaluate(el => Array.from(el.querySelectorAll(':scope > button'), button =>
    el.closest('.chat-message')!.getBoundingClientRect().right - button.getBoundingClientRect().right));
  await expect(reply.locator('svg')).toHaveCSS('transform', 'none');
  await expect(quote).toHaveCSS('border-left-width', '2px');
  await expect(quote.locator('svg')).toHaveCSS('transform', 'none');
  await panel.screenshot({ path: testInfo.outputPath('left.png'), animations: 'disabled' });
  await input.fill('准备出发');
  await openSettings();
  await expect(toggle).not.toBeChecked();
  await toggle.check();
  await page.locator('.settings-block').filter({ has: toggle }).screenshot({ path: testInfo.outputPath('layout.png'), animations: 'disabled' });
  await button('返回应用').click();
  await expect(input).toHaveValue('准备出发');
  for (const width of [1180, 680]) {
    await page.setViewportSize({ width, height: 900 });
    await text.hover();
    await expect(reply).toHaveCSS('opacity', '1');
    await expect(reply.locator('svg')).toHaveCSS('transform', 'none');
    const stamp = list.locator('#chat-message-A02 .chat-message-status time');
    await expect(stamp).toHaveCSS('opacity', '1');
    await expect(stamp).not.toHaveAttribute('title');
    const mirrored = await actions.evaluate(el => Array.from(el.querySelectorAll(':scope > button'), button =>
      button.getBoundingClientRect().left - el.closest('.chat-message')!.getBoundingClientRect().left));
    expect(mirrored).toEqual(original);
    const offsets = await list.locator('.chat-message').evaluateAll(rows => rows.map(row => {
      const bounds = row.getBoundingClientRect();
      const buttons = row.querySelector('.chat-message-actions')!.getBoundingClientRect();
      return row.classList.contains('is-own') ? buttons.left - bounds.left : bounds.right - buttons.right;
    }));
    expect(offsets.every(offset => offset === 0)).toBe(true);
    await expect(quote).toHaveCSS('border-right-width', '2px');
    await expect(quote).toHaveCSS('border-left-width', '0px');
    await expect(quote.locator('svg')).toHaveCSS('transform', 'matrix(-1, 0, 0, 1, 0, 0)');
    const [name, summary, arrow] = await quote.locator(':scope > *').evaluateAll(nodes =>
      nodes.map(node => node.getBoundingClientRect().left));
    expect(arrow).toBeLessThan(summary);
    expect(summary).toBeLessThan(name);
    const lineEnds = await quotedReply.locator('.chat-message-content').evaluate(el => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return Array.from(range.getClientRects()).filter(rect => rect.width > 0).map(rect => rect.right);
    });
    expect(lineEnds.length).toBeGreaterThan(1);
    for (const end of lineEnds) expect(end).toBeCloseTo(lineEnds[0], 0);
    await quotedReply.screenshot({ path: testInfo.outputPath('reply-right-' + width + '.png'), animations: 'disabled' });
    await panel.screenshot({ path: testInfo.outputPath('right-' + width + '.png'), animations: 'disabled' });
    const grouped = list.locator('#chat-message-A03');
    await expect(grouped.locator('.chat-message-meta')).toHaveCount(0);
    await expect(grouped.locator('.chat-edited')).toHaveText('已修改');
    await grouped.hover();
    await grouped.locator('.chat-edited').hover();
    await expect(page.getByRole('tooltip')).toContainText('最后修改于');
    await expect(grouped.locator('.chat-edited')).toHaveCSS('opacity', '1');
    await grouped.screenshot({ path: testInfo.outputPath('edited-grouped-' + width + '.png'), animations: 'disabled' });
    expect(await list.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    const avatar = (await list.locator('.is-own .chat-message-avatar').first().boundingBox())!;
    const edge = avatar.x - 9;
    for (const part of ['.chat-message-content', '.chat-reply-link', '.chat-sticker', '.chat-file-card']) {
      const ends = await list.locator('.is-own ' + part).evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().right));
      expect(ends.length).toBeGreaterThan(0);
      for (const end of ends) expect(end).toBeCloseTo(edge, 0);
    }
    expect((await list.locator('.chat-sticker').boundingBox())!.width).toBe(96);
    expect((await list.locator('.chat-message-avatar').first().boundingBox())!.x).toBeLessThan(avatar.x);
  }
  await text.hover();
  await reply.click();
  await expect(page.locator('.chat-reply-draft')).toContainText('八点见！');
  await expect(page.locator('.chat-reply-draft')).toHaveCSS('border-left-width', '2px');
  await page.reload();
  await expect(list).toHaveClass(/own-on-right/);
  await openSettings();
  await expect(toggle).toBeChecked();
  await toggle.uncheck();
  await button('返回应用').click();
  await expect(list.locator('.chat-message.is-own').first()).toHaveCSS('flex-direction', 'row');
});

test.describe('自适应群聊', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  test.beforeEach(async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await mockChatShell(page);
    await page.route('**/api/rtc/voice-time*', route => route.fulfill({ json: { seconds: 0 } }));
    const friend = { ...group.members[0], userId: 'a1ae7096-049b-46ed-8e62-4f3dd0e7f80d', nickname: '小白', role: 'MEMBER' };
    const room = { ...group, memberCount: 2, members: [...group.members, friend] };
    const messages = ['晚上一起打两局？', '好呀，我刚到家。', '我在语音里了，等你来。'].map((content, index) => ({
      ...chatMessage(index + 1), content,
      ...(index === 1 ? {} : { senderUserId: friend.userId, senderNickname: friend.nickname }),
    }));
    await page.route('**/api/rtc/room-summary*', route => route.fulfill({ json: { participantCount: 1,
      participants: [{ participantIdentity: 'user-' + friend.userId, displayName: friend.nickname }] } }));
    await page.route('**/api/groups**', route => {
      const { pathname, searchParams } = new URL(route.request().url());
      if (pathname === '/api/groups') return route.fulfill({ json: [room] });
      if (pathname.endsWith(groupId)) return route.fulfill({ json: room });
      if (pathname.endsWith('/messages')) {
        if (route.request().method() === 'POST') return route.fulfill({ status: 201, json: { ...chatMessage(4), content: '我来了' } });
        if (searchParams.has('afterMessageId')) return new Promise<void>(() => {});
        return route.fulfill({ json: { messages, hasMore: false, replySupported: true, deletionCursor: 0, editCursor: 0 } });
      }
      return route.fulfill({ status: 404 });
    });
    await mockTransferPresences(page);
  });

  test('手指滑过消息不打开操作，选中文字时保留系统菜单，旋转收起已打开的菜单', async ({ page }) => {
    await page.goto('/');
    const content = page.locator('#chat-message-A03 .chat-message-content');
    const menu = page.locator('.chat-message-actions:popover-open');
    const bounds = (await content.boundingBox())!;
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [
      { x: bounds.x + 10, y: bounds.y + 8 },
    ] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [
      { x: bounds.x + 10, y: bounds.y - 48 },
    ] });
    // 覆盖完整的长按判定时间，避免在定时器到期前就结束手势。
    await page.waitForTimeout(600);
    await expect(menu).toHaveCount(0);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await cdp.detach();
    expect(await content.evaluate(element => {
      const selection = window.getSelection()!;
      selection.selectAllChildren(element);
      const allowed = element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      selection.removeAllRanges();
      return allowed;
    })).toBe(true);
    await expect(menu).toHaveCount(0);
    await content.click({ button: 'right' });
    await expect(menu).toBeVisible();
    await page.setViewportSize({ width: 844, height: 390 });
    await expect(menu).toHaveCount(0);
  });

  test('触控长按和鼠标右键共用消息操作，按发送人显示权限并能回复', async ({ page }, testInfo) => {
    await page.goto('/');
    const own = page.locator('#chat-message-A02 .chat-message-content');
    const menu = page.locator('.chat-message-actions:popover-open');
    await own.click({ button: 'right' });
    await expect(menu.getByRole('button')).toHaveClass([
      /chat-copy-action/, /chat-reply-action/, /chat-edit-action/, /chat-delete-action/,
    ]);
    await expect(menu).toHaveCSS('box-shadow', 'none');
    await expect(menu.locator('.chat-edit-action')).toHaveCSS('height', '42px');
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);

    const friend = page.locator('#chat-message-A03 .chat-message-content');
    const bounds = (await friend.boundingBox())!;
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [
      { x: bounds.x + 10, y: bounds.y + 8 },
    ] });
    await expect(menu).toBeVisible({ timeout: 3000 });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await cdp.detach();
    await expect(menu).toBeVisible({ timeout: 3000 });
    await expect(menu.locator('button')).toHaveCount(2);
    await page.screenshot({ path: testInfo.outputPath('actions.png') });
    await menu.locator('.chat-reply-action').tap();
    await expect(page.locator('.chat-reply-draft')).toContainText('等你来');
    await page.getByLabel('消息内容').fill('我来了');
    const sending = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/messages'));
    await page.getByRole('button', { name: '发送消息', exact: true }).tap();
    const request = await sending;
    const form = await new Response(new Uint8Array(request.postDataBuffer()!), {
      headers: { 'Content-Type': request.headers()['content-type'] },
    }).formData();
    expect(form.get('replyToMessageId')).toBe('A03');
    expect(form.get('content')).toBe('我来了');
    await expect(page.locator('#chat-message-A04 .chat-message-content')).toHaveText('我来了');
  });

  test('切换成员、设置与横竖屏保留草稿，触屏连点群头像只预览', async ({ page }, testInfo) => {
    const claims: string[] = [];
    page.on('request', request => {
      if (/\/api\/rtc\/(voice-session|token)/.test(request.url())) claims.push(request.url());
    });
    await page.goto('/');
    const input = page.getByLabel('消息内容');
    await expect(page.locator('.voice-preview-member strong')).toHaveText('小白');
    const rail = page.locator('.group-button').first();
    await rail.tap();
    await rail.tap();
    await input.fill('等我一下');
    expect((await input.boundingBox())!.width).toBeGreaterThan(140);
    await page.screenshot({ path: testInfo.outputPath('phone.png') });
    await page.getByRole('button', { name: '群成员和设置' }).tap();
    await expect(input).toBeHidden();
    await expect(page.locator('.group-member-name')).toHaveCount(2);
    await page.screenshot({ path: testInfo.outputPath('members.png') });
    await page.getByRole('button', { name: '设置', exact: true }).tap();
    await expect(page.locator('.settings-view')).toBeVisible();
    await expect(page.locator('.app-content')).toBeHidden();
    await page.screenshot({ path: testInfo.outputPath('settings.png') });
    await page.getByRole('button', { name: '返回应用', exact: true }).tap();
    await expect(page.locator('.settings-view')).toHaveCount(0);
    await page.getByRole('button', { name: '返回群聊' }).tap();
    for (const [width, height] of [[844, 390], [800, 1280], [1280, 800], [320, 600], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      await expect(input).toBeInViewport({ ratio: 1 });
      await expect(input).toHaveValue('等我一下');
      await expect(page.locator('#group-members-sidebar')).toBeVisible({ visible: width > 600 });
      await page.screenshot({ path: testInfo.outputPath(`chat-${width}.png`) });
    }
    expect(claims).toEqual([]);
  });
});

async function openComposer(page: Page) {
  await mockChatShell(page);
  await page.route('**/api/groups**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/groups') return route.fulfill({ json: [group] });
    if (path.endsWith(groupId)) return route.fulfill({ json: group });
    if (path.endsWith('/presences')) return route.fulfill({ json: [] });
    if (path.endsWith('/presence-changes')) return new Promise<void>(() => {});
    if (path.endsWith('/messages')) return route.fulfill({ json: { messages: [chatMessage(1)], hasMore: false } });
    return route.fulfill({ status: 404 });
  });
  await page.goto('/');
  await expect(page.locator('.chat-message-content')).toBeVisible();
}

test('聊天图标悬浮渐亮，贴纸菜单展开收起时保留焦点与减少动态效果偏好', async ({ page }, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await openComposer(page);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const trigger = button('贴纸');
  const send = button('发送消息');
  const menu = page.locator('.sticker-menu');
  const composer = page.locator('.composer');
  const bounds = (await composer.boundingBox())!;
  const clip = { x: bounds.x + bounds.width - 286, y: bounds.y - 222, width: 295, height: 274 };
  await send.hover();
  await expect(send).toBeDisabled();
  for (const icon of [trigger, button('添加文件'), send]) await expect(icon).toHaveCSS('opacity', '0.5');
  await page.screenshot({ path: testInfo.outputPath('rest.png'), clip: { ...clip, y: bounds.y - 8, height: 60 } });
  await composer.evaluate(element => {
    element.addEventListener('animationstart', event => {
      if ((event.target as HTMLElement).matches('.sticker-menu') && (event as AnimationEvent).animationName === 'surface-in') {
        element.setAttribute('data-opening', 'true');
      }
    });
    element.addEventListener('transitionrun', event => {
      const target = event.target as HTMLElement;
      if (target.matches('.sticker-menu') && target.inert && (event as TransitionEvent).propertyName === 'translate') {
        element.setAttribute('data-closing', 'true');
      }
    });
  });
  await page.getByLabel('消息内容').fill('收到');
  for (const icon of [send, button('添加文件'), trigger]) {
    await icon.hover();
    await expect(icon).toHaveCSS('opacity', '1');
    await expect(icon).toHaveCSS('transition-property', /opacity/);
  }
  await trigger.click();
  await expect(composer).toHaveAttribute('data-opening', 'true');
  await expect(menu).toHaveCSS('opacity', '1');
  await page.screenshot({ path: testInfo.outputPath('open.png'), clip, animations: 'disabled' });
  await page.keyboard.press('Escape');
  await expect(composer).toHaveAttribute('data-closing', 'true');
  await expect(menu).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await trigger.click();
  await expect(menu).toHaveCSS('transition-duration', '0s');
  await expect(menu).toHaveCSS('animation-name', 'none');
  await expect(trigger).toHaveCSS('transition-duration', '0s');
  await page.getByLabel('消息内容').click();
  await expect(menu).toHaveCount(0);
});

test('贴纸先加入草稿，和文件按顺序发送，引用跟随正文或首件附件', async ({ page, context }, testInfo) => {
  const peer = await context.newPage();
  await peer.route(url => url.pathname.startsWith('/api/'), route => route.fulfill({ status: 503 }));
  await peer.route('**/api/presence/heartbeat', route => route.fulfill({ status: 204 }));
  await peer.route('**/api/rtc/room-occupancies', route => route.fulfill({ json: [] }));
  await page.bringToFront();
  const posts: ChatMessage[] = [chatMessage(1)];
  const order: [string, string | null][] = [];
  for (const tab of [page, peer]) {
    await mockChatShell(tab);
    if (tab === peer) await tab.route('**/api/auth/me', route => route.fulfill({ json: { ...user, id: 'peer', nickname: '归芒' } }));
    await tab.route('**/api/groups**', async route => {
      const request = route.request();
      const { pathname, searchParams } = new URL(request.url());
      if (pathname === '/api/groups') return route.fulfill({ json: [group] });
      if (pathname.endsWith(groupId)) return route.fulfill({ json: group });
      if (pathname.includes('/files/transfers/') && request.method() === 'POST') {
        const body = request.postDataJSON();
        const name = Buffer.from(body.encodedName, 'base64url').toString('utf8');
        expect(body.image).toBeFalsy();
        order.push([name, body.replyToMessageId ?? null]);
        return mockFileDeclaration(route);
      }
      if (pathname.endsWith('/files') && request.method() === 'POST') {
        const headers = await request.allHeaders();
        const id = headers['x-file-message'];
        const post = fileMessage(id, id, Buffer.from(headers['x-file-name'], 'base64url').toString('utf8'));
        posts.push(post);
        return route.fulfill({ status: 201, json: post });
      }
      if (pathname.endsWith('/messages') && request.method() === 'GET') {
        const cursor = posts.findIndex(post => post.id === searchParams.get('afterMessageId'));
        return route.fulfill({ json: { messages: posts.slice(cursor + 1), hasMore: false, replySupported: true } });
      }
      if (pathname.endsWith('/messages') && request.method() === 'POST') {
        const form = await new Response(new Uint8Array(request.postDataBuffer()!), {
          headers: { 'Content-Type': request.headers()['content-type']! },
        }).formData();
        const id = String(form.get('messageId'));
        const reply = form.get('replyToMessageId') as string | null;
        expect(form.has('image')).toBe(false);
        expect(form.has('attemptId')).toBe(false);
        expect(form.has('content')).toBe(!form.has('stickerId'));
        const post: ChatMessage = { ...chatMessage(posts.length + 1), id,
          type: form.has('stickerId') ? 'STICKER' : 'TEXT', content: String(form.get('stickerId') ?? form.get('content')) };
        order.push([post.content, reply]);
        posts.push(post);
        return route.fulfill({ status: 201, json: post });
      }
      return route.fulfill({ status: 404 });
    });
    await mockTransferPresences(tab);
  }
  await page.setViewportSize({ width: 1080, height: 700 });
  await page.goto('/');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const menu = page.getByRole('group', { name: '选择贴纸' });
  const input = page.getByRole('textbox', { name: '消息内容' });
  const send = button('发送消息');
  const addSticker = async (name: string) => {
    await button('贴纸').click();
    await button('添加贴纸：' + name).click();
    await expect(input).toBeFocused();
  };
  const reply = async () => {
    await page.locator('[data-message-id="A01"]').hover();
    await button('回复群主的消息').first().click();
  };
  await expect(input).toBeVisible();
  await expect(button('贴纸')).toBeVisible();
  await page.setViewportSize({ width: 680, height: 560 });
  await button('贴纸').click();
  await expect(menu.getByRole('button')).toHaveCount(12);
  expect(await menu.getByRole('button').evaluateAll(items => items.map(item => item.getAttribute('title'))))
    .toEqual(['流泪', '大笑', '庆祝', '比心', '疑惑', '震惊', '探头', '捂脸', '无语', '委屈', '生气', '躺平']);
  await expect.poll(() => menu.locator('img').evaluateAll(items => items.every(img =>
    img instanceof HTMLImageElement && img.naturalWidth === 96 && img.naturalHeight === 96))).toBe(true);
  await page.locator('.chat-panel').screenshot({ path: testInfo.outputPath('stickers-narrow.png'), animations: 'disabled' });
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(button('贴纸')).toBeFocused();
  await button('贴纸').click();
  await input.click();
  await expect(menu).toBeHidden();
  await page.setViewportSize({ width: 1080, height: 700 });
  await input.fill('稍等，我还没写完');
  await reply();
  await addSticker('比心');
  await addSticker('流泪');
  await expect(menu).toBeHidden();
  await expect(input).toHaveValue('稍等，我还没写完');
  await expect(page.locator('.composer-sticker')).toHaveCount(2);
  const preview = button('预览贴纸：流泪');
  await expect(preview).toHaveCSS('height', '28px');
  await expect(preview.locator('img')).toHaveCSS('width', '24px');
  await expect(preview.locator('img')).toHaveCSS('height', '24px');
  await preview.getByText('流泪').hover();
  await expect(preview.getByText('流泪')).toHaveCSS('text-decoration-line', 'underline');
  await preview.getByText('流泪').click();
  await expect(page.locator('.chat-photo-viewer')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.chat-photo-viewer')).toHaveCount(0);
  await button('移除贴纸：比心').click();
  await expect(button('取消回复')).toBeVisible();
  expect(order).toEqual([]);
  await input.fill('  ');
  await input.press('Enter');
  await expect(page.locator('.chat-sticker')).toHaveCount(1);
  await expect.poll(() => order).toEqual([['tears', 'A01']]);
  await expect(button('取消回复')).toHaveCount(0);
  await expect(page.locator('.composer-sticker')).toHaveCount(0);
  await page.route('**/api/chat/upload-limits', route => route.fulfill({ json: {
    maxFileBytes: 1024 ** 2, maxStorageBytes: 1024 ** 3, imageTransferSupported: true,
  } }));
  await button('贴纸').click();
  const centers = await Promise.all(['贴纸', '添加文件', '发送消息'].map(name => button(name).evaluate(element => {
    const box = element.getBoundingClientRect();
    return box.x + box.width / 2;
  })));
  expect(centers[1] - centers[0]).toBe(34);
  expect(centers[2] - centers[1]).toBe(34);
  await page.mouse.move(5, 5);
  await page.locator('.chat-panel').screenshot({ path: testInfo.outputPath('stickers-menu.png'), animations: 'disabled' });
  await button('贴纸').click();
  await reply();
  await input.fill('稍等，我还没写完');
  await addSticker('探头');
  await page.locator('.composer input[type=file]').setInputFiles({ name: '路线.txt', mimeType: 'text/plain', buffer: Buffer.from('路线') });
  await addSticker('比心');
  await expect(send).toBeEnabled();
  await expect(button('取消回复')).toBeVisible();
  await expect(page.locator('.composer-attachment-name')).toHaveText(['探头', '比心', '路线.txt']);
  await expect(input).toHaveValue('稍等，我还没写完');
  await expect(page.locator('.composer-sticker :is(small, label)')).toHaveCount(0);
  await page.locator('.chat-panel').screenshot({ path: testInfo.outputPath('stickers-draft.png'), animations: 'disabled' });
  expect(order).toHaveLength(1);
  await send.click();
  await expect.poll(() => order).toEqual([['tears', 'A01'], ['peek', null], ['路线.txt', null], ['heart', null], ['稍等，我还没写完', 'A01']]);
  await expect(page.locator('.chat-sticker')).toHaveCount(3);
  await expect(page.locator('.composer-attachment')).toHaveCount(0);
  await expect(input).toHaveValue('');
  await peer.goto('/');
  await expect(peer.locator('.chat-sticker')).toHaveCount(3);
  for (const tab of [page, peer]) {
    expect(await tab.locator('.chat-sticker').evaluateAll(items => items.map(item => item.getAttribute('title'))))
      .toEqual(['流泪', '探头', '比心']);
  }
  await expect(peer.locator('.chat-sticker').last()).toHaveCSS('width', '96px');
  await expect(peer.getByRole('button', { name: '贴纸', exact: true })).toBeVisible();
  await page.bringToFront();
  await page.setViewportSize({ width: 680, height: 560 });
  const strip = page.getByRole('region', { name: '待发送贴纸' });
  await addSticker('流泪');
  await expect(strip).not.toHaveClass(/can-scroll/);
  await expect(strip).toHaveCSS('height', '28px');
  await expect(strip).toHaveCSS('--fade-right', '0px');
  for (const name of ['比心', '探头', '大笑', '庆祝']) await addSticker(name);
  await expect(send).toBeEnabled();
  await expect(strip).toHaveClass(/can-scroll-left/);
  await expect(strip).not.toHaveClass(/can-scroll-right/);
  await expect(strip).toHaveCSS('--fade-left', '28px');
  await expect(strip).toHaveCSS('--fade-right', '0px');
  await expect(strip).toHaveCSS('height', '28px');
  const rows = await page.locator('.composer-sticker').evaluateAll(items => items.map(item => item.getBoundingClientRect().top));
  expect(new Set(rows).size).toBe(1);
  expect(await page.locator('.composer-sticker .composer-attachment-name').evaluateAll(names =>
    names.every(name => name.scrollWidth <= name.clientWidth))).toBe(true);
  await page.locator('.composer').screenshot({ path: testInfo.outputPath('stickers-end.png'), animations: 'disabled' });
  await strip.hover();
  await page.mouse.wheel(0, -90);
  await expect(strip).toHaveClass(/can-scroll-right/);
  await expect(strip).toHaveClass(/can-scroll-left/);
  await strip.press('ArrowLeft');
  await expect(strip).not.toHaveClass(/can-scroll-left/);
  await page.mouse.move(5, 5);
  await page.locator('.composer').screenshot({ path: testInfo.outputPath('stickers-start.png'), animations: 'disabled' });
  const remove = await button('移除贴纸：流泪').boundingBox();
  await page.mouse.move(remove!.x + 14, remove!.y + 14);
  await page.mouse.down();
  await page.mouse.move(remove!.x - 32, remove!.y + 14, { steps: 6 });
  await page.mouse.up();
  await expect(strip).toHaveClass(/can-scroll-left/);
  await expect(strip).toHaveClass(/can-scroll-right/);
  await expect(page.locator('.composer-sticker')).toHaveCount(5);
  await expect(page.locator('.chat-photo-viewer')).toHaveCount(0);
  await page.mouse.move(5, 5);
  await page.locator('.composer').screenshot({ path: testInfo.outputPath('stickers-middle.png'), animations: 'disabled' });
  await strip.press('ArrowRight');
  await expect(strip).not.toHaveClass(/can-scroll-right/);
  await button('移除贴纸：大笑').click();
  await expect(page.locator('.composer-sticker img')).toHaveCount(4);
  await expect(button('预览贴纸：大笑')).toHaveCount(0);
  await expect(button('预览贴纸：庆祝')).toBeEnabled();
  await page.setViewportSize({ width: 1080, height: 700 });
  await expect(strip).not.toHaveClass(/can-scroll/);
  await peer.close();
});

test('聊天操作固定靠右，进出设置保留草稿和附件', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1024, height: 640 });
  await openComposer(page);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const composer = page.locator('.composer');
  const input = page.getByRole('textbox', { name: '消息内容' });
  const add = button('添加文件');
  const send = button('发送消息');
  const sticker = button('贴纸');

  await expect(send).toBeDisabled();
  await input.fill('周末一起玩吗？');
  expect((await sticker.boundingBox())!.x).toBeGreaterThan((await input.boundingBox())!.x);
  const iconColor = await add.evaluate(button => getComputedStyle(button).color);
  await composer.screenshot({ path: testInfo.outputPath('default.png'), animations: 'disabled' });
  await button('设置').click();
  await button('返回应用').click();
  await expect(input).toHaveValue('周末一起玩吗？');
  await expect(add).toHaveCSS('color', iconColor);
  await expect(send).toHaveCSS('color', iconColor);
  await expect(composer).toHaveCSS('height', '44px');
  const bounds = (await input.boundingBox())!;
  const addBounds = (await add.boundingBox())!;
  const sendBounds = (await send.boundingBox())!;
  expect(addBounds.x).toBeGreaterThanOrEqual(bounds.x + bounds.width);
  expect(sendBounds.x + sendBounds.width / 2 - (addBounds.x + addBounds.width / 2)).toBe(34);
  await send.hover();
  await expect(send).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(send).toHaveCSS('color', iconColor);
  await composer.screenshot({ path: testInfo.outputPath('right.png'), animations: 'disabled' });
  await input.focus();
  await page.keyboard.press('Tab');
  await expect(sticker).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(add).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(send).toBeFocused();

  await page.reload();
  await expect(sticker).toBeVisible();
  await expect(send).toBeDisabled();
  const chooser = page.waitForEvent('filechooser');
  await add.click();
  await (await chooser).setFiles({ name: '路线.txt', mimeType: 'text/plain', buffer: Buffer.from('周末') });
  await expect(send).toBeEnabled();
  await input.fill('这是路线\n周六见');
  await expect(composer.locator('.composer-attachment-name')).toHaveText('路线.txt');
  await page.mouse.move(10, 10);
  await composer.screenshot({ path: testInfo.outputPath('multiline.png'), animations: 'disabled' });
  await button('设置').click();
  await button('语音与音频').click();
  await button('返回应用').click();
  await expect(sticker).toBeVisible();
  await expect(input).toHaveValue('这是路线\n周六见');
  await expect(composer.locator('.composer-attachment-name')).toHaveText('路线.txt');
});

test('输入框预留滚动条位置，首次溢出提示，移出三秒后隐藏，移入恢复', async ({ page }) => {
  await openComposer(page);
  await page.mouse.move(10, 10);
  const input = page.getByRole('textbox', { name: '消息内容', exact: true });
  const metrics = () => input.evaluate((el: HTMLTextAreaElement) => ({
    width: el.clientWidth, gutter: el.offsetWidth - el.clientWidth, overflow: el.scrollHeight > el.clientHeight,
  }));
  const opacity = () => input.evaluate(el => getComputedStyle(el).getPropertyValue('--scrollbar-opacity'));
  await input.focus();
  const before = await metrics();
  expect(before).toMatchObject({ gutter: 6, overflow: false });
  expect(await opacity()).toBe('0');
  await input.fill('长文本\n'.repeat(20));
  await expect.poll(opacity).toBe('1');
  expect(await metrics()).toEqual({ ...before, overflow: true });
  await input.hover();
  const left = Date.now();
  await page.mouse.move(10, 10);
  await expect.poll(opacity, { timeout: 5000 }).toBe('0');
  expect(Date.now() - left).toBeGreaterThanOrEqual(3000);
  await input.hover();
  await expect.poll(opacity).toBe('1');
  await input.clear();
  await expect.poll(metrics).toEqual(before);
});

test('长文本输入和清空平滑伸缩，发送后随输入框收起完整抵达最新消息', async ({ page }) => {
  await mockChatShell(page);
  await page.setViewportSize({ width: 1000, height: 720 });
  const initial = Array.from({ length: 65 }, (_, index) => chatMessage(index + 1));
  let outgoing = '';
  let sent = 65;
  await page.route('**/api/groups**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (url.pathname === `/api/groups/${groupId}`) return route.fulfill({ json: group });
    if (url.pathname.endsWith('/presences')) return route.fulfill({ json: [] });
    if (url.pathname.endsWith('/presence-changes')) return new Promise<void>(() => {});
    if (url.pathname.endsWith('/messages')) {
      if (route.request().method() === 'POST') return route.fulfill({ json: { ...chatMessage(++sent), content: outgoing } });
      return route.fulfill({ json: { messages: url.searchParams.has('afterMessageId') ? [] : initial, hasMore: false } });
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto('/');
  const list = page.locator('.message-list');
  const input = page.getByRole('textbox', { name: '消息内容', exact: true });
  await expect(list.locator('.chat-message-content').last()).toHaveText(initial.at(-1)!.content);
  await expect.poll(() => list.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop)).toBeLessThanOrEqual(1);
  for (const content of ['长文本内容测试。'.repeat(180), Array.from({ length: 35 }, (_, index) => `第 ${index + 1} 行：发送完成后显示到最后一行。`).join('\n'), '短消息']) {
    outgoing = content;
    const heights = await input.evaluate(async (element, text) => {
      const textarea = element as HTMLTextAreaElement;
      textarea.value = text;
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      const heights: number[] = [];
      for (let frame = 0; frame < 18; frame++) {
        await new Promise(requestAnimationFrame);
        heights.push(textarea.closest('.composer-content')!.getBoundingClientRect().height);
      }
      return heights;
    }, content);
    if (content.length > 100) expect(heights.some(height => height > 42 && height < 122)).toBe(true);
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect(input).toHaveValue('');
    await expect(input).toHaveCSS('height', '42px');
    await expect(list.locator('.chat-message-content').last()).toHaveText(content);
    await expect.poll(() => list.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop)).toBeLessThanOrEqual(1);
    await expect(page.locator('.chat-jump')).toHaveCount(0);
  }
});

for (const width of [390, 680]) for (const side of ['左', '右']) test(`同一用户的连续文字紧凑排列，${width} 宽靠${side}发送提示不遮字或回弹`, async ({ page }, testInfo) => {
  if (side === '右') await page.addInitScript(() => localStorage.setItem('lycansync.own-messages-right.v1', 'true'));
  await mockChatShell(page);
  await page.setViewportSize({ width, height: 790 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  let confirm!: () => void;
  const gate = new Promise<void>(resolve => { confirm = resolve; });
  await page.route('**/api/groups**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/groups') return route.fulfill({ json: [group] });
    if (path.endsWith(groupId)) return route.fulfill({ json: group });
    if (path.endsWith('/messages')) {
      if (route.request().method() === 'POST') {
        const form = await new Response(new Uint8Array(route.request().postDataBuffer()!), {
          headers: { 'Content-Type': route.request().headers()['content-type'] },
        }).formData();
        await gate;
        return route.fulfill({ json: { ...chatMessage(1), id: form.get('messageId'), content: form.get('content'), createdAt: new Date().toISOString() } });
      }
      return route.fulfill({ json: { messages: [], hasMore: false, replySupported: true, deletionCursor: 0, editCursor: 0 } });
    }
    return route.fulfill({ status: 404 });
  });
  await mockTransferPresences(page);
  await page.goto('/');
  const input = page.getByRole('textbox', { name: '消息内容' });
  const content = page.locator('.chat-message-content');
  const label = page.locator('.chat-send-pending');
  // 浏览器把未交付的尺寸变化派发给窗口，Playwright 的 pageerror 收不到这类事件。
  const resizeErrors = await page.evaluateHandle(() => {
    const errors: string[] = [];
    window.addEventListener('error', event => {
      if (event.message.includes('ResizeObserver')) errors.push(event.message);
    });
    return errors;
  });
  try {
    await input.fill('没事');
    await input.press('Enter');
    await input.fill('我只是在改界面');
    await input.press('Enter');
    await input.fill('最后一行附上链接\nhttps://example.com');
    await input.press('Enter');
    const fullLine = await content.last().evaluate(el => {
      const context = document.createElement('canvas').getContext('2d')!;
      const style = getComputedStyle(el);
      context.font = style.font;
      return '字'.repeat(Math.floor((el.clientWidth - parseFloat(style.paddingInlineEnd)) / context.measureText('字').width));
    });
    await input.fill(side === '右' ? '北门集合后沿着小路过桥走到营地入口处' : fullLine);
    await input.press('Enter');
    await expect(label).toHaveCount(4);
    const readBodies = () => content.evaluateAll(rows => rows.map(row => {
      const { x, y, width, height } = row.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(row);
      return { x, y, width, height, textRight: range.getBoundingClientRect().right };
    }));
    const bodies = await readBodies();
    const meta = (await page.locator('.chat-message-meta').boundingBox())!;
    const titleGap = bodies[0].y - meta.y - meta.height;
    expect(titleGap).toBe(4);
    for (const [index, body] of bodies.entries()) {
      const hint = (await label.nth(index).boundingBox())!;
      if (side === '右') {
        expect(hint.x).toBeGreaterThanOrEqual((await page.locator('.chat-message').first().boundingBox())!.x);
        expect(hint.x + hint.width).toBeLessThan(body.x);
      }
      else {
        expect(hint.x).toBeGreaterThan(body.textRight);
        if (width > 600) {
          const copy = (await page.locator('.chat-copy-action').nth(index).boundingBox())!;
          expect(hint.x).toBeGreaterThan(body.x + body.width);
          expect(hint.x).toBeGreaterThanOrEqual(copy.x + copy.width);
        } else {
          expect(hint.x + hint.width).toBeCloseTo(body.x + body.width, 0);
        }
      }
      expect(hint.y + hint.height).toBeCloseTo(body.y + body.height - (width > 600 ? 6 : 4), 0);
      if (index) expect(body.y - bodies[index - 1].y - bodies[index - 1].height).toBe(titleGap);
    }
    const screenshot = async (name: string) => {
      const header = (await page.locator('.chat-message').first().boundingBox())!;
      const last = (await content.last().boundingBox())!;
      await page.screenshot({ path: testInfo.outputPath(name), clip: {
        x: header.x - 5, y: header.y - 8, width: header.width + 10, height: last.y + last.height - header.y + 24,
      } });
    };
    await screenshot('compact-text-sending.png');
    confirm();
    await expect(label).toHaveCount(0);
    expect(await readBodies()).toEqual(bodies);
    await screenshot('text-layout-after.png');
    expect(await resizeErrors.jsonValue()).toEqual([]);
  } finally { confirm(); }
});

test('首次加载、读取失败和空会话分开反馈，重试共用当前读取流程', async ({ page }) => {
  await mockChatShell(page);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let requests = 0;
  await page.route('**/api/groups**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/groups') return route.fulfill({ json: [group] });
    if (path === `/api/groups/${groupId}`) return route.fulfill({ json: group });
    if (path.endsWith('/presences')) return route.fulfill({ json: [{ userId: user.id, status: 'ONLINE' }] });
    if (path.endsWith('/presence-changes')) return new Promise<void>(() => {});
    if (path.endsWith('/messages')) {
      if (++requests === 1) {
        await gate;
        return route.fulfill({ status: 503, json: { detail: '消息暂时无法读取' } });
      }
      return route.fulfill({ json: { messages: [], hasMore: false } });
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto('/');
  try {
    await expect(page.getByText('还没有消息', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('status').filter({ hasText: '正在准备群聊…' })).toBeVisible();
    await expect(page.getByText('还没有消息', { exact: true })).toHaveCount(0);
    release();
    await expect(page.locator('.chat-read-error')).toHaveText('消息暂时无法读取');
    await expect(page.locator('.chat-error')).toHaveCount(0);
    await page.getByRole('button', { name: '重新读取消息', exact: true }).click();
    await expect(page.getByText('还没有消息', { exact: true })).toBeVisible();
    await expect(page.locator('.chat-read-error')).toHaveCount(0);
    expect(requests).toBeGreaterThanOrEqual(2);
  } finally { release(); }
});

test('向下返回历史才显示回到最新；新消息定位未读且不丢草稿', async ({ page }, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await mockChatShell(page);
  const initial = Array.from({ length: 80 }, (_, index) => chatMessage(index + 1));
  let newMessage = false;
  let readError = false;
  await page.route('**/api/groups**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (url.pathname === `/api/groups/${groupId}`) return route.fulfill({ json: group });
    if (url.pathname.endsWith('/presences') || url.pathname.endsWith('/presence-changes')) {
      if (readError) return route.fulfill({ status: 503 });
      if (url.pathname.endsWith('/presences')) return route.fulfill({ json: [{ userId: user.id, status: 'ONLINE' }] });
      await new Promise(resolve => setTimeout(resolve, 500));
      return route.fulfill({ json: { serverInstanceId: 'chat-test', version: 1, detailVersion: 1, changed: false } });
    }
    if (url.pathname.endsWith('/messages')) {
      if (readError) return route.fulfill({ status: 503, json: { detail: '消息同步失败' } });
      return route.fulfill({ json: { messages: url.searchParams.has('afterMessageId')
        ? newMessage ? [{ ...chatMessage(81), senderUserId: 'friend' }] : [] : initial, hasMore: false } });
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto('/');
  const list = page.locator('.message-list');
  await expect(page.locator('[data-message-id="A80"]')).toHaveCount(1);
  await expect.poll(() => list.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  const input = page.getByRole('textbox', { name: '消息内容' });
  await input.fill('先保留这条草稿');
  const original = await input.elementHandle();
  await list.evaluate(element => { element.scrollTop = 0; });
  await expect(page.locator('.chat-jump')).toHaveCount(0);
  await list.evaluate(element => { element.scrollTop = 20; });
  await expect(page.locator('.chat-jump')).toHaveCount(0);
  await list.evaluate(element => { element.scrollTop = 100; });
  await expect(page.getByRole('button', { name: '回到最新', exact: true })).toBeVisible();
  await list.evaluate(element => { element.scrollTop = 0; });
  await expect(page.locator('.chat-jump')).toHaveCount(0);
  newMessage = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('[data-message-id="A81"]')).toHaveCount(1);
  const unreadJump = page.getByRole('button', { name: '1 条新消息', exact: true });
  await expect(unreadJump).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('chat-unread-history.png'), animations: 'disabled' });
  expect(await list.evaluate(element => element.scrollTop)).toBe(0);
  const composerBounds = await page.locator('.composer').boundingBox();
  readError = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('.chat-sync-status')).toContainText('消息同步失败');
  await expect(page.locator('.chat-sync-status')).toHaveCount(1);
  await expect(page.locator('.members-directory .group-error, .members-directory [role="status"]')).toHaveCount(0);
  expect(await page.locator('.composer').boundingBox()).toEqual(composerBounds);
  await expect(page.locator('.chat-error')).toHaveCount(0);
  for (const width of [640, 420]) {
    await page.setViewportSize({ width, height: 800 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(page.getByRole('textbox', { name: '消息内容' })).toBeInViewport();
  }
  await page.screenshot({ path: test.info().outputPath('chat-feedback-narrow.png') });
  readError = false;
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect(page.locator('.chat-sync-status')).toHaveCount(0);
  await list.evaluate(element => {
    const scroll = element.scrollTo.bind(element);
    element.scrollTo = ((options: ScrollToOptions) => {
      element.dataset.scrollBehavior = options.behavior;
      // 将平滑滚动停在中途，确定性验证已点击但尚未抵达的状态。
      if (options.behavior !== 'smooth') scroll(options);
    }) as typeof element.scrollTo;
  });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await unreadJump.click();
  await expect(list).toHaveAttribute('data-scroll-behavior', 'smooth');
  await expect(page.locator('.chat-jump')).toContainText('1 条新消息');
  await list.evaluate(element => { element.scrollTop = 200; });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(list).toHaveAttribute('data-scroll-behavior', 'auto');
  await expect(page.locator('.chat-jump')).toContainText('1 条新消息');
  await unreadJump.click();
  await expect(list).toHaveAttribute('data-scroll-behavior', 'auto');
  await expect.poll(() => list.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop)).toBeLessThan(1);
  await expect(page.locator('.chat-jump')).toHaveCount(0);
  await expect(input).toHaveValue('先保留这条草稿');
  expect(await original!.evaluate(element => element.isConnected)).toBe(true);
});

for (const priority of [false, true]) test(priority ? '优先定位提及，已看提醒不跨过普通未读' : '多端未读定位到第一条，看到才提交，另一端读完不改变本机位置', async ({ page }, testInfo) => {
  await mockChatShell(page);
  await page.setViewportSize({ width: 820, height: 600 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.route('**/api/auth/options', route => route.fulfill({ json: {
    mode: 'invite', initialized: true, multiDevice: true, qqAvailable: false,
  } }));
  await page.route('**/api/presence/{state,device}', route => route.fulfill({ json: {
    runId: null, privacyVersion: 1, canMigrate: false, showActivity: false, showLastOnline: false, invisible: false,
    status: 'ONLINE', activityType: null, activityName: null, activityStartedAt: null,
  } }));
  const messages = Array.from({ length: 65 }, (_, i) => ({
    ...chatMessage(i + 1), senderUserId: 'peer', senderNickname: '归芒', content: '第 ' + (i + 1) + ' 条消息',
  }));
  const membershipId = '971bb045-4405-4c8a-86c8-a97cf9f4576b';
  const target = messages[23];
  if (priority) target.content = '@群主 八点一起开黑吗？';
  const prioritySeen: string[] = [];
  let acknowledge!: () => void;
  const seen = new Promise<void>(resolve => { acknowledge = resolve; });
  await page.route('**/api/chat/activity/priority-seen', route => {
    const body = route.request().postDataJSON();
    expect(body).toMatchObject({ groupId, membershipId });
    prioritySeen.push(body.messageId);
    acknowledge();
    return route.fulfill({ status: 204 });
  });
  let fromOtherDevice!: () => void;
  const otherDevice = new Promise<void>(resolve => { fromOtherDevice = resolve; });
  const read: string[] = [];
  await page.route('**/api/chat/activity', async route => {
    const body = route.request().postDataJSON();
    if (!body.snapshot) return route.fulfill({ json: [] });
    if (!body.cursors) return route.fulfill({ json: [{ groupId, membershipId, cursor: 65, unreadCount: 65,
      priorityMessageId: priority ? target.id : undefined, prioritySequence: priority ? 24 : undefined,
      lastUnreadSequence: 65, unreadMessageIds: messages.slice(0, 30).map(message => message.id) }] });
    if (priority && body.cursors[groupId] === 65) {
      await seen;
      return route.fulfill({ json: [{ groupId, membershipId, cursor: 66, unreadCount: 65,
        lastUnreadSequence: 65, unreadMessageIds: messages.slice(0, 30).map(message => message.id) }] });
    }
    if (body.cursors[groupId] === (priority ? 66 : 65)) {
      await otherDevice;
      return route.fulfill({ json: [{ groupId, membershipId, cursor: 130, unreadCount: 0, unreadMessageIds: [] }] });
    }
    return new Promise<void>(() => {});
  });
  await page.route('**/api/chat/activity/read', route => {
    const body = route.request().postDataJSON();
    expect(body).toMatchObject({ groupId, membershipId });
    read.push(body.messageId);
    return route.fulfill({ status: 204 });
  });
  await page.route('**/api/groups**', route => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (pathname.endsWith(groupId)) return route.fulfill({ json: group });
    if (pathname.endsWith('/presences')) return route.fulfill({ json: [] });
    if (pathname.endsWith('/presence-changes') || searchParams.has('afterMessageId')) return new Promise<void>(() => {});
    if (pathname.endsWith('/messages')) {
      const before = searchParams.get('beforeMessageId');
      const end = before ? messages.findIndex(message => message.id === before) : messages.length;
      return route.fulfill({ json: { messages: messages.slice(Math.max(0, end - 30), end), hasMore: end > 30 } });
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto('/');
  const badge = page.locator('.group-unread-badge');
  const list = page.locator('.message-list');
  await expect(badge).toHaveText('65');
  await expect(page.getByText('第 65 条消息', { exact: true })).toBeInViewport();
  await expect(list.locator('[data-message-id]')).toHaveCount(30);
  if (priority) {
    await page.screenshot({ path: testInfo.outputPath('priority.png'), animations: 'disabled' });
    await page.getByRole('button', { name: '65 条新消息', exact: true }).click();
    await expect(page.getByText(target.content, { exact: true })).toBeInViewport();
    await expect.poll(() => prioritySeen).toEqual([target.id]);
    await expect(badge).toHaveText('65');
    await page.screenshot({ path: testInfo.outputPath('priority-seen.png'), animations: 'disabled' });
  }
  expect(read).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('unread-jump.png'), animations: 'disabled' });
  await page.getByRole('button', { name: '65 条新消息', exact: true }).click();
  await expect(page.getByText('第 1 条消息', { exact: true })).toBeInViewport();
  await expect.poll(() => read.length).toBe(1);
  expect(messages.slice(0, 30).map(message => message.id)).toContain(read[0]);
  const position = await list.evaluate(element => element.scrollTop);
  fromOtherDevice();
  await expect(badge).toHaveCount(0);
  await expect(page.getByRole('button', { name: '回到最新' })).toBeVisible();
  expect(await list.evaluate(element => element.scrollTop)).toBe(position);
  await page.screenshot({ path: testInfo.outputPath('read-on-another-device.png'), animations: 'disabled' });
});

test('提及选择绑定成员，普通文本不提醒，只有群主可选择所有人', async ({ page }, testInfo) => {
  await mockChatShell(page);
  await page.setViewportSize({ width: 920, height: 640 });
  const peer = { ...group.members[0], nickname: '归芒', userId: '591bb045-4405-4c8a-86c8-a97cf9f4576b', role: 'MEMBER' };
  const avatar = 'data:image/png;base64,' + readFileSync('src/preview/assets/stardew.png').toString('base64');
  const defaultAvatar = 'data:image/png;base64,' + readFileSync('../../services/api/src/main/resources/account/default.png').toString('base64');
  const current = { ...group, memberCount: 4, members: [{ ...group.members[0] }, { ...peer, avatar },
    { ...peer, nickname: '小鹿', avatar: defaultAvatar, userId: '3696f12c-c490-4cf1-9c5c-a4085dc9456a' },
    { ...peer, nickname: '云可心', userId: 'a0b0bc85-aa19-4120-b128-6349300230eb' }] };
  const posted: string[] = [];
  await page.route('**/api/chat/activity', route => {
    if (route.request().postDataJSON().cursors) return;
    return route.fulfill({ json: [{ groupId, cursor: 1, newMessages: 0, notifications: { mode: 'ALL', membershipId: 'me' } }] });
  });
  await page.route('**/api/groups**', route => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname === '/api/groups') return route.fulfill({ json: [current] });
    if (pathname.endsWith(groupId)) return route.fulfill({ json: current });
    if (pathname.endsWith('/presences')) return route.fulfill({ json: [] });
    if (pathname.endsWith('/presence-changes') || searchParams.has('wait')) return;
    if (searchParams.has('afterMessageId')) return route.fulfill({ json: { messages: [], hasMore: false } });
    if (pathname.endsWith('/messages')) {
      if (route.request().method() === 'POST') {
        const body = route.request().postDataBuffer()!.toString();
        posted.push(body);
        const field = (name: string) => body.split('name="' + name + '"\r\n\r\n')[1]?.split('\r\n')[0];
        return route.fulfill({ status: 201, json: { ...chatMessage(posted.length + 1), id: field('messageId'), content: field('content') } });
      }
      return route.fulfill({ json: { messages: [{ ...chatMessage(1), senderNickname: peer.nickname, senderUserId: peer.userId, content: '今晚几点上线？' }], hasMore: false } });
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto('/');
  const input = page.getByRole('textbox', { name: '消息内容' });
  await expect(page.getByText('今晚几点上线？')).toBeVisible();
  await input.fill('@');
  const picker = page.getByRole('listbox', { name: '选择要提及的成员' });
  const options = picker.getByRole('option');
  await expect(picker.locator('.mention-name')).toHaveText(['归芒', '小鹿', '云可心', '所有人']);
  expect(await picker.evaluate(el => el.scrollHeight === el.clientHeight)).toBe(true);
  await options.nth(1).hover();
  await expect(picker.getByRole('option', { selected: true })).toHaveAccessibleName('小鹿');
  await input.press('ArrowUp');
  await expect(picker.getByRole('option', { selected: true })).toHaveAccessibleName('归芒');
  expect(await options.evaluateAll(rows => rows.filter(row => getComputedStyle(row).backgroundColor !== 'rgba(0, 0, 0, 0)').length)).toBe(1);
  await picker.screenshot({ path: testInfo.outputPath('picker-four.png'), animations: 'disabled' });
  await page.screenshot({ path: testInfo.outputPath('mention-picker.png'), animations: 'disabled' });
  await input.press('Enter');
  await expect(input).toHaveValue('@归芒 ');
  await input.pressSequentially('20:00');
  await input.press('Enter');
  await expect.poll(() => posted.length).toBe(1);
  expect(posted[0]).toContain(peer.userId);
  await input.fill('@所有人 ');
  await input.press('Enter');
  await expect.poll(() => posted.length).toBe(2);
  expect(posted[1]).not.toContain('name="mentionAll"');
  await input.fill('@');
  await page.getByRole('option', { name: '所有人' }).click();
  await input.press('Enter');
  await expect.poll(() => posted.length).toBe(3);
  expect(posted[2]).toContain('name="mentionAll"');
  current.role = 'MEMBER';
  current.members[0].role = 'MEMBER';
  current.members[1].role = 'OWNER';
  const names = ['青禾', '橘子汽水', 'Sunny', '雪落无声', '夏末', '想一个很长很长很长很长很长很长很长的名字'];
  current.members.push(...Array.from({ length: 70 }, (_, i) => ({ ...peer, userId: 'member-' + i,
    nickname: names[i] ?? '朋友 ' + (i + 1), avatar: i % 2 ? avatar : '' })));
  current.memberCount = current.members.length;
  await page.reload();
  await expect(page.getByText('今晚几点上线？')).toBeVisible();
  await input.fill('@');
  await expect(options).toHaveCount(73);
  await expect(page.locator('.chat-retry')).toHaveCount(0);
  await expect(picker.getByRole('option', { name: '所有人' })).toHaveCount(0);
  await options.nth(4).hover();
  expect(await picker.evaluate(el => el.scrollHeight > el.clientHeight && el.scrollWidth === el.clientWidth)).toBe(true);
  await picker.screenshot({ path: testInfo.outputPath('picker-long.png'), animations: 'disabled' });
  await page.screenshot({ path: testInfo.outputPath('mention-long.png'), animations: 'disabled' });
  for (let i = 0; i < 6; i++) await input.press('ArrowDown');
  await expect(options.nth(10)).toBeInViewport();
  await input.fill('@小鹿');
  await expect(options).toHaveCount(1);
  await input.fill('@');
  await input.press('Escape');
  await expect(page.getByRole('listbox')).toHaveCount(0);
  await expect(input).toHaveValue('@');
});

test('群头像右上角显示未读数，超过 99 显示 99+，打开群后清除', async ({ page }, testInfo) => {
  await mockChatShell(page);
  const otherGroup = { ...group, id: '38eaf34f-17a2-4cbc-86f9-e1b4788bb1ee', name: '画画小队' };
  const avatarPath = new URL('../../../services/api/src/main/resources/account/default.png', import.meta.url);
  const unreadGroup = { ...group, avatar: 'data:image/png;base64,' + readFileSync(avatarPath).toString('base64') };
  let lastCursor: number | undefined;
  const updates = [2, 99, 100, 101].map(count => {
    let publish!: () => void;
    const promise = new Promise<void>(resolve => { publish = resolve; });
    return { count, promise, publish };
  });
  let nextUpdate = 0;
  await page.route('**/api/chat/activity', async route => {
    const { cursors } = route.request().postDataJSON();
    if (!cursors) return route.fulfill({ json: [group, otherGroup].map(({ id }) => ({ groupId: id, cursor: 10, newMessages: 0 })) });
    lastCursor = cursors[groupId];
    const update = updates[nextUpdate++];
    if (!update) return route.fulfill({ status: 404 });
    await update.promise;
    const cursor = 10 + update.count;
    return route.fulfill({ json: [{ groupId, cursor, newMessages: update === updates[3] ? 0 : cursor - cursors[groupId] },
      { groupId: otherGroup.id, cursor: 10, newMessages: 0 }] });
  });
  await page.route('**/api/groups**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [unreadGroup, otherGroup] });
    const current = url.pathname.includes(otherGroup.id) ? otherGroup : unreadGroup;
    if (url.pathname === `/api/groups/${current.id}`) return route.fulfill({ json: current });
    if (url.pathname.endsWith('/presences')) return route.fulfill({ json: [] });
    if (url.pathname.endsWith('/presence-changes')) {
      await new Promise(resolve => setTimeout(resolve, 500));
      return route.fulfill({ json: { serverInstanceId: 'chat-test', version: 1, detailVersion: 1, changed: false } });
    }
    if (url.pathname.endsWith('/messages')) return route.fulfill({ json: { messages: [], hasMore: false } });
    return route.fulfill({ status: 404 });
  });
  await page.goto('/');
  const firstGroup = page.getByRole('button', { name: /^周末开黑/ });
  const badge = firstGroup.locator('.group-unread-badge');
  const avatar = firstGroup.locator('.group-rail-avatar');
  await page.getByRole('button', { name: /^画画小队/ }).click();
  await page.mouse.move(400, 200);
  await expect(firstGroup).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => avatar.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  await expect(badge).toHaveCount(0);
  await expect.poll(() => lastCursor).toBe(10);
  updates[0].publish();
  await expect(badge).toHaveText('2');
  await expect(badge).toHaveCSS('height', '16px');
  await expect(badge).toHaveCSS('width', '16px');
  await page.screenshot({ path: testInfo.outputPath('group-unread-count.png'), animations: 'disabled',
    clip: { x: 0, y: 32, width: 260, height: 132 } });
  updates[1].publish();
  await expect(badge).toHaveText('99');
  updates[2].publish();
  await expect(badge).toHaveText('99+');
  await expect(firstGroup).toHaveAccessibleName(/100 条新消息未读/);
  await expect(firstGroup).toHaveAttribute('aria-pressed', 'false');
  await expect(badge).toHaveCSS('height', '16px');
  expect((await badge.boundingBox())!.width).toBeGreaterThan(16);
  await page.screenshot({ path: testInfo.outputPath('group-unread-99-plus.png'), animations: 'disabled',
    clip: { x: 0, y: 32, width: 260, height: 132 } });
  await page.setViewportSize({ width: 520, height: 800 });
  const badgeBounds = (await badge.boundingBox())!;
  const avatarBounds = (await firstGroup.boundingBox())!;
  const listBounds = (await page.locator('.group-list').boundingBox())!;
  expect(avatarBounds.y - badgeBounds.y).toBe(4);
  expect(badgeBounds.x + badgeBounds.width - avatarBounds.x - avatarBounds.width).toBe(4);
  expect(badgeBounds.y).toBeGreaterThanOrEqual(listBounds.y);
  await firstGroup.hover();
  await expect(page.getByRole('tooltip')).toContainText('100 条新消息未读');
  // 撤回只推进游标，已收到的提醒保留到打开群。
  updates[3].publish();
  await expect.poll(() => lastCursor).toBe(111);
  await expect(firstGroup).toHaveAccessibleName(/100 条新消息未读/);
  await firstGroup.click();
  await expect(firstGroup).toHaveAttribute('aria-pressed', 'true');
  await expect(badge).toHaveCount(0);
});

test('文本消息使用统一 multipart 接口发送，并按日期分组且仅允许消息正文复制', async ({ page }, testInfo) => {
  await page.clock.setFixedTime(new Date('2026-10-30T04:00:00Z'));
  let readFailure = true;
  const quotedMarkdown = '# 新增了 Markdown 渲染语法\n## 1\n- 1\n\n晚上见 **队友**\n[查看攻略](https://example.com/raid)';
  const messages: Record<string, unknown>[] = [
    { id: '19b81ea9-04d8-45f7-9407-808c13a51fd0', senderUserId: user.id,
      senderNickname: user.nickname, type: 'TEXT', content: '# 第一天', createdAt: '2026-09-13T04:00:00Z', attachment: null },
    { id: '9350a7c7-5391-44f8-8b26-27f548c88793', senderUserId: user.id,
      senderNickname: user.nickname, type: 'TEXT', content: '第二天', createdAt: '2026-09-14T04:00:00Z', attachment: null },
    { id: '6ec8f0bc-3be7-4529-968f-a498f035f984', senderUserId: user.id,
      senderNickname: user.nickname, type: 'TEXT', content: '连续消息', createdAt: '2026-09-14T04:02:00Z', attachment: null },
    { id: 'f6c5ae06-c726-47d5-a4ed-96f73cd20899', senderUserId: user.id,
      senderNickname: user.nickname, type: 'TEXT', content: '间隔后的消息', createdAt: '2026-09-14T04:08:00Z', attachment: null },
  ];
  await page.addInitScript(() => {
    Object.defineProperty(window, 'lycanDesktop', { value: {
      clearSession: async () => undefined,
      getAutoLogin: async () => ({ enabled: true, manualEntryRequired: false }),
      getAccessLink: async () => null,
      onAccessLink: () => () => undefined,
      getUpdateState: async () => ({ phase: 'ready', supported: false, autoUpdate: false, version: 'test', message: '测试不检查更新' } satisfies StartupUpdateState),
      runStartupUpdate: async () => ({ phase: 'ready', supported: false, autoUpdate: false, version: 'test', message: '测试不检查更新' } satisfies StartupUpdateState),
      onUpdateState: () => () => undefined,
      minimize: () => undefined,
      getWindowVisibility: async () => true,
      onWindowVisibility: () => () => undefined,
      onViewerClosed: () => () => undefined,
      focusViewerWindow: async () => undefined,
      isMaximized: async () => false,
      prepareCapture: async () => undefined,
      getProcessMetrics: async () => ({ cpuPercent: 0, memoryMb: 0 }),
      getSystemIdleState: async () => ({ state: 'active', idleSeconds: 0 }),
      getServerSettings: async () => ({ apiUrl: location.origin }),
      getCurrentActivity: async () => null,
      onActivityChange: () => () => undefined,
      showChatNotice: () => undefined,
      dismissChatNotice: () => undefined,
      onOpenChatNotice: () => () => undefined,
      toggleMaximize: () => undefined,
      onMaximizedChange: () => () => undefined,
      close: () => undefined,
      finishClose: () => undefined,
      openExternal: async (url: string) => { document.documentElement.dataset.externalUrl = url; },
      onClose: () => () => undefined,
      getRecordingSettings: async () => ({ directory: 'test-recordings', applicationAudio: true, microphone: false, friends: false }),
      getRecordingStatus: async () => ({ holdingResources: false, phase: 'idle', recordingId: null, startedAt: null,
        bytes: 0, error: null, saved: false, continuing: false, applicationAudio: true }),
      onRecordingState: () => () => undefined,
    } });
  });
  await page.route('**/api/chat/upload-limits', route => route.fulfill({ json: { maxFileBytes: 512 * 1024 ** 2, maxStorageBytes: 10 * 1024 ** 3 } }));
  await page.route('**/api/auth/options', (route) => route.fulfill({ json: { mode: 'invite', qqAvailable: false } }));
  await page.route('**/api/system/initialization', (route) => route.fulfill({ json: { initialized: true } }));
  await page.route('**/api/auth/me', (route) => route.fulfill({ json: user }));
  await page.route('**/api/rtc/room-summary*', (route) => route.fulfill({ json: { participantCount: 0, participants: [] } }));
  await page.route('**/api/groups**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/groups') return route.fulfill({ json: [group] });
    if (path === `/api/groups/${groupId}`) return route.fulfill({ json: group });
    if (path.endsWith('/presences')) return route.fulfill({ json: [{ userId: user.id, status: 'ONLINE' }] });
    if (path.endsWith('/presence-changes')) return new Promise<void>(() => {});
    if (path === `/api/groups/${groupId}/messages` && request.method() === 'GET') {
      if (readFailure) return route.fulfill({ status: 503, json: { detail: '群聊读取暂时失败' } });
      return route.fulfill({ json: { messages, hasMore: false, replySupported: true, editCursor: 0, deletionCursor: 0 } });
    }
    if (path === `/api/groups/${groupId}/messages` && request.method() === 'POST') {
      const headers = await request.allHeaders();
      if (!String(headers['content-type']).includes('multipart/form-data')) {
        throw new Error('文本消息必须使用 multipart/form-data 发送：' + JSON.stringify(headers));
      }
      if (String(request.postData()).includes('触发错误')) {
        return route.fulfill({ status: 500, json: { code: 'CHAT_SEND_FAILED', detail: '消息发送失败' } });
      }
      const form = await new Response(new Uint8Array(request.postDataBuffer()!), { headers: { 'Content-Type': headers['content-type'] } }).formData();
      const isMarkdown = form.get('content') !== '晚上见';
      if (isMarkdown) expect(String(form.get('content')).replaceAll('\r\n', '\n')).toBe(quotedMarkdown);
      const message = { id: isMarkdown ? form.get('messageId') : '6eff1bc9-1f63-4bb1-ad77-698c3bdc9c6c', senderUserId: user.id,
        senderNickname: user.nickname, type: 'TEXT', content: isMarkdown ? quotedMarkdown : '晚上见 https://example.com/docs。',
        createdAt: isMarkdown ? '2026-09-14T12:01:00Z' : '2026-09-14T12:00:00Z', attachment: null };
      messages.push(message);
      return route.fulfill({ status: 201, json: message });
    }
    return route.fulfill({ status: 404 });
  });

  await page.goto('/');
  await expect(page.locator('.chat-read-error')).toHaveText('群聊读取暂时失败');
  readFailure = false;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('.chat-read-error')).toHaveCount(0);
  // 消息已返回不代表登录过渡已解除交互限制。
  await expect(page.locator('.app-content')).not.toHaveAttribute('inert');
  await expect(page.locator('.chat-message-content').first().getByRole('heading', { name: '第一天', level: 1 })).toBeVisible();
  const composer = page.getByLabel('消息内容');
  await composer.fill('晚上见');
  await expect(composer).toHaveValue('晚上见');
  await composer.press('Enter');
  await expect(page.locator('.chat-message-content').last()).toHaveText('晚上见 https://example.com/docs。');
  await expect(page.locator('.chat-date-divider')).toHaveText(['2026年9月13日 12:00', '2026年9月14日 12:00']);
  await expect(page.locator('.chat-time-divider')).toHaveText('20:00');
  await expect(page.locator('.chat-message-meta')).toHaveCount(4);
  await expect(page.locator('.chat-message.is-grouped')).toHaveCount(1);
  await expect(page.locator('.chat-message-meta time')).toHaveCount(0);
  await expect(page.locator('.chat-message-status time').nth(1)).toHaveText('12:00:00');
  const continuation = page.locator('.chat-message.is-grouped');
  const original = await continuation.boundingBox();
  await continuation.locator('.chat-message-content').hover();
  await expect(continuation.locator('.chat-message-status time')).toHaveText('12:02:00');
  await expect(continuation.locator('.chat-message-status time')).toHaveCSS('opacity', '1');
  for (const button of ['copy', 'reply', 'more']) {
    await expect(continuation.locator(`.chat-${button}-action`)).toHaveCSS('opacity', '1');
  }
  expect(await continuation.boundingBox()).toEqual(original);
  const first = (await page.locator('.chat-date-divider').first().boundingBox())!;
  const last = (await page.locator('.chat-message').last().boundingBox())!;
  await page.screenshot({ path: testInfo.outputPath('conversation-times.png'), animations: 'disabled',
    clip: { x: first.x, y: first.y - 8, width: first.width, height: last.y + last.height - first.y + 16 } });
  const link = page.getByRole('link', { name: 'https://example.com/docs' });
  await expect(link).toHaveAttribute('href', 'https://example.com/docs');
  await link.click();
  await expect(page.locator('html')).toHaveAttribute('data-external-url', 'https://example.com/docs');
  await expect(page.locator('.message-list')).toHaveCSS('user-select', 'text');
  await expect(page.locator('.chat-message-content').first()).toHaveCSS('user-select', 'text');
  await composer.fill(quotedMarkdown);
  await expect(composer).toHaveValue(quotedMarkdown);
  await composer.press('Enter');
  const latest = page.locator('.chat-message-content').last();
  const title = latest.getByRole('heading', { name: '新增了 Markdown 渲染语法', level: 1 });
  const subtitle = latest.getByRole('heading', { name: '1', level: 2 });
  await expect(title).toBeVisible();
  await expect(subtitle).toBeVisible();
  await expect(latest.getByRole('listitem')).toHaveText('1');
  await expect(latest.locator('strong')).toHaveText('队友');
  const [titleSize, subtitleSize, paragraphSize] = await latest.evaluate(element =>
    Array.from(element.querySelectorAll('h1, h2, p'), node => parseFloat(getComputedStyle(node).fontSize)));
  expect(titleSize).toBeGreaterThan(subtitleSize!);
  expect(subtitleSize).toBeGreaterThan(paragraphSize!);
  await page.getByRole('link', { name: '查看攻略', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-external-url', 'https://example.com/raid');
  await latest.screenshot({ path: testInfo.outputPath('markdown-chat.png'), animations: 'disabled' });

  const composerBoundsBeforeError = await page.locator('.composer').boundingBox();
  await composer.fill('触发错误');
  await composer.press('Enter');
  const chatError = page.locator('.chat-message').getByRole('alert');
  await expect(chatError).toHaveText('消息发送失败');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(chatError).toHaveText('消息发送失败');
  const composerBoundsAfterError = await page.locator('.composer').boundingBox();
  const errorBounds = await chatError.boundingBox();
  expect(composerBoundsAfterError).toEqual(composerBoundsBeforeError);
  expect(errorBounds!.y + errorBounds!.height).toBeLessThanOrEqual(composerBoundsAfterError!.y);
});

test('侧栏收展时保持正在阅读的长消息，贴底时继续显示最新消息', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 900, height: 740 });
  await mockChatShell(page);
  const rows = Array.from({ length: 30 }, (_, index) => ({ ...chatMessage(index + 1),
    content: `第 ${index + 1} 条　${'这是一条需要自动换行的群聊消息。'.repeat(19)}` }));
  await page.route('**/api/groups**', route => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (pathname.endsWith(groupId)) return route.fulfill({ json: group });
    if (pathname.endsWith('/messages')) return route.fulfill({ json: { messages: searchParams.has('afterMessageId') ? [] : rows, hasMore: false } });
    if (pathname.endsWith('/presences')) return route.fulfill({ json: [] });
    if (pathname.endsWith('/presence-changes')) return new Promise<void>(() => {});
    return route.fulfill({ status: 404 });
  });
  await page.goto('/');
  const list = page.locator('.message-list');
  const anchor = page.locator('[data-message-id="A16"]');
  await expect(anchor).toBeVisible();
  await anchor.evaluate(async row => {
    const list = row.closest<HTMLElement>('.message-list')!;
    list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top - 30;
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
  const relativeTop = () => anchor.evaluate(row => row.getBoundingClientRect().top - row.closest('.message-list')!.getBoundingClientRect().top);
  const readingTop = await relativeTop();
  const openedWidth = await list.evaluate(element => element.clientWidth);
  expect(readingTop).toBeCloseTo(30, 0);
  await page.screenshot({ path: testInfo.outputPath('sidebar-open.png') });
  await page.getByRole('button', { name: '收起右侧栏' }).click();
  await expect(page.locator('#group-members-sidebar')).toBeHidden();
  expect(await list.evaluate(element => element.clientWidth)).toBeGreaterThan(openedWidth);
  expect(Math.abs(await relativeTop() - readingTop)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: testInfo.outputPath('sidebar-closed.png') });
  await page.getByRole('button', { name: '展开右侧栏' }).click();
  await expect.poll(() => list.evaluate(element => element.clientWidth)).toBe(openedWidth);
  expect(Math.abs(await relativeTop() - readingTop)).toBeLessThanOrEqual(1);
  await list.evaluate(async element => {
    element.scrollTop = element.scrollHeight;
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
  await page.getByRole('button', { name: '收起右侧栏' }).click();
  await expect(page.locator('#group-members-sidebar')).toBeHidden();
  expect(await list.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop)).toBeLessThanOrEqual(1);
});

test('空缓存进入十万序号群聊只取最近一页，连续上翻十页保持输入可用', async ({ page }) => {
  await mockChatShell(page);
  const pages: number[] = [];
  let firstBytes = 0;
  await page.route('**/api/groups**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (url.pathname.endsWith(groupId)) return route.fulfill({ json: group });
    if (url.pathname.endsWith('/messages')) {
      if (url.searchParams.has('afterMessageId')) return route.fulfill({ json: { messages: [], hasMore: false } });
      const cursor = url.searchParams.get('beforeMessageId');
      const end = cursor ? Number(cursor.slice(1)) - 1 : 100000;
      const body = JSON.stringify({ messages: Array.from({ length: 30 }, (_, i) => chatMessage(end - 29 + i)), hasMore: true });
      if (!cursor) firstBytes = Buffer.byteLength(body);
      pages.push(end);
      return route.fulfill({ contentType: 'application/json', body });
    }
    return route.fulfill({ status: 404 });
  });
  await mockTransferPresences(page);
  await page.goto('/');
  const list = page.locator('.message-list');
  const rows = list.locator('[data-message-id]');
  await expect(rows).toHaveCount(30);
  expect(pages).toEqual([100000]);
  const composer = page.getByRole('textbox', { name: '消息内容' });
  await composer.fill('保留输入');
  const openedAt = await page.evaluate(() => Math.round(performance.now()));
  for (let i = 1; i <= 10; i++) {
    await list.evaluate(el => { el.scrollTop = 0; });
    await list.dispatchEvent('wheel', { deltaY: -100 });
    await expect(rows).toHaveCount(30 * (i + 1));
  }
  expect(pages).toEqual(Array.from({ length: 11 }, (_, i) => 100000 - 30 * i));
  await expect(composer).toHaveValue('保留输入');
  const inputFrameMs = await composer.evaluate(async input => {
    const field = input as HTMLTextAreaElement;
    const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    const intervals: number[] = [];
    for (const char of '继续输入几句话') {
      await frame();
      const start = performance.now();
      field.value += char;
      field.dispatchEvent(new Event('input', { bubbles: true }));
      await frame();
      intervals.push(performance.now() - start);
    }
    return intervals.sort((a, b) => a - b)[Math.floor(intervals.length / 2)];
  });
  await expect(composer).toHaveValue('保留输入继续输入几句话');
  await expect(page.getByRole('button', { name: '发送消息' })).toBeEnabled();
  const frames = await page.evaluate(async () => {
    const frame = () => new Promise<number>(done => requestAnimationFrame(done));
    let last = await frame();
    const intervals: number[] = [];
    for (let i = 0; i < 30; i++) {
      document.querySelector('.message-list')!.scrollBy(0, 28);
      const time = await frame(); intervals.push(time - last); last = time;
    }
    return intervals.sort((a, b) => a - b)[28];
  });
  console.log('合成聊天首屏与上翻', { firstBytes, openedAt, rows: await rows.count(), inputFrameMs, scrollP95Ms: frames });
});

test('触顶只取一页旧消息，与新消息轮询并行，去重并保持阅读位置', async ({ page }) => {
  await mockChatShell(page);
  const initial = Array.from({ length: 30 }, (_, index) => chatMessage(index + 31));
  const older = Array.from({ length: 29 }, (_, index) => chatMessage(index + 2));
  // 明确让增量消息在上翻后才到，避免首屏的自动跟随与测试设置的滚动位置竞争。
  let deliverMessage!: () => void;
  const messageGate = new Promise<void>(resolve => { deliverMessage = resolve; });
  let releaseHistory!: () => void;
  const historyGate = new Promise<void>((resolve) => { releaseHistory = resolve; });
  const beforeCursors: string[] = [];
  await page.route('**/api/groups**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (url.pathname === `/api/groups/${groupId}`) return route.fulfill({ json: group });
    if (url.pathname === `/api/groups/${groupId}/messages`) {
      const before = url.searchParams.get('beforeMessageId');
      if (before) {
        beforeCursors.push(before);
        await historyGate;
        return route.fulfill({ json: { messages: [...older, initial[0]], hasMore: true } });
      }
      if (url.searchParams.get('afterMessageId')) {
        await messageGate;
        return route.fulfill({ json: { messages: [initial.at(-1), chatMessage(61)], hasMore: false } });
      }
      return route.fulfill({ json: { messages: initial, hasMore: true } });
    }
    if (url.pathname.endsWith('/presences')) return route.fulfill({ json: [] });
    if (url.pathname.endsWith('/presence-changes')) return new Promise<void>(() => {});
    return route.fulfill({ status: 404 });
  });

  await page.goto('/');
  const list = page.locator('.message-list');
  await expect(page.locator('[data-message-id="A60"]')).toHaveCount(1);
  await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await expect(page.locator('.app-content')).not.toHaveAttribute('inert');
  await list.evaluate((element) => { element.scrollTop = 0; });
  await list.dispatchEvent('wheel', { deltaY: -100 });
  await expect.poll(() => beforeCursors).toEqual(['A31']);
  await list.dispatchEvent('wheel', { deltaY: -100 });
  expect(beforeCursors).toEqual(['A31']);
  deliverMessage();
  await expect(page.locator('[data-message-id="A61"]')).toHaveCount(1);
  const anchor = page.locator('[data-message-id="A31"]');
  const anchorTop = (await anchor.boundingBox())!.y;
  releaseHistory();
  await expect(page.locator('[data-message-id="A02"]')).toHaveCount(1);
  await expect(page.locator('.chat-message')).toHaveCount(60);
  await expect(page.locator('.chat-message').first()).toHaveAttribute('data-message-id', 'A02');
  await expect(page.locator('.chat-message').last()).toHaveAttribute('data-message-id', 'A61');
  expect(beforeCursors).toEqual(['A31']);
  expect(Math.abs((await anchor.boundingBox())!.y - anchorTop)).toBeLessThanOrEqual(2);
});

test('空频道恢复后更新历史分页状态，带游标轮询不清除它', async ({ page }) => {
  await mockChatShell(page);
  await page.addInitScript(() => {
    let visibility: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    Object.defineProperty(window, 'setTestVisibility', {
      value: (state: DocumentVisibilityState) => {
        visibility = state;
        document.dispatchEvent(new Event('visibilitychange'));
      },
    });
  });
  const latest = Array.from({ length: 30 }, (_, index) => chatMessage(index + 31));
  const older = Array.from({ length: 30 }, (_, index) => chatMessage(index + 1));
  let messagesAvailable = false;
  let emptyCursorRequests = 0;
  let releaseSecondEmptyPoll!: () => void;
  const secondEmptyPollGate = new Promise<void>((resolve) => { releaseSecondEmptyPoll = resolve; });
  const afterCursors: string[] = [];
  const beforeCursors: string[] = [];
  await page.route('**/api/groups**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (url.pathname === `/api/groups/${groupId}`) return route.fulfill({ json: group });
    if (url.pathname === `/api/groups/${groupId}/messages`) {
      const before = url.searchParams.get('beforeMessageId');
      if (before) {
        beforeCursors.push(before);
        return route.fulfill({ json: { messages: older, hasMore: false } });
      }
      const after = url.searchParams.get('afterMessageId');
      if (after) {
        afterCursors.push(after);
        if (after === 'A60') return route.fulfill({ json: { messages: [chatMessage(61)], hasMore: false } });
        // 已到最新游标时保持等待，不用重复返回同一消息冒充长轮询。
        if (after === 'A61') return new Promise<void>(() => {});
        throw new Error(`意外的消息轮询游标：${after}`);
      }
      emptyCursorRequests++;
      if (emptyCursorRequests === 2) {
        await secondEmptyPollGate;
        try { await route.fulfill({ json: { messages: [], hasMore: false } }); }
        catch { /* The request is canceled when the tab becomes hidden. */ }
        return;
      }
      return route.fulfill({ json: { messages: messagesAvailable ? latest : [], hasMore: messagesAvailable } });
    }
    return route.fulfill({ status: 404 });
  });

  await mockTransferPresences(page);
  await page.goto('/');
  // The next scheduled poll proves the initial empty response has been handled by the component.
  await expect.poll(() => emptyCursorRequests).toBe(2);
  await page.evaluate(() => (window as unknown as Window & { setTestVisibility: (state: DocumentVisibilityState) => void })
    .setTestVisibility('hidden'));
  releaseSecondEmptyPoll();
  messagesAvailable = true;
  await page.evaluate(() => (window as unknown as Window & { setTestVisibility: (state: DocumentVisibilityState) => void })
    .setTestVisibility('visible'));
  await expect(page.locator('[data-message-id="A60"]')).toHaveCount(1);
  await expect.poll(() => emptyCursorRequests).toBe(3);
  await expect.poll(() => afterCursors).toEqual(['A60', 'A61']);
  await expect(page.locator('[data-message-id="A61"]')).toBeVisible();
  const list = page.locator('.message-list');
  await list.evaluate((element) => { element.scrollTop = 0; });
  await list.dispatchEvent('wheel', { deltaY: -100 });
  await expect(page.locator('[data-message-id="A01"]')).toHaveCount(1);
  expect(beforeCursors).toEqual(['A31']);
});

test('内置贴纸使用本地图片，支持复制与回复，不提供放大和修改', async ({ page, context }, testInfo) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.addInitScript(() => localStorage.setItem('lycansync.own-messages-right.v1', 'true'));
  await page.setViewportSize({ width: 930, height: 1160 });
  await mockChatShell(page);
  const me = { ...user, nickname: '维克罗德',
    avatar: 'data:image/png;base64,' + readFileSync('../../services/api/src/main/resources/account/default.png').toString('base64') };
  await page.route('**/api/auth/me', route => route.fulfill({ json: me }));
  const messages: ChatMessage[] = [];
  const time = new Date();
  time.setHours(20, 53, 0, 0);
  for (const [index, [text, id]] of [
    ['刚才那局居然赢了！', 'shocked'], ['你不是说最后一把吗？', 'confused'], ['我说的是赢了就睡。', 'laugh'],
    ['那我先躺了。', 'rest'], ['你怎么又开了一局……', 'speechless'],
  ].entries()) {
    const sender = index % 2 ? { senderUserId: 'friend', senderNickname: '归芒' } : { senderUserId: me.id, senderNickname: me.nickname };
    const createdAt = new Date(+time + index * 30000).toISOString();
    messages.push({ ...chatMessage(index * 2 + 1), ...sender, createdAt, content: text! },
      { ...chatMessage(index * 2 + 2), ...sender, createdAt, type: 'STICKER', content: id! });
  }
  await page.route('**/api/groups**', route => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (pathname.endsWith(groupId)) return route.fulfill({ json: group });
    if (pathname.endsWith('/messages')) return route.fulfill({ json: {
      messages: searchParams.has('afterMessageId') ? [] : messages, hasMore: false, replySupported: true, editCursor: 0, deletionCursor: 0,
    } });
    return route.fulfill({ status: 404 });
  });
  await mockTransferPresences(page);
  await page.goto('/');
  const stickers = page.locator('.chat-sticker');
  await expect(stickers).toHaveCount(5);
  await stickers.evaluateAll(nodes => Promise.all(nodes.map(img => (img as HTMLImageElement).decode())));
  await expect(page.locator('.app-loading')).toBeHidden();
  await page.locator('.chat-panel').screenshot({ path: testInfo.outputPath('wolf-chat.png'), animations: 'disabled' });
  const row = page.locator('#chat-message-A06');
  await row.getByAltText('[大笑]').click();
  await expect(page.locator('.chat-photo-viewer')).toHaveCount(0);
  await expect(row.locator('.chat-edit-action')).toHaveCount(0);
  await expect(row.locator('.chat-delete-action')).toHaveCount(1);
  await row.getByRole('button', { name: '复制图片' }).click();
  await expect(row.getByRole('button', { name: '已复制图片' })).toBeVisible();
  const input = page.getByLabel('消息内容');
  await input.fill('出发');
  await input.press('Control+v');
  await expect(page.getByRole('button', { name: '预览贴纸：大笑' })).toBeVisible();
  await expect(input).toHaveValue('出发');
  await expect(page.locator('.composer-attachment')).toHaveCount(1);
  await page.getByRole('button', { name: '移除贴纸：大笑' }).click();
  const textRow = page.locator('#chat-message-A05');
  await textRow.hover();
  await textRow.locator('.chat-more-action').click();
  await textRow.getByRole('button', { name: '修改消息' }).click();
  await input.press('Control+v');
  await expect(page.locator('.chat-edit-error')).toContainText('请先完成或取消修改');
  await expect(page.locator('.composer-attachment')).toHaveCount(0);
  await page.getByRole('button', { name: '取消修改' }).click();
  await expect(input).toHaveValue('出发');
  await expect(page.locator('.chat-edit-error')).toHaveCount(0);
  // 其他程序只保留 PNG 时，同一张图仍应作为普通图片粘贴。
  await page.evaluate(async () => {
    const [item] = await navigator.clipboard.read();
    const png = await item.getType('image/png');
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
  });
  await input.press('Control+v');
  await expect(page.locator('.composer-attachment:not(.composer-sticker) img')).toBeVisible();
  await page.locator('.composer-attachment button[aria-label^="移除 "]').click();
  await input.clear();
  await row.hover();
  await row.locator('.chat-reply-action').click();
  await expect(page.locator('.composer')).toContainText('[大笑]');
  await page.getByRole('button', { name: '贴纸', exact: true }).click();
  await expect(page.locator('.sticker-menu')).toBeVisible();
  await page.mouse.move(5, 5);
  await page.locator('.chat-panel').screenshot({ path: testInfo.outputPath('wolf-menu.png'), animations: 'disabled' });
});

test('旧贴纸按普通图片显示，可以点开查看原图', async ({ page }) => {
  await mockChatShell(page);
  const png = readFileSync('public/stickers/facepalm.png');
  const photo = imageMessage(1, 'photo', png.readUInt32BE(16), png.readUInt32BE(20));
  photo.attachment!.byteSize = png.length;
  await page.route('**/api/groups**', route => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (pathname.endsWith(groupId)) return route.fulfill({ json: group });
    if (pathname.endsWith('/messages')) return route.fulfill({ json: {
      messages: searchParams.has('afterMessageId') ? [] : [photo], hasMore: false,
    } });
    if (pathname.includes('/attachments/photo')) return route.fulfill({ contentType: 'image/png', body: png });
    return route.fulfill({ status: 404 });
  });
  await mockTransferPresences(page);
  await page.goto('/');
  await page.getByRole('button', { name: '查看图片' }).click();
  await expect(page.locator('.chat-photo-viewer')).toBeVisible();
});

test('历史图片先加载缩略图，点开自动加载原图，来回滚动不重复请求', async ({ page }) => {
  await mockChatShell(page);
  await page.setViewportSize({ width: 360, height: 600 });
  const initial = [imageMessage(31, 'offscreen-wide', 1600, 400),
    ...Array.from({ length: 29 }, (_, index) => chatMessage(index + 32))];
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  let imageRequests = 0;
  let thumbnailRequests = 0;
  await page.route('**/api/groups**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (url.pathname === `/api/groups/${groupId}`) return route.fulfill({ json: group });
    if (url.pathname === `/api/groups/${groupId}/attachments/offscreen-wide`) {
      imageRequests++;
      return route.fulfill({ contentType: 'image/png', body: png });
    }
    if (url.pathname === `/api/groups/${groupId}/attachments/offscreen-wide/thumbnail`) {
      thumbnailRequests++;
      return route.fulfill({ contentType: 'image/png', body: png });
    }
    if (url.pathname === `/api/groups/${groupId}/messages`) {
      return route.fulfill({ json: { messages: url.searchParams.has('afterMessageId') ? [] : initial, hasMore: false } });
    }
    return route.fulfill({ status: 404 });
  });

  await mockTransferPresences(page);
  await page.goto('/');
  const list = page.locator('.message-list');
  const article = page.locator('[data-message-id="A31"]');
  const frame = article.locator('.chat-image-frame');
  await expect(page.locator('[data-message-id="A60"]')).toHaveCount(1);
  await expect(page.locator('.app-loading')).toBeHidden();
  const listBounds = await list.boundingBox();
  const offscreenBounds = await frame.boundingBox();
  expect(offscreenBounds!.y + offscreenBounds!.height).toBeLessThan(listBounds!.y - 180);
  expect(imageRequests).toBe(0);
  expect(thumbnailRequests).toBe(0);

  await list.evaluate((element) => { element.scrollTop = 0; });
  const preview = article.getByAltText('群主 发送的图片');
  await expect(preview).toHaveJSProperty('naturalWidth', 1);
  expect(thumbnailRequests).toBe(1);
  expect(imageRequests).toBe(0);
  await article.getByRole('button', { name: '查看图片' }).click();
  await expect(page.locator('.chat-photo-viewer')).toBeVisible();
  await expect.poll(() => imageRequests).toBe(1);
  await expect(page.getByRole('group', { name: '图片工具' }).getByRole('button')).toHaveCount(3);
  await page.keyboard.press('Escape');
  expect(imageRequests).toBe(1);
  await expect(article.getByRole('button', { name: '查看图片' })).toBeVisible();
  await expect(article.getByAltText('群主 发送的图片')).toHaveJSProperty('naturalWidth', 1);
  const imageBounds = await frame.boundingBox();
  const bodyBounds = await article.locator('.chat-message-body').boundingBox();
  expect(imageBounds!.width).toBeLessThanOrEqual(420);
  expect(imageBounds!.width).toBeLessThanOrEqual(bodyBounds!.width + 1);
  expect(imageBounds!.height).toBeLessThanOrEqual(340);
  expect(Math.abs(imageBounds!.width / imageBounds!.height - 4)).toBeLessThan(0.03);

  await list.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await list.evaluate((element) => { element.scrollTop = 0; });
  await expect(article.getByAltText('群主 发送的图片')).toBeVisible();
  expect(imageRequests).toBe(1);
});

test('图片从首帧按消息尺寸展示，原图到达不打断缩放和拖动', async ({ page }, testInfo) => {
  await mockChatShell(page);
  await page.setViewportSize({ width: 1200, height: 910 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const original = readFileSync('../../services/api/src/main/resources/account/default.png');
  const thumbnail = Buffer.from(await page.evaluate(async base64 => {
    const image = new Image();
    image.src = 'data:image/png;base64,' + base64;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 340;
    canvas.getContext('2d')!.drawImage(image, 0, 0, 340, 340);
    return canvas.toDataURL('image/jpeg').split(',')[1]!;
  }, original.toString('base64')), 'base64');
  const picture = imageMessage(1, 'full', 689, 689);
  picture.attachment!.byteSize = original.length;
  let finish!: () => void;
  const waiting = new Promise<void>(resolve => { finish = resolve; });
  await page.route('**/api/groups**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (url.pathname === `/api/groups/${groupId}`) return route.fulfill({ json: group });
    if (url.pathname.endsWith('/messages')) return route.fulfill({
      json: { messages: url.searchParams.has('afterMessageId') ? [] : [picture], hasMore: false },
    });
    if (url.pathname.endsWith('/thumbnail')) return route.fulfill({ contentType: 'image/jpeg', body: thumbnail });
    if (url.pathname.endsWith('/attachments/full')) {
      await waiting;
      return route.fulfill({ contentType: 'image/png', body: original });
    }
    return route.fulfill({ status: 404 });
  });
  await mockTransferPresences(page);
  await page.goto('/');
  await page.getByRole('button', { name: '查看图片', exact: true }).click();
  const photo = page.locator('.chat-photo-viewer img.pswp__img');
  await expect(photo).toHaveJSProperty('naturalWidth', 340);
  await expect(photo).toHaveCSS('width', '689px');
  await expect(page.locator('.chat-media-backdrop')).toHaveCSS('opacity', '1');
  await page.screenshot({ path: testInfo.outputPath('first-frame.png') });
  await page.getByRole('button', { name: '放大图片' }).click();
  const zoomed = (await photo.boundingBox())!;
  expect(zoomed.width).toBeGreaterThan(1000);
  await page.mouse.move(600, 450);
  await page.mouse.down();
  await page.mouse.move(600, 530, { steps: 10 });
  await expect.poll(async () => (await photo.boundingBox())!.y).toBeGreaterThan(zoomed.y + 30);
  const dragged = await photo.boundingBox();
  await page.screenshot({ path: testInfo.outputPath('dragged.png') });
  finish();
  await expect(photo).toHaveJSProperty('naturalWidth', 689);
  expect(await photo.boundingBox()).toEqual(dragged);
  await page.screenshot({ path: testInfo.outputPath('original.png') });
  await page.mouse.up();
});

test('原图失败保留预览并允许重试，大文件只在点击 HD 后读取', async ({ page }, testInfo) => {
  await mockChatShell(page);
  await page.setViewportSize({ width: 1200, height: 830 });
  const original = readFileSync('../../services/api/src/main/resources/account/default.png');
  const thumbnail = readFileSync('../../services/api/src/main/resources/qq-site/site-icon.png');
  const picture = fileMessage('A01', 'picture', '截图.png');
  picture.attachment!.byteSize = 10 * 1024 * 1024;
  const large = fileMessage('A02', 'large', '图片.png');
  large.attachment!.byteSize = 10 * 1024 * 1024 + 1;
  const icon = readFileSync('src/preview/assets/stardew.png');
  const small = fileMessage('A03', 'small', '图标.png');
  small.attachment!.byteSize = icon.length;
  let requests = 0;
  let fileRequests = 0;
  let failFirst!: () => void;
  const firstRequest = new Promise<void>(resolve => { failFirst = resolve; });
  await page.route('**/api/groups**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (url.pathname === `/api/groups/${groupId}`) return route.fulfill({ json: group });
    if (url.pathname.endsWith('/messages')) return route.fulfill({
      json: { messages: url.searchParams.has('afterMessageId') ? [] : [picture, large, small], hasMore: false },
    });
    if (url.pathname.endsWith('/files/small/thumbnail') || url.pathname.endsWith('/files/small')) {
      return route.fulfill({ contentType: 'image/png', body: icon });
    }
    if (url.pathname.endsWith('/thumbnail')) return route.fulfill({ contentType: 'image/png', body: thumbnail });
    if (url.pathname.endsWith('/files/picture')) {
      if (++requests === 1) return firstRequest.then(() => route.fulfill({ status: 503 }));
      return route.fulfill({ contentType: 'application/octet-stream', body: original });
    }
    if (url.pathname.endsWith('/files/large')) {
      fileRequests++;
      return route.fulfill({ contentType: 'application/octet-stream', body: original });
    }
    return route.fulfill({ status: 404 });
  });
  await mockTransferPresences(page);
  await page.goto('/');
  const open = page.getByRole('button', { name: '查看图片', exact: true });
  const photo = page.locator('.chat-photo-viewer img.pswp__img');
  const hd = page.getByRole('button', { name: /^查看原图/ });
  await open.first().click();
  await expect(photo).toHaveJSProperty('naturalWidth', thumbnail.readUInt32BE(16));
  await expect(hd).toHaveCount(0);
  await expect(page.getByText('正在加载原图')).toBeVisible();
  const initialBounds = await photo.boundingBox();
  expect(initialBounds!.height).toBe(690);
  failFirst();
  const retry = page.getByRole('button', { name: '原图加载失败，重试' });
  await expect(retry).toBeVisible();
  expect(await photo.boundingBox()).toEqual(initialBounds);
  await retry.click();
  await expect(photo).toHaveJSProperty('naturalWidth', 689);
  expect(await photo.boundingBox()).toEqual(initialBounds);
  await expect(page.locator('.chat-photo-viewer .pswp__bg')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await page.mouse.move(0, 0);
  await page.screenshot({ path: testInfo.outputPath('picture.png'), animations: 'disabled' });
  await page.keyboard.press('Escape');
  await expect(photo).toHaveCount(0);
  await page.setViewportSize({ width: 360, height: 760 });
  await open.first().click();
  await expect(photo).toHaveJSProperty('naturalWidth', 689);
  await page.screenshot({ path: testInfo.outputPath('narrow.png'), animations: 'disabled' });
  expect(requests).toBe(2);
  await page.keyboard.press('Escape');
  await open.nth(1).click();
  await expect(hd).toBeVisible();
  await expect(photo).toHaveJSProperty('naturalWidth', thumbnail.readUInt32BE(16));
  expect(fileRequests).toBe(0);
  await expect(page.locator('.chat-media-backdrop')).toHaveCSS('opacity', '1');
  const beforeHd = await photo.boundingBox();
  await hd.click();
  await expect(photo).toHaveJSProperty('naturalWidth', 689);
  expect(await photo.boundingBox()).toEqual(beforeHd);
  await expect(hd).toHaveCount(0);
  expect(fileRequests).toBe(1);
  await page.keyboard.press('Escape');
  await expect(photo).toHaveCount(0);
  await open.last().click();
  await expect(photo).toHaveCSS('width', '32px');
});

test('切换群组会取消未完成的图片请求并释放已创建的 Blob URL', async ({ page }) => {
  await mockChatShell(page);
  await page.addInitScript(() => {
    const urls = { created: [] as string[], revoked: [] as string[] };
    const create = URL.createObjectURL.bind(URL);
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (blob) => {
      const url = create(blob);
      urls.created.push(url);
      return url;
    };
    URL.revokeObjectURL = (url) => {
      urls.revoked.push(url);
      revoke(url);
    };
    Object.defineProperty(window, '__chatImageUrls', { value: urls });
  });
  const otherGroup = { ...group, id: 'f45d69f7-ea7d-4a4f-b0bb-b17d91b78dc2', name: '第二群组' };
  const initial = [chatMessage(1), imageMessage(2, 'loaded-image'), imageMessage(3, 'pending-image')];
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  let releasePending!: () => void;
  const pendingGate = new Promise<void>((resolve) => { releasePending = resolve; });
  let finishPendingHandler!: () => void;
  const pendingHandler = new Promise<void>((resolve) => { finishPendingHandler = resolve; });
  let pendingStarted = false;
  let pendingAborted = false;
  page.on('requestfailed', (request) => {
    if (request.url().endsWith('/attachments/pending-image')) pendingAborted = true;
  });
  await page.route('**/api/groups**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [group, otherGroup] });
    if (url.pathname === `/api/groups/${groupId}`) return route.fulfill({ json: group });
    if (url.pathname === `/api/groups/${otherGroup.id}`) return route.fulfill({ json: otherGroup });
    if (url.pathname === `/api/groups/${otherGroup.id}/messages`) {
      return route.fulfill({ json: { messages: [chatMessage(1, 'B')], hasMore: false } });
    }
    if (url.pathname === `/api/groups/${groupId}/attachments/loaded-image`) {
      return route.fulfill({ contentType: 'image/png', body: png });
    }
    if (url.pathname === `/api/groups/${groupId}/attachments/pending-image`) {
      pendingStarted = true;
      await pendingGate;
      try { await route.fulfill({ contentType: 'image/png', body: png }); }
      catch { /* The image request is canceled when the old group is unmounted. */ }
      finally { finishPendingHandler(); }
      return;
    }
    if (url.pathname === `/api/groups/${groupId}/messages`) {
      return route.fulfill({ json: { messages: initial, hasMore: false } });
    }
    return route.fulfill({ status: 404 });
  });

  await mockTransferPresences(page);
  await page.goto('/');
  const frames = page.locator('.chat-image-frame');
  await expect(frames).toHaveCount(2);
  for (const frame of await frames.all()) await frame.getByRole('button', { name: '加载原图' }).click();
  await expect(page.getByAltText('群主 发送的图片')).toHaveCount(1);
  await expect(page.getByAltText('群主 发送的图片')).toHaveJSProperty('naturalWidth', 1);
  await expect.poll(() => pendingStarted).toBe(true);
  const createdUrls = await page.evaluate(() =>
    (window as unknown as Window & { __chatImageUrls: { created: string[] } }).__chatImageUrls.created);
  expect(createdUrls).toHaveLength(1);

  await page.getByRole('button', { name: /第二群组，单击预览/ }).click();
  await expect(page.locator('[data-message-id="B01"]')).toHaveCount(1);
  await expect.poll(() => pendingAborted).toBe(true);
  const revokedUrls = await page.evaluate(() =>
    (window as unknown as Window & { __chatImageUrls: { revoked: string[] } }).__chatImageUrls.revoked);
  expect(revokedUrls).toContain(createdUrls[0]);
  releasePending();
  await pendingHandler;
});

test('图片加载失败只在用户重试时再次请求', async ({ page }) => {
  await mockChatShell(page);
  const image = imageMessage(1, 'retry-image');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  let imageRequests = 0;
  await page.route('**/api/groups**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (url.pathname === `/api/groups/${groupId}`) return route.fulfill({ json: group });
    if (url.pathname === `/api/groups/${groupId}/messages`) {
      return route.fulfill({ json: { messages: url.searchParams.has('afterMessageId') ? [] : [image], hasMore: false } });
    }
    if (url.pathname.endsWith('/attachments/retry-image/thumbnail')) return route.fulfill({ status: 204 });
    if (url.pathname === `/api/groups/${groupId}/attachments/retry-image`) {
      imageRequests++;
      return imageRequests === 1 ? route.fulfill({ status: 503 })
        : route.fulfill({ contentType: 'image/png', body: png });
    }
    return route.fulfill({ status: 404 });
  });

  await mockTransferPresences(page);
  await page.goto('/');
  await expect(page.locator('.chat-image-download')).toBeVisible();
  expect(imageRequests).toBe(0);
  await page.getByRole('button', { name: '加载原图' }).click();
  const retry = page.getByRole('button', { name: '图片加载失败，点击重试' });
  await expect(retry).toBeVisible();
  await page.waitForTimeout(2200);
  expect(imageRequests).toBe(1);
  await retry.click();
  await expect(page.getByAltText('群主 发送的图片')).toHaveJSProperty('naturalWidth', 1);
  expect(imageRequests).toBe(2);
});

test('反复放大已加载图片复用原始内容，关闭后仅保留列表预览 URL', async ({ page }) => {
  await mockChatShell(page);
  await page.addInitScript(() => {
    const live = new Set<string>();
    const create = URL.createObjectURL.bind(URL);
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = blob => { const url = create(blob); live.add(url); return url; };
    URL.revokeObjectURL = url => { live.delete(url); revoke(url); };
    Object.defineProperty(window, '__liveImageUrls', { value: live });
  });
  const image = imageMessage(1, 'reused-image');
  image.attachment!.fileName = '合影.png';
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  let imageRequests = 0;
  await page.route('**/api/groups**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (url.pathname === `/api/groups/${groupId}`) return route.fulfill({ json: group });
    if (url.pathname === `/api/groups/${groupId}/messages`) {
      return route.fulfill({ json: { messages: url.searchParams.has('afterMessageId') ? [] : [image], hasMore: false } });
    }
    if (url.pathname === `/api/groups/${groupId}/attachments/reused-image`) {
      imageRequests++;
      return route.fulfill({ contentType: 'image/png', body: png });
    }
    return route.fulfill({ status: 404 });
  });
  await mockTransferPresences(page);
  await page.goto('/');
  await page.getByRole('button', { name: '加载原图' }).click();
  await expect(page.getByAltText('群主 发送的图片')).toHaveJSProperty('naturalWidth', 1);
  const liveUrls = () => page.evaluate(() =>
    (window as unknown as { __liveImageUrls: Set<string> }).__liveImageUrls.size);
  await expect(page.getByText('合影.png', { exact: true })).toHaveCount(0);
  for (let cycle = 0; cycle < 12; cycle++) {
    const target = page.getByRole('button', { name: '查看图片', exact: true });
    await expect(target).toHaveCSS('cursor', 'pointer');
    await target.click();
    await expect(page.locator('.pswp__img').last()).toHaveJSProperty('naturalWidth', 1);
    await page.locator('.pswp__button--close').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect.poll(liveUrls).toBe(1);
  }
  console.log(JSON.stringify({ imagePreviewCycles: 12, imageRequests, liveUrlsAfterClose: await liveUrls() }));
  expect(imageRequests).toBe(1);
});

test('没有封面的群聊音视频使用紧凑文件行，名称可打开查看器', async ({ page }) => {
  await mockChatShell(page);
  const unfinished = fileMessage('A03', 'failed', '未完成.mp4');
  unfinished.attachment!.transferStatus = 'FAILED';
  const fileName = 'LycanSync-diagnostics-1795345026223.json';
  const pendingFile = fileMessage('A04', 'pending-file', fileName);
  pendingFile.attachment!.transferStatus = 'PENDING';
  const items = [fileMessage('A01', 'clip', '片段.mp4'), fileMessage('A02', 'sound', '录音.ogg'), unfinished,
    pendingFile, fileMessage('A05', 'completed-file', fileName)];
  await page.route('**/api/groups**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (url.pathname === `/api/groups/${groupId}`) return route.fulfill({ json: group });
    if (url.pathname.endsWith('/messages')) return route.fulfill({ json: { messages: url.searchParams.has('afterMessageId') ? [] : items, hasMore: false } });
    if (url.pathname.endsWith('/thumbnail')) return route.fulfill({ status: 204 });
    return route.fulfill({ status: 503 });
  });
  await page.goto('/');
  const row = page.locator('[data-message-id="A01"] .chat-file-card');
  const failed = page.locator('[data-message-id="A03"] .chat-transfer-media');
  await expect(failed.getByText('上传未完成')).toBeVisible();
  await expect(failed.getByRole('button')).toHaveCount(0);
  const pendingCard = page.locator('[data-message-id="A04"] .chat-file-card');
  const completedCard = page.locator('[data-message-id="A05"] .chat-file-card');
  const bar = pendingCard.getByRole('progressbar', { name: '文件上传进度' });
  await expect(bar).toBeVisible();
  await expect(bar).not.toHaveAttribute('value');
  await expect(pendingCard.getByRole('button')).toHaveCount(0);
  await expect(completedCard.getByRole('button', { name: '下载文件' })).toBeVisible();
  const before = (await pendingCard.boundingBox())!, after = (await completedCard.boundingBox())!;
  expect([before.width, before.height]).toEqual([after.width, after.height]);
  const details = (await pendingCard.locator('.chat-file-details').boundingBox())!;
  expect((await bar.boundingBox())!.y).toBeGreaterThanOrEqual(details.y + details.height);
  await expect(row).toBeVisible();
  await expect(row.locator('.chat-file-icon')).toHaveCount(0);
  for (const [name, target] of [
    ['片段.mp4', page.getByRole('button', { name: '预览 片段.mp4' })],
    ['录音.ogg', page.getByText('录音.ogg', { exact: true })],
  ] as const) {
    await expect(target).toHaveCSS('cursor', 'pointer');
    await target.click();
    await expect(page.getByRole('dialog', { name, exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
  }
});

test('历史请求失败可重试，到底后不再请求更早消息', async ({ page }) => {
  await mockChatShell(page);
  const initial = Array.from({ length: 30 }, (_, index) => chatMessage(index + 31));
  const older = Array.from({ length: 30 }, (_, index) => chatMessage(index + 1));
  let historyRequests = 0;
  await page.route('**/api/groups**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (url.pathname === `/api/groups/${groupId}`) return route.fulfill({ json: group });
    if (url.pathname === `/api/groups/${groupId}/messages`) {
      if (url.searchParams.has('beforeMessageId')) {
        historyRequests++;
        return historyRequests === 1
          ? route.fulfill({ status: 503, json: { code: 'TEMPORARY', detail: '历史读取失败' } })
          : route.fulfill({ json: { messages: older, hasMore: false } });
      }
      return route.fulfill({ json: { messages: initial, hasMore: true } });
    }
    return route.fulfill({ status: 404 });
  });

  await mockTransferPresences(page);
  await page.goto('/');
  const list = page.locator('.message-list');
  await expect(page.locator('[data-message-id="A60"]')).toHaveCount(1);
  await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await list.evaluate((element) => { element.scrollTop = 0; });
  await expect(page.locator('.chat-history-error')).toHaveText('历史读取失败');
  expect(historyRequests).toBe(1);
  await page.locator('.chat-history-state').getByRole('button', { name: '重试', exact: true }).click();
  await expect(page.locator('[data-message-id="A01"]')).toHaveCount(1);
  await expect(page.locator('.chat-history-error')).toHaveCount(0);
  await list.evaluate((element) => { element.scrollTop = 0; });
  await list.dispatchEvent('wheel', { deltaY: -100 });
  expect(historyRequests).toBe(2);
});

test('鼠标按下预取一次，切群慢响应时等消息就绪再入场，切回旧协议缓存首帧已有消息', async ({ page }) => {
  await mockChatShell(page);
  const other = { ...group, id: 'f45d69f7-ea7d-4a4f-b0bb-b17d91b78dc2', name: '第二群组' };
  let release!: () => void;
  const coldResponse = new Promise<void>(resolve => { release = resolve; });
  let requests = 0;
  await page.route('**/api/groups**', async route => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname === '/api/groups') return route.fulfill({ json: [group, other] });
    if (pathname.endsWith(groupId)) return route.fulfill({ json: group });
    if (pathname.endsWith(other.id)) return route.fulfill({ json: other });
    if (pathname.endsWith('/messages')) {
      if (searchParams.has('afterMessageId')) return route.fulfill({ json: { messages: [], hasMore: false } });
      if (pathname.includes(other.id)) {
        requests++;
        await coldResponse;
      }
      return route.fulfill({ json: { messages: [chatMessage(1, pathname.includes(other.id) ? 'B' : 'A')], hasMore: false } });
    }
    if (pathname.endsWith('/presences')) return route.fulfill({ json: [] });
    return route.fulfill({ status: 404 });
  });
  await mockTransferPresences(page);
  await page.goto('/');
  await expect(page.getByText('A消息 1', { exact: true })).toBeVisible();
  await page.evaluate(() => document.addEventListener('animationstart', event => {
    if (event.animationName !== 'group-messages-in') return;
    const list = event.target as HTMLElement;
    list.dataset.firstMessage = list.querySelector<HTMLElement>('[data-message-id]')?.dataset.messageId ?? 'empty';
  }));
  await page.getByRole('button', { name: /^第二群组，/ }).hover();
  const started = page.waitForRequest(request => request.url().includes(other.id + '/messages?'));
  await page.mouse.down();
  await started;
  await expect(page.getByText('A消息 1', { exact: true })).toBeVisible();
  await page.mouse.up();
  const target = page.getByRole('region', { name: '第二群组群聊' });
  try {
    await expect(target.getByText('正在读取消息…')).toBeVisible();
    await expect(target.locator('[data-message-id]')).toHaveCount(0);
    expect(await target.locator('.message-list').getAttribute('data-first-message')).toBeNull();
  } finally { release(); }
  await expect(page.getByText('B消息 1', { exact: true })).toBeVisible();
  await expect(target.locator('.message-list')).toHaveAttribute('data-first-message', 'B01');
  expect(requests).toBe(1);

  const sample = await page.evaluate(async () => {
    const button = document.querySelector<HTMLButtonElement>('[aria-label^="周末开黑，"]')!;
    button.click();
    await new Promise(requestAnimationFrame);
    const list = document.querySelector('[aria-label="周末开黑群聊"] .message-list')!;
    return { ids: [...list.querySelectorAll<HTMLElement>('[data-message-id]')].map(row => row.dataset.messageId),
      opacity: getComputedStyle(list).opacity };
  });
  expect(sample).toEqual({ ids: ['A01'], opacity: '1' });
});

test('切换群组时取消旧群组的历史与轮询请求，迟到响应不会串入新群组', async ({ page }) => {
  await mockChatShell(page);
  const otherGroup = { ...group, id: 'f45d69f7-ea7d-4a4f-b0bb-b17d91b78dc2', name: '第二群组' };
  const initial = Array.from({ length: 30 }, (_, index) => chatMessage(index + 31));
  let releaseHistory!: () => void;
  const historyGate = new Promise<void>((resolve) => { releaseHistory = resolve; });
  let releasePoll!: () => void;
  const pollGate = new Promise<void>((resolve) => { releasePoll = resolve; });
  let historySettled!: () => void;
  const historyFinished = new Promise<void>((resolve) => { historySettled = resolve; });
  let historyRequests = 0;
  let pollRequests = 0;
  let pollFinishedCount = 0;
  await page.route('**/api/groups**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [group, otherGroup] });
    if (url.pathname === `/api/groups/${groupId}`) return route.fulfill({ json: group });
    if (url.pathname === `/api/groups/${otherGroup.id}`) return route.fulfill({ json: otherGroup });
    if (url.pathname === `/api/groups/${otherGroup.id}/messages`) {
      return route.fulfill({ json: { messages: [chatMessage(1, 'B')], hasMore: false } });
    }
    if (url.pathname === `/api/groups/${groupId}/messages`) {
      if (url.searchParams.has('beforeMessageId')) {
        historyRequests++;
        await historyGate;
        try { await route.fulfill({ json: { messages: [chatMessage(30)], hasMore: false } }); }
        catch { /* The request may already be canceled by the group switch. */ }
        finally { historySettled(); }
        return;
      }
      if (url.searchParams.has('afterMessageId')) {
        pollRequests++;
        await pollGate;
        try { await route.fulfill({ json: { messages: [chatMessage(61)], hasMore: false } }); }
        catch { /* The request may already be canceled by the group switch. */ }
        finally { pollFinishedCount++; }
        return;
      }
      return route.fulfill({ json: { messages: initial, hasMore: true } });
    }
    return route.fulfill({ status: 404 });
  });

  await mockTransferPresences(page);
  await page.goto('/');
  await expect(page.locator('[data-message-id="A60"]')).toHaveCount(1);
  const list = page.locator('.message-list');
  await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await list.evaluate((element) => { element.scrollTop = 0; });
  await expect.poll(() => historyRequests).toBe(1);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect.poll(() => pollRequests).toBeGreaterThanOrEqual(1);
  await page.getByRole('button', { name: /第二群组，单击预览/ }).click();
  await expect(page.locator('[data-message-id="B01"]')).toHaveCount(1);
  releaseHistory();
  releasePoll();
  await historyFinished;
  await expect.poll(() => pollFinishedCount).toBe(pollRequests);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  await expect(page.locator('.chat-message')).toHaveCount(1);
  await expect(page.locator('[data-message-id^="A"]')).toHaveCount(0);
});

test('服主修改单文件上限后，选中文件立即按新限额提示', async ({ page }) => {
  await mockChatShell(page);
  let limits = { maxFileBytes: 512 * 1024 ** 2, maxStorageBytes: 10 * 1024 ** 3 };
  let uploads = 0;
  await page.route('**/api/chat/upload-limits', route => {
    if (route.request().method() === 'PUT') limits = route.request().postDataJSON();
    return route.fulfill({ json: limits });
  });
  await page.route('**/api/groups**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (url.pathname.endsWith(groupId)) return route.fulfill({ json: group });
    if (url.pathname.endsWith('/messages')) return route.fulfill({ json: { messages: [], hasMore: false } });
    if (url.pathname.includes('/files')) uploads++;
    return route.fulfill({ status: 404 });
  });
  await mockTransferPresences(page);
  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '服主管理', exact: true }).click();
  await page.getByRole('button', { name: '高级配置', exact: true }).click();
  const fileLimit = page.getByLabel('单个文件上限（MiB）');
  await expect(fileLimit).toHaveValue('512');
  await fileLimit.fill('1');
  await page.getByRole('button', { name: '保存限额' }).click();
  await expect.poll(() => limits.maxFileBytes).toBe(1024 ** 2);
  await page.locator('form').filter({ has: fileLimit }).screenshot({ path: test.info().outputPath('file-upload-settings.png') });
  await page.reload();
  const picker = page.locator('input[type=file]');
  const alert = page.locator('.composer').getByRole('alert');
  const rejected = { name: '超限.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(2 * 1024 ** 2) };
  const accepted = { name: '笔记.txt', mimeType: 'text/plain', buffer: Buffer.from('示例') };
  const draft = page.getByRole('textbox', { name: '消息内容' });
  await draft.fill('一起看这个文件');
  await picker.setInputFiles(rejected);
  await expect(alert).toContainText('超过单文件上限 1 MiB');
  await expect(page.getByRole('button', { name: '移除 超限.bin' })).toHaveCount(0);
  await picker.setInputFiles(accepted);
  await expect(alert).toHaveCount(0);
  await picker.setInputFiles([rejected, { ...rejected, name: '视频.bin' }]);
  await expect(alert).toContainText('超限.bin');
  await expect(alert).toContainText('视频.bin');
  await expect(alert).toHaveCount(0, { timeout: 7000 });
  await expect(draft).toHaveValue('一起看这个文件');
  await expect(page.getByRole('button', { name: '移除 笔记.txt' })).toBeVisible();
  await expect(page.getByRole('button', { name: '发送消息' })).toBeEnabled();
  expect(uploads).toBe(0);
});

test('原图优化失败时，回复草稿可以直接发送', async ({ page }, testInfo) => {
  await mockChatShell(page);
  const original = { ...chatMessage(1), content: '请把原图发来。' };
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  await page.route('**/api/groups**', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (url.pathname === `/api/groups/${groupId}`) return route.fulfill({ json: group });
    if (url.pathname.endsWith('/presences')) return route.fulfill({ json: [] });
    if (url.pathname.endsWith('/presence-changes')) return new Promise<void>(() => {});
    if (url.pathname === `/api/groups/${groupId}/messages` && request.method() === 'GET') return route.fulfill({ json: {
      messages: url.searchParams.has('afterMessageId') ? [] : [original], hasMore: false, replySupported: true,
    } });
    if (url.pathname.includes('/files/transfers')) return mockFileDeclaration(route);
    if (url.pathname === `/api/groups/${groupId}/files` && request.method() === 'POST') {
      const headers = request.headers();
      const uploaded = fileMessage(headers['x-file-message'], 'original-image', '原图.png');
      uploaded.attachment!.byteSize = png.length;
      return route.fulfill({ status: 201, json: uploaded });
    }
    return route.fulfill({ status: 404 });
  });
  await page.addInitScript(() => {
    const decode = window.createImageBitmap;
    let rejectOptimization = true;
    window.createImageBitmap = ((source: ImageBitmapSource, ...args: unknown[]) => {
      if (rejectOptimization && source instanceof File && source.name === '原图.png') {
        rejectOptimization = false;
        return Promise.reject(new DOMException('模拟优化时解码失败', 'InvalidStateError'));
      }
      return Reflect.apply(decode, window, [source, ...args]);
    }) as typeof createImageBitmap;
  });
  await page.goto('/');
  await page.locator('[data-message-id="A01"]').hover();
  await page.getByRole('button', { name: '回复群主的消息' }).click();
  await page.locator('input[type="file"]').setInputFiles({ name: '原图.png', mimeType: 'image/png', buffer: png });
  const draft = page.locator('.composer-attachment');
  const send = page.getByRole('button', { name: '发送消息' });
  await expect(draft).toContainText('原图.png');
  await expect(send).toBeEnabled();
  await expect(draft.getByLabel('发送原文件')).toHaveCount(0);
  await expect(page.locator('.composer [role="alert"]')).toHaveCount(0);
  await expect(page.locator('.chat-reply-draft')).toContainText(original.content);
  await page.locator('.composer').screenshot({ path: testInfo.outputPath('original-image-ready.png') });
  const declaration = page.waitForRequest(request => request.method() === 'POST' && request.url().includes('/files/transfers/'));
  const upload = page.waitForResponse(response => response.status() === 201 && response.url().endsWith('/files'));
  await send.click();
  expect((await declaration).postDataJSON()).toMatchObject({ encodedName: Buffer.from('原图.png').toString('base64url'),
    byteSize: png.length, replyToMessageId: original.id });
  await upload;
  await expect(draft).toHaveCount(0);
});

test('多选文件按预览顺序登记，最后单独发送带引用的配文', async ({ page }) => {
  await mockChatShell(page);
  // 流式 fetch 在路由拦截器中没有 postData；仅旁读本用例两个小文件的流副本。
  await page.addInitScript(() => {
    const bodies: Record<string, number[]> = {};
    Object.assign(window, { __chatUploadBodies: bodies });
    const originalFetch = window.fetch;
    window.fetch = async (input, init) => {
      if (String(input).endsWith('/files') && init?.body instanceof ReadableStream) {
        const [forward, copy] = init.body.tee();
        const bytes = new Uint8Array(await new Response(copy).arrayBuffer());
        if (bytes.byteLength > 1024) throw new Error('测试只允许旁读小文件');
        bodies[new Headers(init.headers).get('X-Upload-Id')!] = [...bytes];
        init = { ...init, body: forward };
      }
      return originalFetch(input, init);
    };
  });
  const originalPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const original = { ...chatMessage(1), content: '请把原图发来。' };
  const quote = { id: original.id, available: true, senderNickname: original.senderNickname, type: original.type,
    preview: original.content, fileName: null };
  const sendOrder: string[] = [];
  let captionId = '';
  const uploaded: { id: string; name: string; bytes: Buffer }[] = [];
  await page.route('**/api/groups**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (url.pathname === `/api/groups/${groupId}`) return route.fulfill({ json: group });
    if (url.pathname === `/api/groups/${groupId}/messages` && request.method() === 'GET') {
      return route.fulfill({ json: { messages: url.searchParams.has('afterMessageId') ? [] : [original], hasMore: false,
        replySupported: true } });
    }
    if (url.pathname.endsWith('/messages') && request.method() === 'POST') {
      const form = await new Response(new Uint8Array(request.postDataBuffer()!), {
        headers: { 'Content-Type': request.headers()['content-type']! },
      }).formData();
      expect(form.get('replyToMessageId')).toBe(original.id);
      expect(form.has('image')).toBe(false);
      captionId = String(form.get('messageId'));
      sendOrder.push('说明');
      return route.fulfill({ status: 201, json: { ...chatMessage(4), id: captionId, content: form.get('content'), replyTo: quote } });
    }
    if (url.pathname.includes('/files/transfers')) {
      if (request.method() === 'POST') {
        const draft = request.postDataJSON();
        expect(draft.replyToMessageId).toBeUndefined();
        expect(draft.content).toBeUndefined();
        sendOrder.push(Buffer.from(draft.encodedName, 'base64url').toString('utf8'));
      }
      return mockFileDeclaration(route);
    }
    if (url.pathname === `/api/groups/${groupId}/files` && request.method() === 'POST') {
      const headers = await request.allHeaders();
      const name = Buffer.from(headers['x-file-name'], 'base64url').toString('utf8');
      expect(headers['x-message-content']).toBeUndefined();
      const bytes = Buffer.from(await page.evaluate((id) =>
        (window as unknown as { __chatUploadBodies: Record<string, number[]> }).__chatUploadBodies[id]!, String(headers['x-upload-id'])));
      uploaded.push({ id: String(headers['x-upload-id']), name, bytes });
      const message = fileMessage(headers['x-file-message'], String(headers['x-upload-id']), name);
      message.attachment!.byteSize = bytes.length;
      return route.fulfill({ status: 201, json: message });
    }
    const preview = uploaded.find(item => url.pathname === `/api/groups/${groupId}/files/${item.id}`);
    if (preview && request.method() === 'GET') return route.fulfill({ body: preview.bytes });
    return route.fulfill({ status: 404 });
  });

  await mockTransferPresences(page);
  await page.goto('/');
  await expect(page.locator('.app-content')).not.toHaveAttribute('inert');
  await page.locator('[data-message-id="A01"]').hover();
  await page.getByRole('button', { name: '回复群主的消息' }).click();
  await page.getByLabel('消息内容').fill('单独发送的配文');
  await expect(page.getByLabel('消息内容')).toHaveValue('单独发送的配文');
  await page.locator('input[type="file"]').setInputFiles([
    { name: '原图.png', mimeType: 'image/png', buffer: originalPng },
    { name: '资料.dat', mimeType: 'application/x-custom', buffer: Buffer.from([9, 8, 7]) },
  ]);
  await expect(page.locator('.composer-attachment')).toHaveCount(2);
  await expect(page.locator('.composer-attachment-name')).toHaveText(['原图.png', '资料.dat']);
  const preview = page.getByRole('button', { name: '预览 原图.png', exact: true });
  await preview.hover();
  await expect(preview).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(preview.getByText('原图.png')).toHaveCSS('text-decoration-line', 'underline');
  await expect(page.locator('.composer-attachment').first()).toHaveCSS('height', '28px');
  for (const target of [preview.locator('img'), preview.getByText('原图.png')]) {
    await target.click();
    await expect(page.locator('.chat-photo-viewer')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.chat-photo-viewer')).toHaveCount(0);
  }
  await page.locator('.composer-attachment').first().getByLabel('发送原文件').check();
  await page.locator('.composer').screenshot({ path: test.info().outputPath('compact-attachments.png') });
  await page.getByRole('button', { name: '发送消息' }).click();
  await expect(page.locator('.chat-file-media')).toHaveCount(2);
  await expect.poll(() => sendOrder).toEqual(['原图.png', '资料.dat', '说明']);
  await expect.poll(() => uploaded.length).toBe(2);
  expect(uploaded.find(item => item.name === '原图.png')?.bytes).toEqual(originalPng);
  expect(uploaded.find(item => item.name === '资料.dat')?.bytes).toEqual(Buffer.from([9, 8, 7]));
  const caption = page.locator('[data-message-id="' + captionId + '"]');
  await expect(page.locator('.chat-message').last()).toHaveAttribute('data-message-id', captionId);
  await expect(caption.locator('.chat-message-content')).toHaveText('单独发送的配文');
  await expect(caption.locator('.chat-reply-link')).toContainText('请把原图发来。');
  await expect(page.locator('.chat-file-media')).toHaveCount(2);
  await expect(page.getByRole('button', { name: '查看图片', exact: true })).toBeVisible();
  await expect(page.locator('.chat-message').nth(1).getByText('原图.png', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '查看图片', exact: true }).click();
  await expect(page.locator('.chat-photo-viewer')).toBeVisible();
  await page.keyboard.press('Escape');
  const ordinaryFile = page.locator('.chat-message').filter({ hasText: '资料.dat' });
  await expect(ordinaryFile.getByRole('button', { name: /预览/ })).toHaveCount(0);
  await expect(ordinaryFile.getByRole('button', { name: '下载文件' })).toBeVisible();
});

async function dropChatImages(page: Page, count: number) {
  await page.locator('.chat-panel').evaluate((panel, count) => {
    const transfer = new DataTransfer();
    ['#204b69', '#346356', '#604b70'].slice(0, count).forEach((color, index) => {
      const canvas = document.createElement('canvas');
      canvas.width = 640; canvas.height = 180;
      const context = canvas.getContext('2d')!;
      context.fillStyle = color; context.fillRect(0, 0, 640, 180);
      context.fillStyle = '#e3edf3'; context.font = '30px sans-serif';
      context.fillText(['第一张 · 路线', '第二张 · 入口', '第三张 · 集合点'][index]!, 32, 106);
      const bytes = Uint8Array.from(atob(canvas.toDataURL('image/png').split(',')[1]!), byte => byte.charCodeAt(0));
      transfer.items.add(new File([bytes], ['第一张 · 路线', '第二张 · 入口', '第三张 · 集合点'][index]! + '.png', { type: 'image/png' }));
    });
    panel.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: transfer }));
  }, count);
}

test('极窄、极扁和微小图片保留操作空间，上传完成后边界不变', async ({ page }) => {
  await mockChatShell(page);
  const sizes = [[640, 180], [1, 1], [1, 8], [1, 2400], [2400, 1], [900, 1800]];
  const messages = sizes.flatMap(([width, height], index) => {
    const pending = imageMessage(index * 2 + 1, 'pending-' + index, width, height);
    pending.attachment!.transferStatus = 'PENDING';
    pending.attachment!.fileName = '图片.png';
    return [pending, imageMessage(index * 2 + 2, 'ready-' + index, width, height)];
  });
  await page.route('**/api/groups**', route => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (pathname.endsWith(groupId)) return route.fulfill({ json: group });
    if (pathname.endsWith('/messages')) return route.fulfill({ json: {
      messages: searchParams.has('afterMessageId') ? [] : messages, hasMore: false, replySupported: true, deletionCursor: 0,
    } });
    if (pathname.endsWith('/files/transfers')) return route.fulfill({ json: [] });
    return route.fulfill({ status: 204 });
  });
  await mockTransferPresences(page);
  await page.goto('/');
  const pending = page.locator('.chat-inline-media');
  const ready = page.locator('.chat-image-frame');
  const dimensions = (node: Element) => [node.clientWidth, node.clientHeight];
  const checkFrames = async () => {
    await expect(ready).toHaveCount(sizes.length);
    for (const [index, expected] of [[420, 118], [48, 48], [48, 48], [48, 340], [420, 48], [170, 340]].entries()) {
      expect(await pending.nth(index).evaluate(dimensions)).toEqual(expected);
      expect(await ready.nth(index).evaluate(dimensions)).toEqual(expected);
    }
  };
  await checkFrames();
  // 第一张图带昵称，第二张没有。空间刚好够宽时，两者仍应保持一致。
  await page.setViewportSize({ width: 900, height: 900 });
  await page.evaluate(() => localStorage.setItem('lycansync.own-messages-right.v1', 'true'));
  await page.reload();
  await expect(page.locator('.message-list')).toHaveClass(/own-on-right/);
  await checkFrames();
});

for (const side of ['左', '右']) test(`图片后台上传时后图和文字先送达，靠${side}时双方仍按登记顺序就地更新`, async ({ page, context }, testInfo) => {
  if (side === '右') await page.addInitScript(() => localStorage.setItem('lycansync.own-messages-right.v1', 'true'));
  const peer = await context.newPage();
  await page.setViewportSize({ width: 900, height: 900 });
  const posts: ChatMessage[] = [];
  const attempts = new Map<string, string>();
  const originals = new Map<string, Buffer>();
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const caption = '第一张还在传，第二张是入口。';
  await peer.route(url => url.pathname.startsWith('/api/'), route => route.fulfill({ status: 503 }));
  await peer.route('**/api/presence/heartbeat', route => route.fulfill({ status: 204 }));
  await peer.route('**/api/rtc/room-occupancies', route => route.fulfill({ json: [] }));
  try {
    for (const tab of [page, peer]) {
      await mockChatShell(tab);
      if (tab === peer) await tab.route('**/api/auth/me', route => route.fulfill({ json: { ...user, id: 'peer', nickname: '归芒' } }));
      await tab.route('**/api/chat/upload-limits', route => route.fulfill({ json: {
        maxFileBytes: 512 * 1024 ** 2, maxStorageBytes: 10 * 1024 ** 3, imageTransferSupported: true,
      } }));
      await tab.route('**/api/groups**', async route => {
        const request = route.request();
        const { pathname, searchParams } = new URL(request.url());
        if (pathname === '/api/groups') return route.fulfill({ json: [group] });
        if (pathname.endsWith(groupId)) return route.fulfill({ json: group });
        if (pathname.endsWith('/messages') && request.method() === 'GET') {
          const cursor = posts.findIndex(post => post.id === searchParams.get('afterMessageId'));
          return route.fulfill({ json: { messages: posts.slice(cursor + 1), hasMore: false, replySupported: true, deletionCursor: 0, editCursor: 0 } });
        }
        if (pathname.endsWith('/files/transfers')) {
          const ids = searchParams.get('ids')!.split(',');
          return route.fulfill({ json: posts.filter(post => ids.includes(post.id)) });
        }
        if (pathname.includes('/files/transfers/') && request.method() === 'POST') {
          const id = pathname.split('/').at(-1)!;
          const body = request.postDataJSON();
          expect(body.image).toBe(true);
          expect(body.imageSize).toEqual({ width: 640, height: 180 });
          const fileName = Buffer.from(body.encodedName, 'base64url').toString('utf8');
          expect(fileName).toMatch(/^图片\.(png|jpg)$/);
          attempts.set(id, body.attemptId);
          const pending: ChatMessage = { ...imageMessage(posts.length + 1, id), id,
            attachment: { id, fileName, ...body.imageSize, contentType: 'application/octet-stream', byteSize: body.byteSize, transferStatus: 'PENDING' } };
          posts.push(pending);
          if (body.thumbnail) originals.set(id, Buffer.from(body.thumbnail, 'base64'));
          return route.fulfill({ json: pending });
        }
        if (pathname.endsWith('/messages')) {
          const form = await new Response(new Uint8Array(request.postDataBuffer()!), {
            headers: { 'Content-Type': request.headers()['content-type']! },
          }).formData();
          const id = String(form.get('messageId'));
          const file = form.get('image') as File | null;
          if (!file) {
            const text = { ...chatMessage(posts.length + 1), id, content: String(form.get('content')) };
            posts.push(text);
            return route.fulfill({ status: 201, json: text });
          }
          const index = posts.findIndex(post => post.id === id);
          expect(form.get('attemptId')).toBe(attempts.get(id));
          expect(posts[index]!.attachment!.byteSize).toBe(file.size);
          if (index !== 1) await blocked;
          const attachmentId = 'original-' + index;
          originals.set(attachmentId, Buffer.from(await file.arrayBuffer()));
          const png = originals.get(attachmentId)!;
          posts[index] = { ...imageMessage(index + 1, attachmentId, png.readUInt32BE(16), png.readUInt32BE(20)), id };
          posts[index]!.attachment!.byteSize = png.length;
          return route.fulfill({ status: 201, json: posts[index] });
        }
        const thumbnail = pathname.endsWith('/thumbnail');
        const key = pathname.split('/').at(thumbnail ? -2 : -1)!;
        const body = originals.get(key);
        if (body) return route.fulfill({ body, contentType: attempts.has(key) ? 'image/jpeg' : 'image/png' });
        return route.fulfill({ status: thumbnail ? 204 : 404 });
      });
      await mockTransferPresences(tab);
      await tab.goto('/');
      await expect(tab.getByLabel('消息内容')).toBeVisible();
    }
    await page.bringToFront();
    await dropChatImages(page, 3);
    await expect(page.locator('.composer-attachment-name')).toHaveCount(3);
    await expect(page.locator('.app-content')).not.toHaveAttribute('inert');
    await page.getByLabel('消息内容').fill(caption);
    await expect(page.getByLabel('消息内容')).toHaveValue(caption);
    await page.getByRole('button', { name: '发送消息' }).click();
    await expect.poll(() => posts.map(post => post.attachment?.transferStatus ?? post.content)).toEqual(['PENDING', '', 'PENDING', caption]);
    const order = posts.map(post => post.id);
    const frames = (tab: Page) => tab.locator('.chat-inline-media, .chat-image-frame').evaluateAll(nodes =>
      nodes.map(node => [node.getBoundingClientRect().width, node.getBoundingClientRect().height]));
    const pendingFrames = new Map<Page, number[][]>();
    for (const tab of [page, peer]) {
      const rows = tab.locator('.chat-message');
      await expect(rows).toHaveCount(4);
      await expect(rows.nth(1).locator('.chat-image-frame')).toBeVisible();
      await expect(rows.last().locator('.chat-message-content')).toHaveText(caption);
      expect(await rows.evaluateAll(items => items.map(item => item.getAttribute('data-message-id')))).toEqual(order);
      await expect(rows.nth(2).locator('.chat-media-progress')).toBeVisible();
      const bounds = await frames(tab);
      expect(bounds[0]).toEqual(bounds[1]);
      expect(bounds[2]).toEqual(bounds[1]);
      pendingFrames.set(tab, bounds);
    }
    const uploading = page.locator('.chat-transfer-image .chat-inline-media');
    await expect(uploading).toHaveCount(2);
    for (const media of await uploading.all()) {
      const region = (await media.boundingBox())!;
      const cancel = (await media.getByRole('button', { name: '取消发送' }).boundingBox())!;
      expect(cancel.x < region.x + region.width / 2).toBe(side === '右');
    }
    await expect(peer.locator('.chat-message').first().getByText('图片上传中…')).toBeVisible();
    await expect(peer.locator('.chat-message').nth(2).locator('img[src^="blob:"]')).toBeVisible();
    await expect(page.locator('.chat-message').nth(2).getByRole('button', { name: '取消发送' })).toBeVisible();
    const first = (await peer.locator('.chat-message').first().boundingBox())!;
    const last = (await peer.locator('.chat-message').last().boundingBox())!;
    await peer.screenshot({ path: testInfo.outputPath('image-background.png'), animations: 'disabled',
      clip: { x: first.x, y: first.y, width: first.width, height: last.y + last.height - first.y } });
    release();
    for (const tab of [page, peer]) {
      await expect(tab.locator('.chat-image-frame')).toHaveCount(3, { timeout: 8000 });
      expect(await frames(tab)).toEqual(pendingFrames.get(tab));
      await expect(tab.locator('.chat-image').last()).toBeVisible();
      await expect(tab.locator('.chat-image-open')).toHaveCount(3);
      expect(await tab.locator('.chat-message').evaluateAll(items => items.map(item => item.getAttribute('data-message-id')))).toEqual(order);
    }
    await peer.screenshot({ path: testInfo.outputPath('image-ready.png'), animations: 'disabled',
      clip: { x: first.x, y: first.y, width: first.width, height: last.y + last.height - first.y } });
    expect(posts.map(post => post.id)).toEqual(order);
  } finally { release(); await peer.close(); }
});

test('三张图按预览顺序发送，图片和末尾配文可分别复制与回复', async ({ page, context }, testInfo) => {
  await mockChatShell(page);
  await page.setViewportSize({ width: 1160, height: 1000 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const caption = '路线见第一张，第二张和第三张是补充。';
  const video = fileMessage('A01', 'video-download', '演练.webm', '旧视频配文');
  const posts: ChatMessage[] = [];
  const names: string[] = [];
  const originals = new Map<string, Buffer>();
  const tinyCover = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  await page.route('**/api/groups**', async route => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    if (pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (pathname.endsWith(groupId)) return route.fulfill({ json: group });
    if (pathname.endsWith('/messages') && request.method() === 'GET') {
      return route.fulfill({ json: { messages: searchParams.has('afterMessageId') ? posts : [video, ...posts], hasMore: false, replySupported: true } });
    }
    if (pathname.endsWith('/messages') && request.method() === 'POST') {
      const form = await new Response(new Uint8Array(request.postDataBuffer()!), {
        headers: { 'Content-Type': request.headers()['content-type']! },
      }).formData();
      const file = form.get('image') as File | null;
      const content = String(form.get('content') ?? '');
      const id = String(form.get('messageId'));
      if (!file) {
        const message = { ...chatMessage(posts.length + 2), id, content };
        posts.push(message);
        return route.fulfill({ status: 201, json: message });
      }
      const bytes = Buffer.from(await file.arrayBuffer());
      const attachmentId = 'original-' + posts.length;
      const message = { ...imageMessage(posts.length + 2, attachmentId, 640, 180), id, content };
      names.push(file.name);
      originals.set(attachmentId, bytes);
      message.attachment!.byteSize = bytes.length;
      posts.push(message);
      return route.fulfill({ status: 201, json: message });
    }
    if (pathname.endsWith('/thumbnail')) {
      const id = pathname.split('/').at(-2)!;
      return route.fulfill({ body: originals.get(id) ?? tinyCover, contentType: 'image/png' });
    }
    const original = originals.get(pathname.split('/').at(-1)!);
    if (original) return route.fulfill({ body: original, contentType: 'image/png' });
    return route.fulfill({ status: 404 });
  });

  await mockTransferPresences(page);
  await page.goto('/');
  await expect(page.locator('[data-message-id="A01"]')).toBeVisible();
  await page.evaluate(() => {
    // 应用界面和浏览器图片剪贴板保持真实，视频文件桥在 Windows 测试中单独验收。
    Object.assign(window, { lycanDesktop: {
      copyText: (text: string) => navigator.clipboard.writeText(text),
      copyChatVideo: async (_id: string, path: string, name: string) => {
        document.body.dataset.copiedVideo = path + '|' + name;
        return 'saved';
      },
      cancelChatDownload: () => {},
    } });
  });
  await dropChatImages(page, 3);
  const previewNames = ['第一张 · 路线.png', '第二张 · 入口.png', '第三张 · 集合点.png'];
  await expect(page.locator('.composer-attachment-name')).toHaveText(previewNames);
  await expect(page.locator('.app-content')).not.toHaveAttribute('inert');
  await page.getByLabel('消息内容').fill(caption);
  await expect(page.getByLabel('消息内容')).toHaveValue(caption);
  await page.locator('.composer').screenshot({ path: testInfo.outputPath('composer-order.png'), animations: 'disabled' });
  await page.getByRole('button', { name: '发送消息' }).click();
  await expect.poll(() => posts.map(post => [post.type, post.content])).toEqual([
    ['IMAGE', ''], ['IMAGE', ''], ['IMAGE', ''], ['TEXT', caption],
  ]);
  expect(names).toEqual(previewNames);
  const rows = page.locator('.chat-message').filter({ has: page.locator('.chat-image-frame') });
  const captionRow = page.locator('.chat-message').last();
  await expect(rows).toHaveCount(3);
  await expect(captionRow).toBeInViewport({ ratio: 1 });
  await expect(captionRow.locator('.chat-message-content')).toHaveText(caption);
  await expect(captionRow.locator('.chat-image-frame')).toHaveCount(0);
  const first = rows.first(), second = rows.nth(1);
  async function screenshotBatch(name: string) {
    const top = (await first.boundingBox())!;
    const bottom = (await captionRow.boundingBox())!;
    await page.screenshot({ path: testInfo.outputPath(name), animations: 'disabled', clip: {
      x: Math.floor(top.x), y: Math.floor(top.y), width: Math.ceil(top.width), height: Math.ceil(bottom.y + bottom.height - top.y),
    } });
  }
  await expect(rows.getByRole('button', { name: '复制正文' })).toHaveCount(0);
  await first.hover();
  await expect(first.getByRole('button', { name: '复制图片' })).toHaveCSS('opacity', '1');
  await expect(second.getByRole('button', { name: '复制图片' })).toHaveCSS('opacity', '0');
  await screenshotBatch('images-then-caption.png');
  await captionRow.hover();
  await captionRow.getByRole('button', { name: '复制正文', exact: true }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toEqual(caption);
  await second.hover();
  await expect(second.getByRole('button', { name: '复制图片' })).toHaveCSS('opacity', '1');
  await expect(second.getByRole('button', { name: /回复/ })).toHaveCSS('opacity', '1');
  await screenshotBatch('pure-image-hover.png');
  await second.getByRole('button', { name: '复制图片' }).click();
  await expect(second.getByRole('button', { name: '已复制图片' })).toBeVisible();
  const pastedSize = await page.evaluate(async () => {
    const [item] = await navigator.clipboard.read();
    const image = await createImageBitmap(await item!.getType('image/png'));
    try { return [image.width, image.height]; } finally { image.close(); }
  });
  expect(pastedSize).toEqual([640, 180]);
  await second.getByRole('button', { name: '回复群主的消息' }).click();
  await expect(page.locator('.chat-reply-draft')).toContainText('图片');
  await page.getByLabel('消息内容').press('Escape');
  await captionRow.hover();
  await captionRow.getByRole('button', { name: '回复群主的消息' }).click();
  await expect(page.locator('.chat-reply-draft')).toContainText(caption);
  await page.getByLabel('消息内容').press('Escape');
  const videoRow = page.locator('[data-message-id="A01"]');
  await videoRow.hover();
  await expect(videoRow.locator('.chat-message-content')).toHaveText('旧视频配文');
  await expect(videoRow.locator('.chat-copy-action')).toHaveCount(1);
  await expect(videoRow.getByRole('button', { name: '复制视频文件' })).toHaveCSS('opacity', '1');
  await videoRow.getByRole('button', { name: '复制视频文件' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-copied-video', new RegExp('/files/video-download\\|演练.webm$'));
  await videoRow.getByRole('button', { name: '回复群主的消息' }).click();
  await expect(page.locator('.chat-reply-draft')).toContainText('演练.webm');
});

for (const side of ['左', '右']) test(`批量文件失败后重试只再次发送失败项，靠${side}时文件操作位于另一侧`, async ({ page }, testInfo) => {
  if (side === '右') await page.addInitScript(() => localStorage.setItem('lycansync.own-messages-right.v1', 'true'));
  await page.setViewportSize({ width: 680, height: 790 });
  await mockChatShell(page);
  const requests = new Map<string, number>();
  await page.route('**/api/groups**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (url.pathname === `/api/groups/${groupId}`) return route.fulfill({ json: group });
    if (url.pathname === `/api/groups/${groupId}/messages` && request.method() === 'GET') {
      return route.fulfill({ json: { messages: [], hasMore: false } });
    }
    if (url.pathname.includes('/files/transfers')) return mockFileDeclaration(route);
    if (url.pathname === `/api/groups/${groupId}/files` && request.method() === 'POST') {
      const headers = await request.allHeaders();
      const name = Buffer.from(headers['x-file-name'], 'base64url').toString('utf8');
      const count = (requests.get(name) ?? 0) + 1;
      requests.set(name, count);
      if (name === 'second.bin' && count === 1) {
        return route.fulfill({ status: 503, json: { code: 'TEMPORARY', detail: '上传失败' } });
      }
      const message = fileMessage(headers['x-file-message'], String(headers['x-upload-id']), name);
      return route.fulfill({ status: 201, json: message });
    }
    return route.fulfill({ status: 404 });
  });

  await mockTransferPresences(page);
  await page.goto('/');
  await page.locator('input[type="file"]').setInputFiles([
    { name: 'first.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([1]) },
    { name: 'second.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([2]) },
  ]);
  await page.getByRole('button', { name: '发送消息' }).click();
  await expect(page.getByRole('alert').filter({ hasText: '上传失败' })).toBeVisible();
  const cards = page.locator('.chat-file-card');
  await expect(cards).toHaveCount(2);
  await expect(cards.first().getByRole('button', { name: '下载文件' })).toBeVisible();
  for (const card of await cards.all()) {
    const summary = card.locator('.chat-file-summary');
    await expect(summary).toHaveCSS('text-align', side === '右' ? 'end' : 'left');
    const details = (await summary.boundingBox())!;
    for (const button of await card.getByRole('button').all()) {
      const bounds = (await button.boundingBox())!;
      if (side === '右') expect(bounds.x + bounds.width).toBeLessThan(details.x);
      else expect(bounds.x).toBeGreaterThan(details.x + details.width);
    }
  }
  const first = (await page.locator('.chat-message').first().boundingBox())!;
  const last = (await page.locator('.chat-message').last().boundingBox())!;
  await page.screenshot({ path: testInfo.outputPath('file-retry.png'), animations: 'disabled',
    clip: { x: first.x, y: first.y, width: first.width, height: last.y + last.height - first.y } });
  expect(requests.get('first.bin')).toBe(1);
  expect(requests.get('second.bin')).toBe(1);
  await page.locator('.chat-message').getByRole('button', { name: '重试', exact: true }).click();
  await expect(page.locator('.chat-file-card').filter({ hasText: 'second.bin' }).getByRole('button', { name: '下载文件' })).toBeVisible();
  expect(requests.get('first.bin')).toBe(1);
  expect(requests.get('second.bin')).toBe(2);
});

test('两份文件占满上传名额时，停滞的文件释放名额且只允许手动重试', async ({ page }, testInfo) => {
  await mockChatShell(page);
  let expire!: () => void;
  let finish!: () => void;
  const stalled = new Promise<void>(resolve => { expire = resolve; });
  const slow = new Promise<void>(resolve => { finish = resolve; });
  const uploads: string[] = [];
  await page.route('**/api/groups**', async route => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (pathname.endsWith(groupId)) return route.fulfill({ json: group });
    if (pathname.endsWith('/messages')) return route.fulfill({ json: { messages: [], hasMore: false } });
    if (pathname.includes('/files/transfers')) return mockFileDeclaration(route);
    if (!pathname.endsWith('/files') || request.method() !== 'POST') return route.fulfill({ status: 404 });
    const headers = request.headers();
    const name = Buffer.from(headers['x-file-name'], 'base64url').toString('utf8');
    const first = !uploads.includes(name);
    uploads.push(name);
    if (name === 'stalled.bin' && first) {
      await stalled;
      return route.fulfill({ status: 504, json: { detail: '文件上传长时间没有进展，请检查网络后重试。' } });
    }
    if (name === 'slow.bin') await slow;
    return route.fulfill({ status: 201, json: fileMessage(headers['x-file-message'], headers['x-upload-id'], name) });
  });
  await mockTransferPresences(page);
  await page.goto('/');
  const names = ['stalled.bin', 'slow.bin', 'next.bin'];
  await page.locator('input[type=file]').setInputFiles(names.map(name =>
    ({ name, mimeType: 'application/octet-stream', buffer: Buffer.from([1, 2, 3]) })));
  await page.getByRole('button', { name: '发送消息' }).click();
  try {
    await expect.poll(() => uploads.length).toBe(2);
    expect(uploads).toEqual(expect.arrayContaining(names.slice(0, 2)));
    expire();
    const failed = page.locator('.chat-message').filter({ hasText: 'stalled.bin' });
    await expect(failed.getByRole('alert')).toContainText('没有进展');
    await expect(page.locator('.chat-file-card').filter({ hasText: 'next.bin' }).getByRole('button', { name: '下载文件' })).toBeVisible();
    expect(uploads).toHaveLength(3);
    await failed.screenshot({ path: testInfo.outputPath('upload-stalled.png') });
    await failed.getByRole('button', { name: '重试', exact: true }).click();
    await expect(failed.getByRole('button', { name: '下载文件' })).toBeVisible();
    expect(uploads.slice(2)).toEqual(['next.bin', 'stalled.bin']);
  } finally { expire(); finish(); }
  await expect(page.locator('.chat-file-card').getByRole('button', { name: '下载文件' })).toHaveCount(3);
});

test('慢速录像先展示封面，同次配文独立发送并在两个客户端排在录像之后', async ({ page, context }) => {
  const peer = await context.newPage();
  const messages: ChatMessage[] = [];
  const video = readFileSync(new URL('./fixtures/chat-clip.webm', import.meta.url));
  let thumbnail: string | undefined;
  let previewRequests = 0;
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  await page.addInitScript(() => {
    const stream = File.prototype.stream;
    File.prototype.stream = function () {
      if (this.name !== '录像.webm') return stream.call(this);
      const split = Math.ceil(this.size / 2);
      const file = this;
      return new ReadableStream<Uint8Array<ArrayBuffer>>({ async start(controller) {
        controller.enqueue(new Uint8Array(await file.slice(0, split).arrayBuffer()));
        await new Promise<void>(resolve => window.addEventListener('resume-test-upload', () => resolve(), { once: true }));
        controller.enqueue(new Uint8Array(await file.slice(split).arrayBuffer()));
        controller.close();
      } });
    };
    // Playwright 截获请求时不消耗流。让测试传输层读完小样本，再交给模拟服务端。
    const originalFetch = window.fetch;
    window.fetch = async (input, init) => {
      if (String(input).endsWith('/files') && init?.method === 'POST' && init.body instanceof ReadableStream) {
        return originalFetch(input, { ...init, body: await new Response(init.body).blob() });
      }
      return originalFetch(input, init);
    };
  });
  for (const tab of [page, peer]) {
    await tab.route(url => url.pathname.startsWith('/api/'), route => route.fulfill({ status: 503, json: { detail: '未模拟接口' } }));
    await tab.route('**/api/presence/heartbeat', route => route.fulfill({ status: 204 }));
    await tab.route('**/api/rtc/room-occupancies', route => route.fulfill({ json: [] }));
    await mockChatShell(tab);
    if (tab === peer) await tab.route('**/api/auth/me', route => route.fulfill({ json: { ...user, id: 'peer', nickname: '成员' } }));
    await tab.route('**/api/groups**', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === '/api/groups') return route.fulfill({ json: [group] });
      if (url.pathname.endsWith('/presences')) return route.fulfill({ json: [] });
      if (url.pathname.endsWith('/presence-changes')) return new Promise<void>(() => {});
      if (url.pathname.endsWith(groupId)) return route.fulfill({ json: group });
      if (url.pathname.endsWith('/messages') && request.method() === 'GET') {
        const cursor = messages.findIndex(message => message.id === url.searchParams.get('afterMessageId'));
        return route.fulfill({ json: { messages: messages.slice(cursor + 1), hasMore: false } });
      }
      if (url.pathname.includes('/files/transfers/')) {
        const id = url.pathname.split('/').at(-1)!;
        thumbnail = request.postDataJSON().thumbnail;
        const message = fileMessage(id, id, '录像.webm');
        message.attachment!.byteSize = video.length;
        message.createdAt = new Date().toISOString();
        message.attachment!.transferStatus = 'PENDING';
        messages.push(message);
        return route.fulfill({ json: message });
      }
      if (url.pathname.endsWith('/files/transfers')) return route.fulfill({ json: messages.slice(0, 1) });
      if (url.pathname.endsWith('/thumbnail')) return thumbnail
        ? route.fulfill({ contentType: 'image/jpeg', body: Buffer.from(thumbnail, 'base64') }) : route.fulfill({ status: 204 });
      if (request.method() === 'GET' && url.pathname.endsWith('/files/' + messages[0]?.id)) {
        previewRequests++;
        return route.fulfill({ contentType: 'video/webm', body: video });
      }
      if (url.pathname.endsWith('/files') && request.method() === 'POST') {
        expect(request.headers()['x-optimize-video']).toBeUndefined();
        await gate;
        delete messages[0].attachment!.transferStatus;
        return route.fulfill({ json: messages[0] });
      }
      if (url.pathname.endsWith('/messages') && request.method() === 'POST') {
        const form = await new Response(new Uint8Array(request.postDataBuffer()!), {
          headers: { 'Content-Type': request.headers()['content-type']! },
        }).formData();
        const message = { ...chatMessage(messages.length), id: String(form.get('messageId')),
          createdAt: new Date().toISOString(), content: String(form.get('content') ?? '') };
        messages.push(message);
        return route.fulfill({ json: message });
      }
      return route.fulfill({ status: 404 });
    });
    await tab.goto('/');
  }
  try {
    await page.locator('input[type=file]').setInputFiles({ name: '录像.webm', mimeType: 'video/webm', buffer: video });
    await expect(page.locator('.composer-attachment canvas')).toBeVisible();
    await expect(page.locator('.composer-attachment').getByLabel('发送原文件')).toHaveCount(0);
    await page.getByLabel('消息内容').fill('同批录像的配文');
    await page.locator('.composer').screenshot({ path: test.info().outputPath('video-send.png') });
    await page.getByRole('button', { name: '发送消息' }).click();
    await expect(peer.getByText('文件上传中…')).toBeVisible();
    await expect(peer.locator('.chat-inline-media img')).toBeVisible();
    for (const tab of [page, peer]) {
      await expect(tab.locator('.chat-message').nth(1).locator('.chat-message-content')).toHaveText('同批录像的配文');
    }
    await expect(page.locator('.chat-transfer-media').getByText('50%', { exact: true })).toBeVisible();
    await expect(page.locator('.chat-media-transfer-footer')).not.toContainText('%');
    await expect(page.getByRole('button', { name: '取消发送' })).toBeVisible();
    await expect(page.getByRole('progressbar', { name: '文件上传进度' })).toHaveAttribute('value', '50');
    await page.evaluate(() => window.dispatchEvent(new Event('resume-test-upload')));
    await expect(page.getByText('正在完成发送…')).toBeVisible();
    await expect(page.getByRole('progressbar', { name: '正在完成发送…' })).not.toHaveAttribute('value');
    const pending = peer.locator('.chat-transfer-media');
    await expect(pending.getByRole('button')).toHaveCount(0);
    for (const client of [page, peer]) {
      const frame = client.locator('.chat-transfer-media .chat-inline-media');
      const footer = await frame.locator('.chat-media-transfer-footer').boundingBox();
      const track = await frame.locator('.chat-media-progress').boundingBox();
      const bounds = await frame.boundingBox();
      expect(footer!.x).toBeGreaterThanOrEqual(bounds!.x);
      expect(footer!.y).toBeGreaterThan(bounds!.y);
      expect(Math.abs(footer!.y + footer!.height - track!.y)).toBeLessThan(0.1);
      expect(Math.abs(track!.y + track!.height - bounds!.y - bounds!.height)).toBeLessThan(0.1);
    }
    await page.getByLabel('消息内容').fill('后发文字');
    await page.getByLabel('消息内容').press('Enter');
    await expect(peer.locator('.chat-message').last()).toContainText('后发文字');
    for (const tab of [page, peer]) await expect(tab.locator('.chat-message').first().locator('.chat-inline-media')).toHaveAttribute('aria-label', '录像.webm');
    const card = page.locator('.chat-inline-media').first();
    await expect.poll(() => card.evaluate(frame => {
      const canvas = frame.querySelector('canvas');
      return canvas ? Math.abs(frame.clientWidth - canvas.clientWidth) : Infinity;
    })).toBeLessThan(2);
    await card.screenshot({ path: test.info().outputPath('video-card.png') });
    await page.locator('.chat-panel').screenshot({ path: test.info().outputPath('background-upload.png') });
    finish();
    for (const tab of [page, peer]) {
      await expect(tab.locator('.chat-message').first().getByRole('button', { name: '播放视频' })).toBeVisible();
      await expect(tab.locator('.chat-message')).toHaveCount(3);
    }
    expect(previewRequests).toBe(0);
    // 第一遍只交付一半原片，检查真实字节进度，并让第二遍正常播放。
    await peer.evaluate(id => {
      const original = window.fetch;
      window.fetch = async (input, init) => {
        const result = await original(input, init);
        if (!String(input).endsWith('/files/' + id)) return result;
        window.fetch = original;
        const bytes = new Uint8Array(await result.arrayBuffer());
        return new Response(new ReadableStream({ start(controller) {
          controller.enqueue(bytes.subarray(0, Math.ceil(bytes.length / 2)));
          init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), { once: true });
        } }), { headers: result.headers });
      };
    }, messages[0].id);
    await peer.getByRole('button', { name: '播放视频' }).click();
    await expect.poll(() => previewRequests).toBe(1);
    await expect(peer.getByRole('progressbar', { name: '媒体加载进度' })).toHaveAttribute('value', '50');
    await peer.locator('.chat-inline-media').screenshot({ path: test.info().outputPath('video-loading.png') });
    await peer.getByLabel('消息内容').fill('视频加载时继续输入');
    await peer.getByRole('button', { name: '取消加载视频' }).click();
    await expect(peer.getByRole('button', { name: '播放视频' })).toBeVisible();
    await peer.getByRole('button', { name: '播放视频' }).click();
    await expect(peer.getByRole('dialog', { name: '录像.webm' })).toBeVisible();
    await peer.keyboard.press('Escape');
    await expect(peer.getByRole('dialog', { name: '录像.webm' })).toHaveCount(0);
    const requestsBeforeReopen = previewRequests;
    await peer.getByRole('button', { name: '播放视频' }).click();
    const reopened = peer.getByRole('dialog', { name: '录像.webm' });
    await expect(reopened).toBeVisible();
    const player = reopened.locator('video');
    await expect.poll(() => player.evaluate((video: HTMLVideoElement) => video.videoWidth)).toBeGreaterThan(0);
    await player.evaluate((video: HTMLVideoElement) => { video.currentTime = video.duration / 2; });
    await expect.poll(() => player.evaluate((video: HTMLVideoElement) => video.readyState)).toBeGreaterThanOrEqual(2);
    expect(previewRequests).toBe(requestsBeforeReopen);
  } finally { finish(); await peer.close(); }
});

async function mockChatVideo(page: Page, clip: Buffer, respond: (route: Route, path: string) => Promise<void> | void) {
  await mockChatShell(page);
  const message = fileMessage('clip-message', 'clip', '短片.webm');
  message.attachment!.byteSize = clip.length;
  await page.route('**/api/groups**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (url.pathname === '/api/groups/' + groupId) return route.fulfill({ json: group });
    if (url.pathname.endsWith('/presences')) return route.fulfill({ json: [] });
    if (url.pathname.endsWith('/presence-changes')) return new Promise<void>(() => {});
    if (url.pathname.endsWith('/messages')) return route.fulfill({ json: { messages: url.searchParams.has('afterMessageId') ? [] : [message], hasMore: false } });
    if (url.pathname.endsWith('/thumbnail')) return route.fulfill({ status: 204 });
    return respond(route, url.pathname);
  });
}

test('桌面视频启动停滞只重连一次，仍失败可下载原文件或重试播放', async ({ page }) => {
  const clip = readFileSync(new URL('./fixtures/chat-clip.webm', import.meta.url));
  let attempts = 0, conversions = 0;
  await mockChatVideo(page, clip, (route, path) => {
    if (path.endsWith('/preview')) conversions++;
    if (path.endsWith('/files/clip/media')) {
      // 前两次不返回响应头，只有用户手动重试时才恢复传输。
      if (++attempts <= 2) return;
      return route.fulfill({ contentType: 'video/webm', body: clip });
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto('/');
  const open = page.getByRole('button', { name: '预览 短片.webm' });
  await expect(open).toBeVisible();
  await page.evaluate(() => {
    Object.assign(window, { lycanDesktop: {
      downloadChatFile: async (_id: string, path: string, name: string) => {
        document.body.dataset.downloaded = path + '|' + name;
        return 'saved';
      },
    } });
  });
  await page.setViewportSize({ width: 960, height: 600 });
  await open.click();
  const viewer = page.getByRole('dialog', { name: '短片.webm' });
  await expect.poll(() => attempts).toBe(2);
  await expect(viewer).toBeHidden();
  await expect(viewer.getByRole('alert')).toContainText('视频加载中断');
  expect(attempts).toBe(2);
  expect(conversions).toBe(0);
  await viewer.screenshot({ path: test.info().outputPath('video-retry.png') });
  await viewer.getByRole('button', { name: '下载原文件' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-downloaded', '/api/groups/' + groupId + '/files/clip|短片.webm');
  await viewer.getByRole('button', { name: '重试', exact: true }).click();
  await expect.poll(() => viewer.locator('video').evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(3);
  expect(attempts).toBe(3);
  await page.keyboard.press('Escape');
  await expect(viewer).toBeHidden();
});

test('旧视频缓存无法播放且兼容转换失败时，重试取回可播放的原片', async ({ page }) => {
  const clip = readFileSync(new URL('./fixtures/chat-clip.webm', import.meta.url));
  let downloads = 0, conversions = 0, finish = false;
  await mockChatVideo(page, clip, (route, path) => {
    if (path.endsWith('/preview')) {
      if (route.request().method() === 'POST') conversions++;
      return route.fulfill({ json: { status: conversions === 0 ? 'absent' : finish ? 'failed' : 'processing', message: finish ? '视频转换未能完成。' : null } });
    }
    if (path.endsWith('/files/clip')) {
      downloads++;
      return route.fulfill({ contentType: 'video/webm', body: clip });
    }
    return route.fulfill({ status: 404 });
  });
  await mockTransferPresences(page);
  await page.goto('/');
  const open = page.getByRole('button', { name: '预览 短片.webm' });
  await expect(open).toBeVisible();
  await page.evaluate(async ({ groupId, userId, size }) => {
    const modulePath = '/src/cache/localCache.ts';
    const { createAccountCache } = await import(modulePath);
    const cache = createAccountCache(userId);
    cache.allowGroups([groupId]);
    await cache.write('video', groupId, new Blob([new Uint8Array(size)]), 'clip');
    cache.dispose();
  }, { groupId, userId: user.id, size: clip.length });
  await page.setViewportSize({ width: 960, height: 600 });
  await open.click();
  const viewer = page.getByRole('dialog', { name: '短片.webm' });
  const convert = viewer.getByRole('button', { name: '转码播放' });
  await expect(convert).toBeVisible();
  expect(conversions).toBe(0);
  await viewer.screenshot({ path: test.info().outputPath('video-offer.png') });
  await convert.click();
  await expect(viewer.getByText('正在生成兼容版…')).toBeVisible();
  await viewer.screenshot({ path: test.info().outputPath('video-processing.png') });
  finish = true;
  await expect(viewer.getByRole('button', { name: '重试转码' })).toBeVisible();
  const retry = viewer.getByRole('button', { name: '重试原片', exact: true });
  await expect(retry).toBeVisible();
  expect(downloads).toBe(0);
  await retry.click();
  await expect.poll(() => downloads).toBe(1);
  const player = page.getByRole('dialog', { name: '短片.webm' }).locator('video');
  await expect.poll(() => player.evaluate((v: HTMLVideoElement) => v.videoWidth)).toBeGreaterThan(0);
  await page.keyboard.press('Escape');
  await open.click();
  await expect.poll(() => player.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2);
  expect([downloads, conversions]).toEqual([1, 1]);
});

test('粘贴截图遇到空图时保留草稿，重新粘贴有效图片后可以直接发送', async ({ page }, testInfo) => {
  await mockChatShell(page);
  const empty = fileMessage('A01', 'empty-image', 'image.png');
  empty.attachment!.byteSize = 0;
  const fileRequests: string[] = [];
  const sent: string[] = [];
  await page.route('**/api/groups**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (url.pathname.endsWith(groupId)) return route.fulfill({ json: group });
    if (url.pathname.endsWith('/presences')) return route.fulfill({ json: [] });
    if (url.pathname.endsWith('/presence-changes')) return new Promise<void>(() => {});
    if (url.pathname.includes('/files')) fileRequests.push(url.pathname);
    if (!url.pathname.endsWith('/messages')) return route.fulfill({ status: 404 });
    if (request.method() === 'GET') return route.fulfill({ json: {
      messages: url.searchParams.has('afterMessageId') ? [] : [empty], hasMore: false,
    } });
    const form = await new Response(new Uint8Array(request.postDataBuffer()!), {
      headers: { 'Content-Type': request.headers()['content-type'] },
    }).formData();
    const image = form.get('image') as File | null;
    if (image) expect(image.size).toBeGreaterThan(0);
    const content = String(form.get('content') ?? '');
    sent.push(image ? image.name : content);
    const message = image ? imageMessage(2, 'valid-image') : chatMessage(3);
    return route.fulfill({ status: 201, json: { ...message, id: form.get('messageId'), content } });
  });
  await page.goto('/');
  await expect(page.locator('.chat-file-card')).toContainText('0 B');
  const input = page.getByRole('textbox', { name: '消息内容', exact: true });
  const paste = (png: string) => input.evaluate((el, data) => {
    const clipboardData = new DataTransfer();
    const bytes = Uint8Array.from(atob(data), char => char.charCodeAt(0));
    clipboardData.items.add(new File([bytes], 'image.png', { type: 'image/png' }));
    el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
  }, png);
  await input.fill('刚才的截图');
  await paste('');
  await expect(page.locator('.composer [role="alert"]')).toContainText('没有图片数据');
  await expect(input).toHaveValue('刚才的截图');
  await expect(page.locator('.composer-attachments')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '发送消息' })).toBeEnabled();
  await page.locator('.composer').screenshot({ path: testInfo.outputPath('empty-screenshot.png') });
  await paste('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=');
  await expect(page.locator('.composer [role="alert"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '发送消息' })).toBeEnabled();
  await input.press('Enter');
  await expect.poll(() => sent).toEqual(['image.png', '刚才的截图']);
  expect(fileRequests).toEqual([]);
});

test('混合拖入按原顺序逐项压缩图片并原样发送其他文件', async ({ page }) => {
  await mockChatShell(page);
  const order: string[] = [];
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  await page.route('**/api/groups**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (url.pathname === `/api/groups/${groupId}`) return route.fulfill({ json: group });
    if (url.pathname.endsWith('/presences')) return route.fulfill({ json: [] });
    if (url.pathname.endsWith('/presence-changes')) return new Promise<void>(() => {});
    if (url.pathname === `/api/groups/${groupId}/messages` && request.method() === 'GET') {
      return route.fulfill({ json: { messages: [], hasMore: false } });
    }
    if (url.pathname.includes('/files/transfers')) {
      if (request.method() === 'POST') order.push(Buffer.from(request.postDataJSON().encodedName, 'base64url').toString('utf8'));
      return mockFileDeclaration(route);
    }
    if (url.pathname === `/api/groups/${groupId}/messages` && request.method() === 'POST') {
      const form = await new Response(new Uint8Array(request.postDataBuffer()!), {
        headers: { 'Content-Type': request.headers()['content-type']! },
      }).formData();
      const id = String(form.get('messageId'));
      if (!form.has('image')) {
        order.push('caption');
        return route.fulfill({ status: 201, json: { ...chatMessage(3), id, content: String(form.get('content') ?? '') } });
      }
      order.push('image');
      const message: ChatMessage = { ...chatMessage(1), id, type: 'IMAGE', content: String(form.get('content') ?? ''),
        attachment: { id: 'image-attachment', contentType: 'image/png', width: 1, height: 1, byteSize: png.length } };
      return route.fulfill({ status: 201, json: message });
    }
    if (url.pathname === `/api/groups/${groupId}/files` && request.method() === 'POST') {
      const headers = await request.allHeaders();
      const name = Buffer.from(headers['x-file-name'], 'base64url').toString('utf8');
      return route.fulfill({ status: 201, json: fileMessage(headers['x-file-message'], 'file-attachment', name) });
    }
    return route.fulfill({ status: 404 });
  });

  await page.goto('/');
  await page.locator('.chat-panel').evaluate((panel, encodedPng) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([Uint8Array.from(atob(encodedPng), (character) => character.charCodeAt(0))],
      'first.png', { type: 'image/png' }));
    transfer.items.add(new File([new Uint8Array([4, 5, 6])], 'second.bin', { type: 'application/x-test' }));
    panel.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: transfer }));
  }, png.toString('base64'));
  await expect(page.locator('.composer-attachment')).toHaveCount(2);
  await expect(page.locator('.app-content')).not.toHaveAttribute('inert');
  await page.getByLabel('消息内容').fill('说明');
  await page.getByRole('button', { name: '发送消息' }).click();
  await expect(page.locator('.chat-file-card').filter({ hasText: 'second.bin' })).toHaveCount(1);
  await expect.poll(() => order).toEqual(['image', 'second.bin', 'caption']);
  await expect(page.locator('.chat-message').last().locator('.chat-message-content')).toHaveText('说明');
});

test('文件和文字丢失回执后，联网只同步原消息，不再上传或发送', async ({ page }, testInfo) => {
  await mockChatShell(page);
  // 路由拦截不会消费上传流，先读完再模拟服务器已收到文件但回执丢失。
  await page.addInitScript(() => {
    const request = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      if (init?.body instanceof ReadableStream && String(input).endsWith('/files')) {
        return request(input, { ...init, body: await new Response(init.body).arrayBuffer() });
      }
      return request(input, init);
    };
  });
  let restored = false;
  const posts: ChatMessage[] = [];
  await page.route('**/api/groups**', async route => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    if (pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (pathname.endsWith(groupId)) return route.fulfill({ json: group });
    if (pathname.endsWith('/files/transfers')) {
      return route.fulfill({ json: restored ? posts.filter(post => post.type === 'FILE') : [] });
    }
    if (pathname.includes('/files/transfers/')) return mockFileDeclaration(route);
    if (pathname.endsWith('/files')) {
      expect(request.postDataBuffer()).toEqual(Buffer.from([1, 2, 3]));
      const id = request.headers()['x-file-message'];
      posts.push(fileMessage(id, 'attachment', 'notes.bin'));
      return route.fulfill({ status: 502, json: { detail: '连接中断' } });
    }
    if (pathname.endsWith('/messages') && request.method() === 'POST') {
      const id = request.postData()?.match(/name="messageId"\r?\n\r?\n([^\r\n]+)/u)?.[1];
      if (!id) throw new Error('文字请求缺少 messageId');
      posts.push({ ...chatMessage(2), id, content: '集合点见附件' });
      return route.abort('connectionreset');
    }
    if (pathname.endsWith('/messages')) {
      if (!restored && searchParams.has('wait')) return;
      const cursor = posts.findIndex(post => post.id === searchParams.get('afterMessageId'));
      return route.fulfill({ json: { messages: restored ? posts.slice(cursor + 1) : [], hasMore: false } });
    }
    return route.fulfill({ status: 404 });
  });
  await mockTransferPresences(page);
  await page.goto('/');
  await page.locator('input[type=file]').setInputFiles({
    name: 'notes.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([1, 2, 3]),
  });
  await expect(page.locator('.composer-attachment')).toHaveCount(1);
  await page.getByRole('button', { name: '发送消息' }).click();
  await expect(page.locator('.chat-file-card')).toBeVisible();
  await page.getByLabel('消息内容').fill('集合点见附件');
  await page.getByRole('button', { name: '发送消息' }).click();
  const rows = page.locator('.chat-message');
  await expect(rows.getByRole('alert')).toHaveText([
    '未收到文件发送确认，恢复连接后会自动同步。',
    '未收到消息发送确认，恢复连接后会自动同步。',
  ], { timeout: 4000 });
  await page.locator('.chat-panel').screenshot({ path: testInfo.outputPath('unconfirmed.png') });
  restored = true;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(rows.getByRole('alert')).toHaveCount(0, { timeout: 3000 });
  await expect(rows.getByRole('button', { name: '下载文件' })).toBeVisible();
  await expect(rows).toHaveCount(2);
  expect(posts).toHaveLength(2);
  expect(await rows.evaluateAll(items => items.map(row => row.getAttribute('data-message-id')).sort()))
    .toEqual(posts.map(post => post.id).sort());
  await page.locator('.chat-panel').screenshot({ path: testInfo.outputPath('confirmed.png') });
});

test('图片回执丢失后联网自动同步，不用点击重试或重新上传', async ({ page }, testInfo) => {
  await mockChatShell(page);
  let restored = false;
  let uploads = 0;
  let sent: ChatMessage | undefined;
  let original: Buffer | undefined;
  await page.route('**/api/groups**', async route => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    if (pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (pathname.endsWith(groupId)) return route.fulfill({ json: group });
    if (pathname.endsWith('/messages') && request.method() === 'GET') {
      // 原连接的长轮询尚未超时，只有恢复网络后的新请求能拿到回执。
      if (searchParams.has('wait') && !restored) return;
      const messages = restored && sent && !searchParams.has('afterMessageId') ? [sent] : [];
      return route.fulfill({ json: { messages, hasMore: false } });
    }
    if (pathname.endsWith('/messages') && request.method() === 'POST') {
      uploads++;
      const form = await new Response(new Uint8Array(request.postDataBuffer()!), {
        headers: { 'Content-Type': request.headers()['content-type']! },
      }).formData();
      original = Buffer.from(await (form.get('image') as File).arrayBuffer());
      sent = { ...imageMessage(1, 'original', 640, 180), id: String(form.get('messageId')) };
      return route.abort('connectionreset');
    }
    if (original && pathname.includes('/attachments/original')) return route.fulfill({ body: original, contentType: 'image/png' });
    return route.fulfill({ status: 404 });
  });
  await mockTransferPresences(page);
  await page.goto('/');
  await dropChatImages(page, 1);
  await page.getByRole('button', { name: '发送消息' }).click();
  const row = page.locator('.chat-message');
  await expect(row.getByRole('alert')).toHaveText('未收到图片发送确认，恢复连接后会自动同步。', { timeout: 4000 });
  await row.screenshot({ path: testInfo.outputPath('image-unconfirmed.png') });
  restored = true;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(row.getByRole('button', { name: '重试上传' })).toHaveCount(0, { timeout: 3000 });
  await expect(row).toHaveCount(1);
  await expect(row).toHaveAttribute('data-message-id', sent!.id);
  await expect(row.getByRole('button', { name: '查看图片' })).toBeVisible();
  await row.screenshot({ path: testInfo.outputPath('image-confirmed.png') });
  expect(uploads).toBe(1);
});

test('图片响应丢失后重试沿用消息 ID，界面只显示一条', async ({ page }) => {
  await mockChatShell(page);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const requestIds: string[] = [];
  await page.route('**/api/groups**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (url.pathname === `/api/groups/${groupId}`) return route.fulfill({ json: group });
    if (url.pathname === `/api/groups/${groupId}/messages` && request.method() === 'GET') {
      return route.fulfill({ json: { messages: [], hasMore: false } });
    }
    if (url.pathname === `/api/groups/${groupId}/messages` && request.method() === 'POST') {
      const messageId = request.postData()?.match(/name="messageId"\r?\n\r?\n([^\r\n]+)/u)?.[1];
      if (!messageId) throw new Error('图片请求缺少 messageId');
      requestIds.push(messageId);
      if (requestIds.length === 1) {
        return route.fulfill({ status: 503, json: { code: 'UNKNOWN_ERROR', detail: '响应丢失' } });
      }
      const message: ChatMessage = { ...imageMessage(1, 'image-attachment'), id: messageId, content: '说明' };
      return route.fulfill({ status: 201, json: message });
    }
    return route.fulfill({ status: 404 });
  });

  await mockTransferPresences(page);
  await page.goto('/');
  await page.getByLabel('消息内容').fill('说明');
  await page.locator('.chat-panel').evaluate((panel, encodedPng) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([Uint8Array.from(atob(encodedPng), (character) => character.charCodeAt(0))],
      'screen.png', { type: 'image/png' }));
    panel.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: transfer }));
  }, png.toString('base64'));
  await expect(page.locator('.composer-attachment')).toHaveCount(1);
  await page.getByRole('button', { name: '发送消息' }).click();
  await expect(page.getByRole('alert')).toHaveText('响应丢失');
  await page.locator('.chat-message').getByRole('button', { name: '重试上传', exact: true }).click();
  await expect.poll(() => requestIds).toHaveLength(2);
  expect(requestIds[1]).toBe(requestIds[0]);
  await expect(page.locator(`[data-message-id="${requestIds[0]}"]`)).toHaveCount(1);
  await expect(page.locator('.chat-message')).toHaveCount(1);
});

test('取消文件发送后可重试且不会重复创建成功消息', async ({ page }, testInfo) => {
  await mockChatShell(page);
  let uploadRequests = 0;
  let releaseUpload!: () => void;
  let finishUpload!: () => void;
  const uploadGate = new Promise<void>((resolve) => { releaseUpload = resolve; });
  const uploadFinished = new Promise<void>((resolve) => { finishUpload = resolve; });
  await page.route('**/api/groups**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (url.pathname === `/api/groups/${groupId}`) return route.fulfill({ json: group });
    if (url.pathname === `/api/groups/${groupId}/messages` && request.method() === 'GET') {
      return route.fulfill({ json: { messages: [], hasMore: false } });
    }
    if (url.pathname.includes('/files/transfers')) return mockFileDeclaration(route);
    if (url.pathname === `/api/groups/${groupId}/files` && request.method() === 'POST') {
      uploadRequests++;
      if (uploadRequests === 1) {
        await uploadGate;
        try { await route.fulfill({ status: 201, json: fileMessage('F-canceled', 'attachment', 'cancel.bin') }); }
        catch { /* The request is canceled by the composer. */ }
        finally { finishUpload(); }
        return;
      }
      return route.fulfill({ status: 201, json: fileMessage(request.headers()['x-file-message'], 'attachment', 'cancel.bin') });
    }
    return route.fulfill({ status: 404 });
  });

  await mockTransferPresences(page);
  await page.goto('/');
  await expect(page.getByText('还没有消息', { exact: true })).toBeVisible();
  await page.locator('input[type="file"]').setInputFiles({
    name: 'cancel.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([5, 6, 7]),
  });
  await page.getByRole('button', { name: '发送消息' }).click();
  await expect.poll(() => uploadRequests).toBe(1);
  const file = page.locator('.chat-file-card').filter({ hasText: 'cancel.bin' });
  await expect(file.getByRole('progressbar')).toBeVisible();
  await file.getByRole('button', { name: '取消发送' }).hover();
  await file.screenshot({ path: testInfo.outputPath('cancel-send.png') });
  await file.getByRole('button', { name: '取消发送' }).click();
  await expect(file.getByText('已取消发送')).toBeVisible();
  await file.screenshot({ path: testInfo.outputPath('send-cancelled.png') });
  await expect(file.getByRole('progressbar')).toHaveCount(0);
  releaseUpload();
  await uploadFinished;
  await page.locator('.chat-message').getByRole('button', { name: '重试', exact: true }).click();
  await expect(file.getByRole('button', { name: '下载文件' })).toBeVisible();
  expect(uploadRequests).toBe(2);
  await expect(page.locator('[data-message-id="F-canceled"]')).toHaveCount(0);
});

test('文件下载分块写入保存目标，不创建整文件 Blob', async ({ page }) => {
  await mockChatShell(page);
  let startCount = 0;
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const downloadBytes = [0, 4, 8, 255];
  await page.addInitScript(() => {
    const saved = { name: '', chunks: [] as number[][] };
    Object.defineProperty(window, '__savedChatFile', { value: saved });
    Object.defineProperty(window, 'showSaveFilePicker', { value: async ({ suggestedName }: { suggestedName: string }) => {
      saved.name = suggestedName;
      return { createWritable: async () => ({
        write: async (chunk: Uint8Array) => { saved.chunks.push([...chunk]); },
        close: async () => undefined,
        abort: async () => undefined,
      }) };
    } });
  });
  await page.route('**/api/groups**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (url.pathname === `/api/groups/${groupId}`) return route.fulfill({ json: group });
    if (url.pathname === `/api/groups/${groupId}/messages`) {
      if (route.request().method() === 'POST') return route.fulfill({ json: { ...chatMessage(2), content: '下载时发言' } });
      const message = fileMessage('F-download', 'download-id', '保存文件.dat');
      message.attachment!.byteSize = downloadBytes.length;
      return route.fulfill({ json: { messages: [message], hasMore: false } });
    }
    if (url.pathname === `/api/groups/${groupId}/files/download-id`) {
      startCount++;
      await gate;
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: Buffer.from(downloadBytes) });
    }
    return route.fulfill({ status: 404 });
  });

  await mockTransferPresences(page);
  await page.goto('/');
  const save = page.getByRole('button', { name: '下载文件' });
  await expect(save).toBeVisible();
  expect(startCount).toBe(0);
  await save.click();
  try {
    await expect.poll(() => startCount).toBe(1);
    await page.getByLabel('消息内容').fill('下载时发言');
    await page.getByLabel('消息内容').press('Enter');
    await expect(page.locator('.chat-message-content').filter({ hasText: '下载时发言' })).toBeVisible();
  } finally { finish(); }
  await expect(page.getByRole('button', { name: '下载文件' })).toBeVisible();
  const saved = await page.evaluate(() => (window as unknown as Window & {
    __savedChatFile: { name: string; chunks: number[][] };
  }).__savedChatFile);
  expect(saved.name).toBe('保存文件.dat');
  expect(saved.chunks.flat()).toEqual(downloadBytes);
});

test('切换群组后旧群上传继续，新群输入框可使用', async ({ page }) => {
  await mockChatShell(page);
  const otherGroup = { ...group, id: 'f45d69f7-ea7d-4a4f-b0bb-b17d91b78dc2', name: '第二群组' };
  let releaseUpload!: () => void;
  let finishUpload!: () => void;
  let uploadRequests = 0;
  let uploadAborted = false;
  const uploadGate = new Promise<void>((resolve) => { releaseUpload = resolve; });
  const uploadFinished = new Promise<void>((resolve) => { finishUpload = resolve; });
  page.on('requestfailed', (request) => {
    if (request.url().endsWith(`/api/groups/${groupId}/files`)) uploadAborted = true;
  });
  await page.route('**/api/groups**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [group, otherGroup] });
    if (url.pathname === `/api/groups/${groupId}`) return route.fulfill({ json: group });
    if (url.pathname === `/api/groups/${otherGroup.id}`) return route.fulfill({ json: otherGroup });
    if (url.pathname === `/api/groups/${groupId}/messages` || url.pathname === `/api/groups/${otherGroup.id}/messages`) {
      return route.fulfill({ json: { messages: url.pathname.includes(otherGroup.id) ? [chatMessage(1, 'B')] : [], hasMore: false } });
    }
    if (url.pathname.includes('/files/transfers')) return mockFileDeclaration(route);
    if (url.pathname === `/api/groups/${groupId}/files`) {
      uploadRequests++;
      await uploadGate;
      try { await route.fulfill({ status: 201, json: fileMessage('F-old', 'attachment', 'old.bin') }); }
      catch { /* The group change aborts this upload. */ }
      finally { finishUpload(); }
      return;
    }
    return route.fulfill({ status: 404 });
  });

  await mockTransferPresences(page);
  await page.goto('/');
  await page.locator('input[type="file"]').setInputFiles({
    name: 'old.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([1, 2]),
  });
  await page.getByRole('button', { name: '发送消息' }).click();
  await expect.poll(() => uploadRequests).toBe(1);
  await page.getByRole('button', { name: /第二群组，单击预览/ }).click();
  await expect(page.locator('[data-message-id="B01"]')).toHaveCount(1);
  await expect(page.getByLabel('消息内容')).toBeEnabled();
  releaseUpload();
  await uploadFinished;
  expect(uploadAborted).toBe(false);
  await expect(page.locator('.composer-attachment')).toHaveCount(0);
  await expect(page.locator('[data-message-id="F-old"]')).toHaveCount(0);
});

test('发送时确认失去群权限，切到剩余群，迟到的上传及重连不能恢复旧群', async ({ page }) => {
  await mockChatShell(page);
  const other = { ...group, id: 'f45d69f7-ea7d-4a4f-b0bb-b17d91b78dc2', name: '第二群组' };
  let revoked = false;
  let uploads = 0;
  let sends = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/groups**', async route => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === '/api/groups') return route.fulfill({ json: revoked ? [other] : [group, other] });
    if (pathname.endsWith(other.id)) return route.fulfill({ json: other });
    if (pathname.endsWith(groupId)) return route.fulfill({ json: group });
    if (pathname.includes('/files/transfers')) return mockFileDeclaration(route);
    if (pathname.endsWith('/files')) {
      uploads++;
      await gate;
      return route.fulfill({ status: 201, json: fileMessage('F-old', 'attachment', 'old.bin') });
    }
    if (pathname.endsWith('/messages') && request.method() === 'POST') {
      sends++;
      revoked = true;
      return route.fulfill({ status: 404, json: { code: 'GROUP_NOT_FOUND' } });
    }
    if (pathname.endsWith('/messages')) {
      const messages = pathname.includes(other.id) ? [chatMessage(1, 'B')] : [];
      return route.fulfill({ json: { messages, hasMore: false } });
    }
    return route.fulfill({ status: 404 });
  });
  await mockTransferPresences(page);
  await page.goto('/');
  const send = page.getByRole('button', { name: '发送消息' });
  await page.locator('.composer input[type=file]').setInputFiles({
    name: 'old.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([1, 2]),
  });
  await send.click();
  await expect.poll(() => uploads).toBe(1);
  await page.getByLabel('消息内容').fill('原群文字');
  await send.click();
  await expect(page.locator('[data-message-id="B01"]')).toBeVisible();
  release();
  const refreshed = page.waitForResponse(response => response.url().includes(other.id + '/messages'));
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await refreshed;
  await expect(page.getByRole('button', { name: /周末开黑，单击预览/ })).toHaveCount(0);
  await expect(page.getByLabel('消息内容')).toBeEnabled();
  await expect(page.locator('[data-message-id="F-old"]')).toHaveCount(0);
  expect([sends, uploads]).toEqual([1, 1]);
});

for (const side of ['左', '右']) test(`靠${side}时原位换文件保留配文和消息编号，操作栏不挤动正文`, async ({ page }, testInfo) => {
  if (side === '右') await page.addInitScript(() => localStorage.setItem('lycansync.own-messages-right.v1', 'true'));
  await page.setViewportSize({ width: 840, height: 720 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await mockChatShell(page);
  const source = { ...fileMessage('A02', 'old', '周末安排.txt', '这是第一版。'), editSequence: 2 };
  const fileName = '集合路线.txt';
  const updated = { ...fileMessage('A02', 'new', fileName, '北门见，路线在附件里。'),
    editSequence: 5, editedAt: '2026-09-14T12:03:00Z' };
  await page.route('**/api/groups**', async route => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (pathname.endsWith(groupId)) return route.fulfill({ json: group });
    if (pathname.endsWith('/messages')) return route.fulfill({ json: {
      messages: searchParams.has('afterMessageId') ? [] : [source], hasMore: false,
      replySupported: true, deletionCursor: 0, editCursor: 2 } });
    if (pathname.endsWith('/files')) {
      const headers = await route.request().allHeaders();
      expect(searchParams.get('editVersion')).toBe('2');
      expect(headers['x-file-message']).toBe(source.id);
      expect(Buffer.from(headers['x-file-name'], 'base64url').toString()).toBe(fileName);
      expect(Buffer.from(headers['x-message-content'], 'base64url').toString()).toBe(updated.content);
      return route.fulfill({ json: updated });
    }
    return route.fulfill({ status: 404 });
  });
  await mockTransferPresences(page);
  await page.goto('/');
  const row = page.locator('[data-message-id="A02"]');
  await row.hover();
  await row.locator('.chat-more-action').click();
  await row.getByRole('button', { name: '修改消息' }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: '替换', exact: true }).click();
  await (await chooser).setFiles({ name: fileName, mimeType: 'text/plain', buffer: Buffer.from('abc') });
  const input = page.getByLabel('消息内容');
  await expect(input).toHaveValue(source.content);
  await input.fill(updated.content);
  await page.getByRole('button', { name: '保存修改' }).click();
  await expect(row).toContainText(fileName);
  await expect(row).not.toContainText('周末安排.txt');
  await expect(row.locator('.chat-message-content')).toHaveText(updated.content);
  const before = await row.locator('.chat-message-content').boundingBox();
  // 文件横跨两列，不能让文件的宽度挤占短配文的空间。
  expect(await row.locator('.chat-message-content').evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return range.getClientRects().length;
  })).toBe(1);
  await row.hover();
  await expect(row.locator('.chat-more-action')).toHaveCSS('opacity', '1');
  expect(await row.locator('.chat-message-content').boundingBox()).toEqual(before);
  const mark = (await row.locator('.chat-edited').boundingBox())!;
  await row.locator('.chat-edited').hover();
  await expect(page.getByRole('tooltip')).toContainText('最后修改于');
  await expect(page.getByRole('tooltip')).toHaveCSS('transition-duration', '0s');
  if (side === '右') expect(mark.x + mark.width).toBeLessThanOrEqual(before!.x + 1);
  else expect(mark.x).toBeGreaterThanOrEqual(before!.x + before!.width - 1);
  await row.screenshot({ path: testInfo.outputPath(side === '右' ? 'file-right.png' : 'file-left.png'), animations: 'disabled' });
});
