import { expect, test, type Route } from '@playwright/test';
import { fileURLToPath } from 'node:url';

const groupId = '01b08c29-d1e5-4bca-987f-64946541e93b';
const userId = '2d983469-4442-44f5-b5a8-f3819f16a611';
const friendId = 'a1ae7096-049b-46ed-8e62-4f3dd0e7f80d';
const avatar = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function holdPresencePoll(route: Route) {
  const query = new URL(route.request().url()).searchParams;
  if (!query.has('serverInstanceId')) {
    return route.fulfill({ json: {
      serverInstanceId: 'e5965682-9948-41b0-b9cf-c12eeb927e53', version: 0, detailVersion: 0, changed: true,
    } });
  }
  return new Promise<void>(() => {});
}

const groupRoute = (url: URL) => url.pathname.startsWith('/api/groups') && url.pathname !== '/api/groups/creation';

test.beforeEach(async ({ page }) => {
  // 未提供模拟的业务请求明确失败，不能落到 Vite 的真实服务器代理。
  await page.route(url => url.pathname.startsWith('/api/'), (route) => route.fulfill({ status: 503, json: { detail: '未提供的测试接口' } }));
  await page.route('**/api/presence/heartbeat', (route) => route.fulfill({ status: 204 }));
  await page.route('**/api/rtc/room-occupancies', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/groups/creation', route => route.fulfill({ json: { unlimited: true, freeGroupSlots: 0, usedGroupSlots: 0 } }));
});

for (const touch of [false, true]) test.describe(touch ? '触屏' : '鼠标', () => {
  test.use(touch ? { hasTouch: true, viewport: { width: 390, height: 844 } } : {});

  test('预览不接管，点击加入直接按另一设备的语音版本切换，冲突后不自动重试', async ({ page }, testInfo) => {
    const account = { id: userId, nickname: '小狼', avatar: '', administrator: false };
    const group = { id: groupId, name: '周末联机', description: '今晚八点集合', avatar: '', role: 'MEMBER',
      membersCanInvite: true, memberCount: 2, createdAt: '2026-12-06T00:00:00Z', updatedAt: '2026-12-06T00:00:00Z',
      members: [{ userId, nickname: account.nickname, avatar: '', role: 'MEMBER' },
        { userId: friendId, nickname: '群友', avatar: '', role: 'OWNER' }] };
    const presence = { runId: null, privacyVersion: 1, canMigrate: false, status: 'ONLINE',
      invisible: false, showActivity: false, showLastOnline: false };
    const joins: { version: number; operationId: string; groupId: string }[] = [];
    await page.route('**/api/auth/options', route => route.fulfill({ json: { mode: 'invite', initialized: true, multiDevice: true } }));
    await page.route('**/api/auth/me', route => route.fulfill({ json: account }));
    await page.route('**/api/auth/session', route => route.fulfill({ json: account }));
    await page.route('**/api/presence/*', route => route.fulfill({ json: presence }));
    await page.route('**/api/groups', route => route.fulfill({ json: [group] }));
    await page.route(`**/api/groups/${groupId}`, route => route.fulfill({ json: group }));
    await page.route(`**/api/groups/${groupId}/presence-changes*`, holdPresencePoll);
    await page.route(`**/api/groups/${groupId}/messages**`, route => route.fulfill({ json: { messages: [], hasMore: false } }));
    await page.route('**/api/rtc/room-summary*', route => route.fulfill({ json: { participantCount: 1,
      participants: [{ participantIdentity: `user-${userId}:${friendId}`, displayName: '旧昵称' }] } }));
    await page.route('**/api/rtc/voice-session', route => route.fulfill({ json: { version: 7,
      state: 'ACTIVE', groupId, currentDevice: false, deviceName: '手机' } }));
    await page.route('**/api/rtc/voice-session/leave', route => route.fulfill({ status: 204 }));
    await page.route('**/api/rtc/token', route => {
      joins.push(route.request().postDataJSON());
      return route.fulfill({ status: 409 });
    });
    await page.goto('/');
    const join = page.getByRole('button', { name: '加入当前群组语音' });
    await expect(page.locator('.voice-preview-member strong')).toHaveText('小狼');
    await expect(join.getByText('加入', { exact: true })).toBeVisible({ visible: touch });
    if (touch) await expect(page.locator('.group-button').first()).toHaveAccessibleName(/点按预览/);
    expect(joins).toHaveLength(0);
    await page.screenshot({ path: testInfo.outputPath('voice-preview.png'), animations: 'disabled' });
    if (touch) await join.tap();
    else await join.click();
    await expect(page.getByText('语音状态已变化，请重新确认后再加入。')).toBeVisible();
    await expect(page.locator('.switch-confirm')).toHaveCount(0);
    expect(joins).toEqual([{ version: 7, operationId: expect.any(String), groupId }]);
  });
});

test('成员编辑保留他人改名，打开期间收权后不能保存', async ({ page }, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const account = { id: userId, nickname: '群成员', avatar: '', administrator: false };
  const group = { id: groupId, name: '周末联机', description: '晚上见', avatar, role: 'MEMBER', membersCanInvite: false,
    membersCanEditProfile: true, memberCount: 1, members: [{ userId, nickname: account.nickname, avatar: '', role: 'MEMBER' }],
    createdAt: '2026-12-06T00:00:00Z', updatedAt: '2026-12-06T00:00:00Z' };
  const saves: unknown[] = [];
  let notify: Route | undefined;
  await page.route('**/api/auth/options', route => route.fulfill({ json: { mode: 'invite', initialized: true } }));
  await page.route('**/api/auth/me', route => route.fulfill({ json: account }));
  await page.route('**/api/groups', route => route.fulfill({ json: [group] }));
  await page.route(`**/api/groups/${groupId}`, route => {
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON();
      saves.push(body);
      Object.assign(group, body);
    }
    return route.fulfill({ json: group });
  });
  await page.route(`**/api/groups/${groupId}/messages**`, route => route.fulfill({ json: { messages: [], hasMore: false } }));
  await page.route(`**/api/groups/${groupId}/presences`, route => route.fulfill({ json: [{ userId, status: 'ONLINE' }] }));
  await page.route(`**/api/groups/${groupId}/presence-changes*`, route => { notify = route; });
  await page.route('**/api/rtc/room-summary*', route => route.fulfill({ json: { participantCount: 0, participants: [] } }));
  async function publish(version: number) {
    await expect.poll(() => !!notify).toBe(true);
    const pending = notify!;
    notify = undefined;
    group.updatedAt = `2026-12-06T00:00:0${version}Z`;
    await pending.fulfill({ json: { serverInstanceId: groupId, version, detailVersion: version, changed: true } });
  }
  await page.goto('/');
  const menu = page.getByRole('button', { name: '群组菜单' });
  const edit = page.getByRole('button', { name: '编辑资料', exact: true });
  const dialog = page.getByRole('dialog', { name: '编辑资料' });
  await menu.click();
  const actions = page.locator('.group-menu-options button');
  await expect(actions).toHaveText(['邀请成员', '编辑资料', '群组设置']);
  await expect(actions.first()).toBeDisabled();
  await expect(actions.first()).toHaveAttribute('title', '群主已关闭');
  await expect(edit).not.toHaveAttribute('title');
  const menuWidth = () => page.locator('.group-menu-options').evaluate(el => el.getBoundingClientRect().width);
  const width = await menuWidth();
  await page.locator('.group-menu-options').screenshot({ path: testInfo.outputPath('member-invite-disabled.png'), animations: 'disabled' });
  await edit.click();
  await dialog.screenshot({ path: testInfo.outputPath('edit-profile.png'), animations: 'disabled' });
  await dialog.getByLabel('群组描述（可选）').fill('');
  group.name = '另一端的新群名';
  await publish(1);
  await expect(page.locator('.group-menu-trigger h1')).toHaveText(group.name);
  await expect(dialog.getByLabel('群组名称')).toHaveValue('周末联机');
  await dialog.getByRole('button', { name: '移除群头像' }).click();
  await dialog.getByRole('button', { name: '保存修改' }).click();
  await expect(dialog).toHaveCount(0);
  expect(saves).toEqual([{ description: '', avatar: '' }]);
  await menu.click();
  await edit.click();
  await dialog.getByLabel('群组名称').fill('我的草稿');
  group.membersCanEditProfile = false;
  await publish(2);
  await expect(dialog.getByRole('button', { name: '保存修改' })).toBeDisabled();
  await expect(dialog.getByText('群主已关闭成员编辑权限，无法保存群组资料。')).toBeVisible();
  await expect(dialog.getByLabel('群组名称')).toHaveValue('我的草稿');
  await dialog.screenshot({ path: testInfo.outputPath('permission-revoked.png'), animations: 'disabled' });
  await dialog.getByRole('button', { name: '取消' }).click();
  await menu.click();
  await expect(actions).toHaveText(['邀请成员', '编辑资料', '群组设置']);
  await expect(actions.nth(1)).toHaveAttribute('title', '群主已关闭');
  expect(await menuWidth()).toBe(width);
  await expect(actions.nth(1)).toBeDisabled();
  await page.locator('.group-menu-options').screenshot({ path: testInfo.outputPath('member-no-permissions.png'), animations: 'disabled' });
  await page.getByRole('button', { name: '群组设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '群组设置' });
  await expect(settings.getByRole('button', { name: '退出群聊' })).toBeVisible();
  await expect(settings.getByText(/解散群聊|转让群主/)).toHaveCount(0);
  await expect(settings.getByText('仅群主可修改')).toBeVisible();
  const editPolicy = settings.getByLabel('编辑群组资料');
  await expect(editPolicy).toBeDisabled();
  await expect(editPolicy).not.toBeChecked();
  group.membersCanEditProfile = true;
  await publish(3);
  await expect(editPolicy).toBeChecked();
  await expect(editPolicy).toBeDisabled();
  await settings.getByRole('button', { name: '关闭' }).click();
  await menu.click();
  await expect(edit).toBeEnabled();
  Object.assign(group, { suspendedAt: group.updatedAt });
  await publish(4);
  await expect(actions).toHaveText(['邀请成员', '编辑资料', '群组设置']);
  await expect(actions.first()).toHaveAttribute('title', '群组已停用');
  await expect(actions.nth(1)).toHaveAttribute('title', '群组已停用');
  expect(await menuWidth()).toBe(width);
  await expect(actions.nth(1)).toBeDisabled();
  expect(saves).toHaveLength(1);
});

test('普通成员可复制入群链接，收件人确认后才加入本服群组', async ({ page }, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const account = { id: userId, nickname: '群成员', avatar: '', administrator: false };
  const invitedGroup = { id: groupId, name: '周末联机', description: '', avatar: '', role: 'MEMBER',
    membersCanInvite: true, memberCount: 2, members: [], createdAt: '2026-12-06T00:00:00Z', updatedAt: '2026-12-06T00:00:00Z' };
  const code = 'g'.repeat(43);
  let groups = [invitedGroup];
  let copied = '';
  let attempts = 0;
  await page.exposeFunction('recordGroupInvite', (value: string) => { copied = value; });
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: (value: string) =>
    (window as unknown as { recordGroupInvite: (text: string) => Promise<void> }).recordGroupInvite(value) } }));
  await page.route('**/api/auth/options', route => route.fulfill({ json: { mode: 'invite', initialized: true } }));
  await page.route('**/api/auth/me', route => route.fulfill({ json: account }));
  await page.route('**/api/auth/session', route => route.fulfill({ json: account }));
  await page.route('**/api/groups', route => route.fulfill({ json: groups }));
  await page.route(`**/api/groups/${groupId}`, route => route.fulfill({ json: invitedGroup }));
  await page.route('**/api/groups/*/account-invitations**', route => route.fulfill({ json: {
    record: { id: 'link', creatorId: userId, useCount: 0, useLimit: 10, registrationAllowed: false,
      expiresAt: new Date(Date.now() + 604800000).toISOString() },
    url: new URL(route.request().url()).origin + '/join#group=' + code,
  } }));
  await page.route(`**/api/groups/${groupId}/messages**`, route => route.fulfill({ json: { messages: [], hasMore: false } }));
  await page.route('**/api/rtc/room-summary*', route => route.fulfill({ json: { participantCount: 0, participants: [] } }));
  await page.route(`**/api/groups/${groupId}/presence-changes*`, holdPresencePoll);
  await page.route('**/api/groups/join', route => {
    attempts++;
    expect(route.request().postDataJSON()).toEqual({ code });
    groups = [invitedGroup];
    return route.fulfill({ json: invitedGroup });
  });

  await page.goto('/');
  const link = `${new URL(page.url()).origin}/join#group=${code}`;
  await expect(page.locator('.app-loading')).toHaveCount(0);
  await page.getByRole('button', { name: '群组菜单' }).click();
  await page.getByRole('button', { name: '邀请成员', exact: true }).press('Enter');
  const share = page.getByRole('dialog', { name: '邀请成员' });
  await expect(share.getByLabel('通用邀请链接')).toHaveValue(link);
  await expect(share.getByRole('button', { name: '生成新人邀请链接' })).toHaveCount(0);
  await share.getByRole('button', { name: '复制链接' }).click();
  await expect.poll(() => copied).toBe(link);
  await share.screenshot({ path: testInfo.outputPath('member-group-invitation.png'), animations: 'disabled' });
  const landing = await page.context().newPage();
  const accountPage = new URL('../../../services/api/src/main/resources/account/', import.meta.url);
  try {
    await landing.route('**/join', route => route.fulfill({ path: fileURLToPath(new URL('join.html', accountPage)) }));
    await landing.route('**/join.js', route => route.fulfill({ path: fileURLToPath(new URL('join.js', accountPage)) }));
    await landing.route('**/api/auth/access/preview', route => route.fulfill({ json: { kind: 'INVITE', status: 'PENDING',
      serverName: '测试服', groupName: invitedGroup.name, groupId, registrationAllowed: false } }));
    await landing.goto(copied);
    await expect(landing.getByText(/使用本服已有账号登录后确认加入/)).toBeVisible();
    await expect(landing.getByRole('button', { name: '打开应用' })).toBeEnabled();
    await expect(landing.getByRole('link', { name: '下载 Windows 应用' })).toBeVisible();
    await landing.screenshot({ path: testInfo.outputPath('browser-group-invitation.png'), animations: 'disabled' });
  } finally { await landing.close(); }

  groups = [];
  let slots = 2;
  await page.route('**/api/groups/creation', route => route.fulfill({ json: { unlimited: false, freeGroupSlots: slots, usedGroupSlots: 1 } }));
  await page.reload();
  const add = page.getByRole('button', { name: '创建群组', exact: true }).first();
  await add.click();
  const create = page.getByRole('dialog', { name: '创建群组' });
  await expect(create.getByText(/可用 2 份建群额度/)).toBeVisible();
  await create.screenshot({ path: testInfo.outputPath('slots-create.png'), animations: 'disabled' });
  await page.keyboard.press('Escape');
  await expect(create).toHaveCount(0);
  slots = 0;
  await add.click();
  await expect(page.getByText(/建群额度已用完/)).toBeVisible();
  await expect(page.getByRole('button', { name: '创建群聊', exact: true })).toBeDisabled();
  await page.getByRole('dialog', { name: '加入群组' }).screenshot({ path: testInfo.outputPath('slots-join.png'), animations: 'disabled' });
  const join = page.getByRole('dialog', { name: '加入群组' });
  await join.getByLabel('入群链接或邀请码').fill(`https://other.example/join#group=${code}`);
  await join.getByRole('button', { name: '加入群组' }).click();
  await expect(join.getByText('此邀请来自其他服务器，请登录该服务器后重试。')).toBeVisible();
  expect(attempts).toBe(0);
  await join.getByLabel('入群链接或邀请码').fill(copied);
  await join.screenshot({ path: testInfo.outputPath('confirm-group-invitation.png'), animations: 'disabled' });
  await join.getByRole('button', { name: '加入群组' }).click();
  await expect(page.getByRole('heading', { name: '周末联机' })).toBeVisible();
  expect(attempts).toBe(1);
});

test('双击入房并行读取成员资料，切走预览后仍处理原群的成员资格变更', async ({ page }) => {
  const user = { id: userId, nickname: '群主', avatar: '', administrator: true };
  const first = { id: groupId, name: '当前预览', description: '', avatar: '', role: 'OWNER',
    memberCount: 1, createdAt: '2026-09-12T00:00:00Z', updatedAt: '2026-09-12T00:00:00Z' };
  const target = { ...first, id: '01b08c29-d1e5-4bca-987f-64946541e93c', name: '准备加入' };
  let canJoin = true;
  const detailRequests: Route[] = [];
  await page.route('**/api/auth/options', route => route.fulfill({ json: { mode: 'invite', qqAvailable: false } }));
  await page.route('**/api/system/initialization', route => route.fulfill({ json: { initialized: true } }));
  await page.route('**/api/auth/me', route => route.fulfill({ json: user }));
  await page.route('**/api/auth/session', route => route.fulfill({ json: user }));
  await page.route('**/api/groups', route => route.fulfill({ json: canJoin ? [first, target] : [first] }));
  await page.route(`**/api/groups/${first.id}`, route => route.fulfill({ json: { ...first, members: [] } }));
  await page.route(`**/api/groups/${target.id}`, route => { detailRequests.push(route); });
  await page.route('**/api/groups/*/presence-changes*', () => {});
  await page.route('**/api/rtc/token', () => {});

  await page.goto('/');
  const targetButton = page.getByRole('button', { name: /^准备加入，/ });
  const token = page.waitForRequest('**/api/rtc/token');
  await targetButton.dblclick();
  await token;
  expect(detailRequests).toHaveLength(1);
  await expect(page.getByRole('button', { name: '取消连接' })).toBeVisible();

  const firstButton = page.getByRole('button', { name: /^当前预览，/ });
  await firstButton.click();
  canJoin = false;
  await detailRequests[0].fulfill({ status: 403, json: { detail: '成员资格已撤销' } });
  await expect(targetButton).toHaveCount(0);
  await expect(page.getByRole('button', { name: '取消连接' })).toHaveCount(0);
  await expect(firstButton).toHaveAttribute('aria-pressed', 'true');
});

test('创建成功后立即预览新群，列表刷新仍在等待时也不自动加入语音', async ({ page }, testInfo) => {
  const user = { id: userId, nickname: '群主', avatar: '', administrator: true };
  const members = [
    { userId, nickname: user.nickname, avatar: '', role: 'OWNER', joinedAt: '2026-09-12T00:00:00Z' },
  ];
  const group = { id: groupId, name: '周末开黑', description: '晚上一起玩', avatar: '', role: 'OWNER',
    memberCount: 1, createdAt: '2026-09-12T00:00:00Z', updatedAt: '2026-09-12T00:00:00Z', members };
  let created = false;
  let tokenRequests = 0;
  let releaseList!: () => void;
  const listReady = new Promise<void>(resolve => { releaseList = resolve; });
  let pendingListRefresh = false;
  await page.route('**/api/auth/options', (route) => route.fulfill({ json: { mode: 'invite', qqAvailable: false } }));
  await page.route('**/api/system/initialization', (route) => route.fulfill({ json: { initialized: true } }));
  await page.route('**/api/auth/me', (route) => route.fulfill({ json: user }));
  await page.route('**/api/auth/session', (route) => route.fulfill({ json: user }));
  await page.route('**/api/rtc/token', (route) => { tokenRequests++; return route.fulfill({ status: 503 }); });
  await page.route('**/api/rtc/room-summary*', (route) => route.fulfill({ json: { participantCount: 0, participants: [] } }));
  await page.route(groupRoute, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === `/api/groups/${groupId}/presence-changes`) return holdPresencePoll(route);
    if (path === `/api/groups/${groupId}/presences`) return route.fulfill({ json: [{ userId, status: 'ONLINE' }] });
    if (path === '/api/groups' && route.request().method() === 'GET') {
      const snapshot = created ? [{ ...group, members: undefined }] : [];
      if (created) {
        pendingListRefresh = true;
        await listReady;
      }
      return route.fulfill({ json: snapshot });
    }
    if (path === '/api/groups' && route.request().method() === 'POST') {
      expect(route.request().postDataJSON()).toEqual({ name: '周末开黑', description: '晚上一起玩', avatar: '' });
      created = true;
      return route.fulfill({ status: 201, json: group });
    }
    if (path === `/api/groups/${groupId}` && route.request().method() === 'GET') {
      return route.fulfill({ json: group });
    }
    if (path === `/api/groups/${groupId}/messages`) return route.fulfill({ json: { messages: [], hasMore: false } });
    return route.fulfill({ status: 404 });
  });

  await page.goto('/');
  await expect(page.getByText('还没有群组，点击左侧的 + 创建一个开黑小队。')).toBeVisible();
  await expect(page.locator('.members-header')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '查看全部群组成员' })).toHaveCount(0);
  await expect(page.locator('.members-directory')).toHaveCount(1);
  await expect(page.locator('.members-directory')).toHaveText('');
  await expect(page.locator('.members-directory')).toHaveCSS('border-left-style', 'solid');
  const createGroupButton = page.getByRole('button', { name: '创建群组' });
  await createGroupButton.hover();
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await createGroupButton.click();
  await page.getByLabel('群组名称').fill('周末开黑');
  await page.getByLabel('群组描述（可选）').fill('晚上一起玩');
  const createDialog = page.getByRole('dialog', { name: '创建群组', exact: true });
  await expect(page.locator('.workspace')).toHaveAttribute('inert', '');
  await expect(createDialog.getByRole('button', { name: '加入群组', exact: true })).toHaveCount(0);
  await expect(createDialog.getByLabel('群组邀请码', { exact: true })).toHaveCount(0);
  expect(created).toBe(false);
  await expect(createDialog.getByLabel('群组名称', { exact: true })).toHaveValue('周末开黑');
  await expect(createDialog.getByLabel('群组描述（可选）', { exact: true })).toHaveValue('晚上一起玩');
  await page.getByRole('dialog', { name: '创建群组' }).getByRole('button', { name: '创建群组', exact: true }).click();
  try {
    await expect.poll(() => pendingListRefresh).toBe(true);
    await expect(page.getByRole('heading', { name: '周末开黑' })).toBeVisible();
    await expect(page.locator('.workspace')).not.toHaveAttribute('inert');
    await expect(page.getByRole('complementary', { name: '群组成员' })).toContainText('成员 · 1');
    await expect(page.locator('.group-member-row')).toHaveCount(1);
    await expect(page.locator('.group-member-row')).toContainText(user.nickname);
    await expect(page.getByRole('button', { name: '添加群组成员' })).toHaveCount(0);
    expect(tokenRequests).toBe(0);
    await page.screenshot({ path: testInfo.outputPath('created-before-list-response.png'), animations: 'disabled' });
  } finally {
    releaseList();
  }
});

test('创建群组时可选择头像，群组栏显示裁剪后的图片', async ({ page }) => {
  const user = { id: userId, nickname: '群主', avatar: '', administrator: true };
  let createdAvatar = '';
  await page.route('**/api/auth/options', (route) => route.fulfill({ json: { mode: 'invite', qqAvailable: false } }));
  await page.route('**/api/system/initialization', (route) => route.fulfill({ json: { initialized: true } }));
  await page.route('**/api/auth/me', (route) => route.fulfill({ json: user }));
  await page.route('**/api/auth/session', (route) => route.fulfill({ json: user }));
  await page.route('**/api/rtc/room-summary*', (route) => route.fulfill({ json: { participantCount: 0, participants: [] } }));
  await page.route(groupRoute, (route) => {
    const path = new URL(route.request().url()).pathname;
    const group = { id: groupId, name: '头像小队', description: '', avatar: createdAvatar, role: 'OWNER',
      memberCount: 1, createdAt: '2026-09-12T00:00:00Z', updatedAt: '2026-09-12T00:00:00Z',
      members: [{ userId, nickname: user.nickname, avatar: '', role: 'OWNER', joinedAt: '2026-09-12T00:00:00Z' }] };
    if (path === `/api/groups/${groupId}/presence-changes`) return holdPresencePoll(route);
    if (path === '/api/groups' && route.request().method() === 'POST') {
      createdAvatar = route.request().postDataJSON().avatar;
      return route.fulfill({ status: 201, json: { ...group, avatar: createdAvatar } });
    }
    if (path === '/api/groups') return route.fulfill({ json: createdAvatar ? [{ ...group, members: undefined }] : [] });
    if (path === `/api/groups/${groupId}/presences`) return route.fulfill({ json: [{ userId, status: 'ONLINE' }] });
    if (path === `/api/groups/${groupId}`) return route.fulfill({ json: group });
    if (path === `/api/groups/${groupId}/messages`) return route.fulfill({ json: { messages: [], hasMore: false } });
    return route.fulfill({ status: 404 });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '创建群组' }).click();
  await page.getByLabel('上传群组头像').setInputFiles({
    name: 'group.png', mimeType: 'image/png', buffer: Buffer.from(avatar.split(',')[1], 'base64'),
  });
  const cropDialog = page.getByRole('dialog', { name: '调整群组头像' });
  await expect(cropDialog.getByAltText('待裁剪头像')).toHaveJSProperty('naturalWidth', 1);
  await cropDialog.getByRole('button', { name: '应用头像' }).click();
  await expect(cropDialog).toHaveCount(0);
  // 模拟接口原样返回客户端裁剪结果，1像素素材不在前端人为放大。
  await expect(page.locator('.group-avatar-preview img')).toHaveJSProperty('naturalWidth', 1);
  await expect(page.locator('.avatar-actions button')).toHaveCount(1);
  await expect(page.locator('.avatar-actions button')).toHaveText('更换头像');
  await page.getByLabel('群组名称').fill('头像小队');
  await page.getByRole('dialog', { name: '创建群组' }).getByRole('button', { name: '创建群组', exact: true }).click();
  expect(createdAvatar).toMatch(/^data:image\/png;base64,/);
  await expect(page.locator('.group-rail-avatar')).toHaveAttribute('src', createdAvatar);
  await expect(page.locator('.group-button.is-selected')).toHaveCSS('border-width', '2px');
  const railButtons = page.locator('.group-rail button');
  await expect(page.locator('.group-rail > button')).toHaveAttribute('aria-label', '创建群组');
  await expect(railButtons).toHaveCount(2);
  await expect(page.getByLabel('个人状态与设置')).toBeVisible();
  await expect(page.getByLabel('个人状态与设置').getByRole('button', { name: '设置' })).toBeVisible();
  await expect(page.getByLabel('个人状态与设置').getByRole('button', { name: '个人资料' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '头像小队' })).toHaveCSS('user-select', 'none');
  await expect(page.locator('.message-list')).toHaveCSS('user-select', 'text');
  await expect(page.getByLabel('消息内容')).toHaveCSS('cursor', 'text');
});

test('群头像只纵向拖动，让位和取消不切群，松手后按账号记住顺序', async ({ page }, testInfo) => {
  const account = { id: userId, nickname: '小狼', avatar: '', administrator: false };
  const names = ['周末开黑', '画画小队', '星轨电台', '橘子海', '林间营地', '午夜街机厅'];
  const landscape = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" fill="#eb8a72"/><circle cx="24" cy="24" r="14" fill="#ffdf96"/><path fill="#813f61" d="M0 26h48v22H0z"/><path stroke="#ffb083" stroke-width="2" d="M8 28h30m-25 4h17m-12 4h15m-17 4h9"/></svg>';
  let groups = names.map((name, i) => ({
    id: 'rail-' + i, name, description: '', avatar: i === 3 ? 'data:image/svg+xml,' + encodeURIComponent(landscape) : '',
    role: 'OWNER', memberCount: 1, createdAt: '2026-09-12T00:00:00Z', updatedAt: '2026-09-12T00:00:00Z',
  }));
  const tokens: string[] = [];
  await page.route('**/api/auth/options', route => route.fulfill({ json: { mode: 'invite', initialized: true } }));
  await page.route('**/api/auth/me', route => route.fulfill({ json: account }));
  await page.route('**/api/auth/session', route => route.fulfill({ json: account }));
  await page.route('**/api/rtc/room-summary*', route => route.fulfill({ json: { participantCount: 0, participants: [] } }));
  await page.route('**/api/rtc/token', route => { tokens.push(route.request().postDataJSON().groupId); return route.fulfill({ status: 403 }); });
  await page.route(groupRoute, route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/groups') return route.fulfill({ json: groups });
    if (path.endsWith('/presence-changes')) return holdPresencePoll(route);
    if (path.endsWith('/presences')) return route.fulfill({ json: [] });
    if (path.endsWith('/messages')) return route.fulfill({ json: { messages: [], hasMore: false } });
    const group = groups.find(item => path === '/api/groups/' + item.id);
    return group ? route.fulfill({ json: { ...group, members: [] } }) : route.fulfill({ status: 404 });
  });
  await page.goto('/');
  const rail = page.locator('.group-list');
  const buttons = rail.getByRole('button');
  const sunset = rail.getByRole('button', { name: /^橘子海/ });
  const marker = rail.locator('.group-selection-marker');
  await expect(sunset).toBeVisible();
  await expect(sunset.locator('img')).toHaveJSProperty('draggable', false);
  const first = (await buttons.first().boundingBox())!;
  const fourth = (await sunset.boundingBox())!;
  const x = fourth.x + 22;
  const y = fourth.y + 22;
  const start = async () => {
    await page.mouse.move(x, y);
    await page.mouse.down();
  };
  await start();
  await page.mouse.move(x + 130, y);
  await page.mouse.up();
  await expect(buttons.first()).toHaveAttribute('aria-pressed', 'true');
  await start();
  await page.mouse.move(x + 100, y - 93, { steps: 6 });
  await expect(sunset).toHaveCSS('cursor', 'pointer');
  await expect.poll(() => sunset.boundingBox()).toEqual({ ...fourth, y: fourth.y - 93 });
  await expect.poll(async () => (await buttons.nth(1).boundingBox())!.y).toBe(first.y + 112);
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('rail-drag.png'), clip: { x: 0, y: first.y - 14, width: 350, height: 360 } });
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect.poll(() => sunset.boundingBox()).toEqual(fourth);
  await start();
  await page.mouse.move(x, first.y + 35, { steps: 10 });
  await sunset.evaluate(button => {
    const slot = button.closest('.group-slot')!;
    slot.addEventListener('transitionrun', event => {
      if (event.target === slot && (event as TransitionEvent).propertyName === 'transform') button.dataset.settling = 'true';
    });
  });
  await page.mouse.up();
  await expect(buttons.first()).toHaveAccessibleName(/^橘子海/);
  await expect(sunset).toHaveAttribute('data-settling', 'true', { timeout: 1500 });
  await expect.poll(() => sunset.boundingBox()).toEqual(first);
  await expect.poll(async () => (await marker.boundingBox())!.y).toBe(first.y + 56 + 11);
  await expect(page.getByRole('heading', { name: '周末开黑' })).toBeVisible();
  expect(tokens).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('rail-drop.png'), clip: { x: 0, y: first.y - 14, width: 350, height: 360 } });

  groups = [{ ...groups[0], id: 'new', name: '新加入' }, ...groups.filter(item => item.name !== '星轨电台')];
  await page.reload();
  await expect(buttons.first()).toHaveAccessibleName(/^橘子海/);
  await expect(buttons.last()).toHaveAccessibleName(/^新加入/);
  await expect(buttons).toHaveCount(6);
  await expect(sunset).toHaveAttribute('aria-pressed', 'true');
  await sunset.press('Alt+ArrowDown');
  await expect(buttons.nth(1)).toHaveAccessibleName(/^橘子海/);
  await expect(sunset).toBeFocused();
  await sunset.press('Alt+ArrowUp');
  await expect(buttons.first()).toHaveAccessibleName(/^橘子海/);
  await buttons.nth(1).click();
  await expect(page.getByRole('heading', { name: '周末开黑' })).toBeVisible();
  account.id = friendId;
  await page.reload();
  await expect(buttons.first()).toHaveAccessibleName(/^新加入/);
  await expect(sunset).toHaveAttribute('aria-pressed', 'false');

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 580, height: 380 });
  const selected = rail.getByRole('button', { name: /^新加入/ });
  const narrow = (await selected.boundingBox())!;
  const bounds = (await rail.boundingBox())!;
  expect(narrow.width).toBe(42);
  await page.mouse.move(narrow.x + 20, narrow.y + 20);
  await page.mouse.down();
  await page.mouse.move(narrow.x + 20, bounds.y + bounds.height - 10, { steps: 8 });
  await expect.poll(() => rail.evaluate(el => el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight)).toBe(true);
  await page.mouse.up();
  await expect(buttons.last()).toHaveAccessibleName(/^新加入/);
  await expect(selected).toHaveAttribute('aria-pressed', 'true');
  expect((await marker.boundingBox())!.y).toBe((await selected.boundingBox())!.y + 9);
  await expect(page.locator('.add-group')).toBeInViewport();
  expect(tokens).toEqual([]);
});

test('群组与成员独立滚动，固定入口不移动，成员搜索只影响当前群', async ({ page }) => {
  const user = { id: userId, nickname: '当前昵称', avatar, administrator: true };
  const members = Array.from({ length: 80 }, (_, index) => ({
    userId: index === 0 ? userId : `member-${index}`,
    nickname: index === 0 ? '旧昵称' : index === 1 ? 'Alpha Friend' : `朋友${index}`,
    avatar: '', role: index === 0 ? 'OWNER' : 'MEMBER', joinedAt: '2026-09-12T00:00:00Z',
  }));
  const groups = Array.from({ length: 30 }, (_, index) => ({
    id: `list-group-${index}`, name: `群组${index}`, description: '', avatar: '', role: 'OWNER',
    memberCount: members.length, createdAt: '2026-09-12T00:00:00Z', updatedAt: '2026-09-12T00:00:00Z',
  }));
  await page.route('**/api/auth/options', (route) => route.fulfill({ json: { mode: 'invite', qqAvailable: false } }));
  await page.route('**/api/system/initialization', (route) => route.fulfill({ json: { initialized: true } }));
  await page.route('**/api/auth/me', (route) => route.fulfill({ json: user }));
  await page.route('**/api/auth/session', (route) => route.fulfill({ json: user }));
  await page.route('**/api/rtc/room-summary*', (route) => route.fulfill({ json: { participantCount: 0, participants: [] } }));
  await page.route(groupRoute, (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/groups') return route.fulfill({ json: groups });
    if (path.endsWith('/presence-changes')) return holdPresencePoll(route);
    if (path.endsWith('/presences')) return route.fulfill({ json: [] });
    if (path.endsWith('/messages')) return route.fulfill({ json: { messages: [], hasMore: false } });
    const group = groups.find((item) => path === `/api/groups/${item.id}`);
    return group ? route.fulfill({ json: { ...group, members } }) : route.fulfill({ status: 404 });
  });
  await page.goto('/');
  await expect(page.locator('.group-member-row')).toHaveCount(80);
  const addButton = page.getByRole('button', { name: '创建群组', exact: true });
  const personal = page.getByLabel('个人状态与设置');
  const searchButton = page.getByRole('button', { name: '搜索群组成员' });
  const addBounds = await addButton.boundingBox();
  const personalBounds = await personal.boundingBox();
  const searchBounds = await searchButton.boundingBox();
  await page.locator('.group-list').evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await page.locator('.members-list').evaluate((element) => { element.scrollTop = element.scrollHeight; });
  expect(await page.locator('.group-list').evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  expect(await page.locator('.members-list').evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  expect(await addButton.boundingBox()).toEqual(addBounds);
  expect(await personal.boundingBox()).toEqual(personalBounds);
  expect(await searchButton.boundingBox()).toEqual(searchBounds);
  await expect(addButton).toBeInViewport();
  await expect(personal).toBeInViewport();
  await searchButton.click();
  const search = page.getByRole('searchbox', { name: '按名称搜索成员' });
  await expect(search).toBeFocused();
  await search.fill(' ALPHA ');
  await expect(page.locator('.group-member-row')).toHaveCount(1);
  await expect(page.locator('.group-member-row')).toContainText('Alpha Friend');
  await search.fill('当前昵称');
  await expect(page.locator('.group-member-row')).toHaveCount(1);
  await expect(page.locator('.group-member-row')).toContainText('当前昵称');
  await search.fill('不存在的人');
  await expect(page.getByText('没有找到匹配的成员')).toBeVisible();
  await search.press('Escape');
  await expect(search).toHaveCount(0);
  await expect(searchButton).toBeFocused();
  await expect(page.locator('.group-member-row')).toHaveCount(80);
  await searchButton.click();
  await search.fill('Alpha');
  await page.getByRole('button', { name: '群组29，单击预览，双击加入语音', exact: true }).click();
  await expect(page.getByRole('heading', { name: '群组29', exact: true })).toBeVisible();
  await expect(search).toHaveCount(0);
  await expect(page.locator('.group-member-row')).toHaveCount(80);
  await page.setViewportSize({ width: 760, height: 720 });
  await searchButton.click();
  await expect(search).toBeInViewport();
  await expect(personal).toBeInViewport();
  await personal.getByRole('button', { name: '设置' }).click();
  await expect(page.getByRole('navigation', { name: '设置栏目' })).toBeVisible();
  await expect(searchButton).not.toBeVisible();
  await page.setViewportSize({ width: 760, height: 320 });
  const settingsPersonal = page.getByLabel('个人状态与返回应用');
  await expect(page.locator('.settings-page-enter-active')).toHaveCount(0);
  const settingsBounds = await settingsPersonal.boundingBox();
  await page.locator('.settings-navigation').evaluate((element) => { element.scrollTop = element.scrollHeight; });
  expect(await page.locator('.settings-navigation').evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  expect(await settingsPersonal.boundingBox()).toEqual(settingsBounds);
  await expect(settingsPersonal).toBeInViewport();
  await settingsPersonal.getByRole('button', { name: '返回应用' }).click();
  await page.setViewportSize({ width: 760, height: 720 });
  await expect(search).toBeVisible();
  // 搜索展开时原按钮留在标题栏维持布局，实际点击由上层搜索框接收。
  await expect(searchButton).toHaveJSProperty('inert', true);
  await expect.poll(() => searchButton.evaluate(button => {
    const rect = button.getBoundingClientRect();
    return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)?.closest('#group-member-search') != null;
  })).toBe(true);
  await page.getByRole('button', { name: '关闭成员搜索' }).click();
  await expect(searchButton).toBeFocused();
});

test('启动、窗口激活和成员变化时自动更新群组，无需刷新按钮', async ({ page }) => {
  const user = { id: userId, nickname: '群主', avatar: '', administrator: true };
  const members = [
    { userId, nickname: user.nickname, avatar: '', role: 'OWNER', joinedAt: '2026-09-12T00:00:00Z' },
    { userId: friendId, nickname: '朋友', avatar, role: 'MEMBER', joinedAt: '2026-09-12T01:00:00Z' },
  ];
  let visible = false;
  let memberCount = 2;
  let detailVersion = 0;
  await page.clock.install();
  await page.route('**/api/auth/options', (route) => route.fulfill({ json: { mode: 'invite', qqAvailable: false } }));
  await page.route('**/api/system/initialization', (route) => route.fulfill({ json: { initialized: true } }));
  await page.route('**/api/auth/me', (route) => route.fulfill({ json: user }));
  await page.route('**/api/auth/session', (route) => route.fulfill({ json: user }));
  await page.route('**/api/rtc/room-summary*', (route) => route.fulfill({ json: { participantCount: 0, participants: [] } }));
  await page.route(groupRoute, (route) => {
    const path = new URL(route.request().url()).pathname;
    const group = { id: groupId, name: '周末开黑', description: '', avatar: '', role: 'OWNER', memberCount,
      createdAt: '2026-09-12T00:00:00Z', updatedAt: '2026-09-12T00:00:00Z' };
    if (path === `/api/groups/${groupId}/presence-changes`) {
      const version = new URL(route.request().url()).searchParams.get('version');
      if (version !== String(detailVersion)) return route.fulfill({ json: {
        serverInstanceId: 'e5965682-9948-41b0-b9cf-c12eeb927e53', version: detailVersion, detailVersion, changed: true,
      } });
      return holdPresencePoll(route);
    }
    if (path === `/api/groups/${groupId}/presences`) return route.fulfill({ json: [] });
    if (path === '/api/groups') return route.fulfill({ json: visible ? [group] : [] });
    if (path === `/api/groups/${groupId}`) return route.fulfill({ json: { ...group, members } });
    if (path === `/api/groups/${groupId}/messages`) return route.fulfill({ json: { messages: [], hasMore: false } });
    return route.fulfill({ status: 404 });
  });
  await page.goto('/');
  await expect(page.getByText('还没有群组，点击左侧的 + 创建一个开黑小队。')).toBeVisible();
  await expect(page.getByRole('button', { name: /刷新/ })).toHaveCount(0);
  visible = true;
  // 跳过启动激活的 2 秒合并窗口，复核真实的再次激活。
  await page.clock.fastForward(2_100);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('heading', { name: '周末开黑' })).toBeVisible();
  await expect(page.locator('.group-member-row')).toHaveCount(2);
  await expect(page.locator('.group-member-name').first()).toHaveCSS('font-size', '15px');
  memberCount = 3;
  members.push({ userId: '4e602970-b857-431e-8b44-0aa92818c887', nickname: '新朋友', avatar: '', role: 'MEMBER', joinedAt: '2026-09-13T00:00:00Z' });
  await page.clock.fastForward(30_000);
  await expect(page.locator('.group-member-row')).toHaveCount(3);
  // 昵称修改通过成员资料版本通知，不要求激活时重读未变化的完整成员名单。
  members[1].nickname = '新昵称';
  detailVersion++;
  await page.clock.fastForward(600);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('.group-member-row').filter({ hasText: '新昵称' })).toBeVisible();
});

test('离线成员稳定后置，语音状态不混入活动展示', async ({ page }) => {
  const user = { id: userId, nickname: '群主', avatar: '', administrator: true };
  const awayId = '4e602970-b857-431e-8b44-0aa92818c887';
  const offlineId = 'a093dddf-70a3-4bb1-a43b-b3ac5c437cc6';
  const members = [
    { userId, nickname: '群主', avatar: '', role: 'OWNER', joinedAt: '2026-09-12T00:00:00Z' },
    { userId: friendId, nickname: '语音朋友', avatar, role: 'MEMBER', joinedAt: '2026-09-12T01:00:00Z' },
    { userId: offlineId, nickname: '离线朋友', avatar, role: 'MEMBER', joinedAt: '2026-09-12T01:30:00Z' },
    { userId: awayId, nickname: '游戏中', avatar: '', role: 'MEMBER', joinedAt: '2026-09-12T02:00:00Z' },
  ];
  const group = { id: groupId, name: '周末开黑', description: '', avatar: '', role: 'OWNER', memberCount: 4,
    createdAt: '2026-09-12T00:00:00Z', updatedAt: '2026-09-12T00:00:00Z', members };
  await page.route('**/api/auth/options', (route) => route.fulfill({ json: { mode: 'invite', qqAvailable: false } }));
  await page.route('**/api/system/initialization', (route) => route.fulfill({ json: { initialized: true } }));
  await page.route('**/api/auth/me', (route) => route.fulfill({ json: user }));
  await page.route('**/api/auth/session', (route) => route.fulfill({ json: user }));
  let friendInVoice = true;
  await page.route('**/api/rtc/room-summary*', (route) => route.fulfill({ json: { participantCount: friendInVoice ? 1 : 0,
    participants: friendInVoice ? [{ participantIdentity: `user-${friendId}`, displayName: '语音朋友' }] : [] } }));
  await page.route('**/api/rtc/room-occupancies', (route) => route.fulfill({
    json: [{ groupId, participantCount: 1 }],
  }));
  await page.route(groupRoute, (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === `/api/groups/${groupId}/presence-changes`) return holdPresencePoll(route);
    if (path === '/api/groups') return route.fulfill({ json: [{ ...group, members: undefined }] });
    if (path === `/api/groups/${groupId}/presences`) return route.fulfill({ json: [
      { userId, status: 'ONLINE', lastSeenAt: '2026-09-25T10:00:00Z', activityType: null, activityName: null, activityStartedAt: null },
      { userId: friendId, status: 'OFFLINE', lastSeenAt: '2026-09-24T10:15:00Z', activityType: null, activityName: null, activityStartedAt: null },
      { userId: offlineId, status: 'OFFLINE', lastSeenAt: null, activityType: null, activityName: null, activityStartedAt: null },
      { userId: awayId, status: 'AWAY', activityType: 'GAME', activityName: 'Core Keeper',
        lastSeenAt: '2026-09-25T10:00:00Z', activityStartedAt: new Date(Date.now() - 70_000).toISOString() },
    ] });
    if (path === `/api/groups/${groupId}`) return route.fulfill({ json: group });
    if (path === `/api/groups/${groupId}/messages`) return route.fulfill({ json: { messages: [], hasMore: false } });
    return route.fulfill({ status: 404 });
  });

  await page.goto('/');
  await expect(page.locator('.group-member-name')).toHaveText(['群主', '游戏中', '语音朋友', '离线朋友']);
  await expect(page.locator('.group-title-row').getByText('双击加入语音')).toHaveCount(0);
  const groupAvatar = page.getByRole('button', { name: /^周末开黑，/ });
  await groupAvatar.hover();
  await expect(page.getByRole('tooltip')).toHaveText('周末开黑 · 双击加入语音');
  await expect(page.locator('.group-call-badge')).toHaveCount(0);
  await expect(page.locator('.group-member-name').first().getByRole('img', { name: '群主' })).toBeVisible();
  await expect(page.locator('.group-member-row').filter({ hasText: '语音朋友' }).locator('img')).toHaveAttribute('src', avatar);
  await expect(page.getByLabel('群组成员').getByText('语音中', { exact: true })).toHaveCount(0);
  await expect(page.locator('.group-member-row').nth(1).locator('.activity-prefix')).toHaveText('正在玩');
  await expect(page.locator('.group-member-row').nth(1).locator('.activity-content')).toHaveText('Core Keeper');
  await expect(page.locator('.group-member-row').nth(1).locator('.status-dot')).toHaveClass(/AWAY/);
  await expect(page.locator('.group-member-row').nth(2).locator('.status-dot')).toHaveCount(0);
  await page.locator('.group-member-row').nth(2).hover();
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await page.locator('.group-member-row').nth(3).hover();
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await expect(page.locator('.group-member-avatar').first()).toHaveCSS('width', '32px');
  await expect(page.locator('.group-member-name').first()).toHaveCSS('font-size', '15px');
  await expect(page.locator('.member-activity').first()).toHaveCSS('font-size', '12px');
  await expect(page.locator('.personal-avatar')).toHaveCSS('width', '32px');
  await expect(page.locator('.group-member-row').nth(1).locator('.group-member-info')).toHaveCSS('height', '36px');
  await expect(page.locator('.group-member-row').nth(1)).toHaveCSS('height', '40px');
  const proportions = await page.evaluate(() => {
    const ratio = (selector: string) => {
      const avatar = document.querySelector(selector)!;
      return avatar.querySelector('.status-dot')!.getBoundingClientRect().width / avatar.getBoundingClientRect().width;
    };
    return { member: ratio('.group-member-avatar'), personal: ratio('.personal-avatar') };
  });
  expect(proportions.personal).toBeCloseTo(proportions.member, 3);
  await page.locator('.members-directory').screenshot({ path: test.info().outputPath('members-panel.png') });
  friendInVoice = false;
  await groupAvatar.hover();
  await expect(page.getByRole('tooltip')).toHaveText('周末开黑');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(page.locator('.settings-footer .personal-avatar')).toHaveCSS('width', '32px');
});

test('群成员状态长轮询变化后立即刷新完整快照', async ({ page }) => {
  const user = { id: userId, nickname: '群主', avatar: '', administrator: true };
  const members = [
    { userId, nickname: user.nickname, avatar: '', role: 'OWNER', joinedAt: '2026-09-12T00:00:00Z' },
    { userId: friendId, nickname: '朋友', avatar: '', role: 'MEMBER', joinedAt: '2026-09-12T01:00:00Z' },
  ];
  const group = { id: groupId, name: '通知小队', description: '', avatar: '', role: 'OWNER', memberCount: 2,
    createdAt: '2026-09-12T00:00:00Z', updatedAt: '2026-09-12T00:00:00Z', members };
  const serverInstanceId = 'e5965682-9948-41b0-b9cf-c12eeb927e53';
  let version = 0;
  let friendStatus = 'OFFLINE';
  let pollStarted!: () => void;
  let releasePoll!: () => void;
  const pollStartedPromise = new Promise<void>((resolve) => { pollStarted = resolve; });
  const pollGate = new Promise<void>((resolve) => { releasePoll = resolve; });
  let heldPoll = false;

  await page.route('**/api/auth/options', (route) => route.fulfill({ json: { mode: 'invite', qqAvailable: false } }));
  await page.route('**/api/system/initialization', (route) => route.fulfill({ json: { initialized: true } }));
  await page.route('**/api/auth/me', (route) => route.fulfill({ json: user }));
  await page.route('**/api/auth/session', (route) => route.fulfill({ json: user }));
  await page.route('**/api/rtc/room-summary*', (route) => route.fulfill({ json: { participantCount: 0, participants: [] } }));
  await page.route('**/api/rtc/room-occupancies', (route) => route.fulfill({ json: [] }));
  await page.route(groupRoute, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/groups') return route.fulfill({ json: [{ ...group, members: undefined }] });
    if (path === `/api/groups/${groupId}`) return route.fulfill({ json: group });
    if (path === `/api/groups/${groupId}/presences`) return route.fulfill({ json: [
      { userId, status: 'ONLINE', lastSeenAt: new Date().toISOString(), activityType: null, activityName: null, activityStartedAt: null },
      { userId: friendId, status: friendStatus, lastSeenAt: new Date().toISOString(), activityType: null, activityName: null, activityStartedAt: null },
    ] });
    if (path === `/api/groups/${groupId}/presence-changes`) {
      const query = new URL(route.request().url()).searchParams;
      if (!query.has('serverInstanceId')) {
        return route.fulfill({ json: { serverInstanceId, version, changed: true } });
      }
      if (Number(query.get('version')) < version) {
        return route.fulfill({ json: { serverInstanceId, version, changed: true } });
      }
      if (!heldPoll) {
        heldPoll = true;
        pollStarted();
        await pollGate;
        return route.fulfill({ json: { serverInstanceId, version, changed: true } });
      }
      return new Promise<void>(() => {});
    }
    if (path === `/api/groups/${groupId}/messages`) return route.fulfill({ json: { messages: [], hasMore: false } });
    return route.fulfill({ status: 404 });
  });

  try {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: '通知小队' })).toBeVisible();
    await expect(page.locator('.group-member-row').filter({ hasText: '朋友' })).toHaveCount(1);
    await expect(page.locator('.group-member-row').filter({ hasText: '朋友' }).locator('.status-dot')).toHaveCount(0);
    await pollStartedPromise;

    version = 1;
    friendStatus = 'AWAY';
    releasePoll();

    await expect(page.locator('.group-member-row').filter({ hasText: '朋友' }).locator('.status-dot')).toHaveClass(/AWAY/);
    await expect(page.locator('.group-member-row').filter({ hasText: '朋友' })).toContainText('朋友');
  } finally {
    releasePoll();
  }
});

test('成员状态断连时区分未知和离线，重试成功后原地恢复', async ({ page }, testInfo) => {
  const user = { id: userId, nickname: '山岚', avatar: '', administrator: true };
  const offlineId = 'a093dddf-70a3-4bb1-a43b-b3ac5c437cc6';
  const awayId = '4e602970-b857-431e-8b44-0aa92818c887';
  const members = [[userId, user.nickname], [friendId, '六月'], [offlineId, '听松'], [awayId, '小川']].map(([id, nickname]) =>
    ({ userId: id, nickname, avatar: '', role: id === userId ? 'OWNER' : 'MEMBER', joinedAt: '2026-09-12T00:00:00Z' }));
  const group = { id: groupId, name: '周末开黑', description: '', avatar: '', role: 'OWNER', memberCount: members.length,
    createdAt: '2026-09-12T00:00:00Z', updatedAt: '2026-09-12T00:00:00Z', members };
  await page.route('**/api/auth/options', route => route.fulfill({ json: { mode: 'invite', qqAvailable: false } }));
  await page.route('**/api/system/initialization', route => route.fulfill({ json: { initialized: true } }));
  await page.route('**/api/auth/me', route => route.fulfill({ json: user }));
  await page.route('**/api/auth/session', route => route.fulfill({ json: user }));
  let connected = false;
  let presenceRequests = 0;
  let messageWaits = 0;
  let releaseSnapshot!: () => void;
  const snapshot = new Promise<void>(resolve => { releaseSnapshot = resolve; });
  await page.route(groupRoute, async route => {
    const { pathname: path, searchParams } = new URL(route.request().url());
    if (path === '/api/groups') return route.fulfill({ json: [{ ...group, members: undefined }] });
    if (path === '/api/groups/' + groupId) return route.fulfill({ json: group });
    if (path.endsWith('/messages') && searchParams.get('wait') === 'true') {
      messageWaits++;
      return new Promise<void>(() => {});
    }
    if (path.endsWith('/messages')) return route.fulfill({ json: { messages: [], hasMore: false } });
    if (path.endsWith('/presence-changes')) return holdPresencePoll(route);
    if (path.endsWith('/presences')) {
      presenceRequests++;
      if (!connected) return route.fulfill({ status: 503, json: { detail: '状态服务暂不可用' } });
      await snapshot;
      return route.fulfill({ json: members.map((member, i) => ({
        userId: member.userId, status: ['ONLINE', 'ONLINE', 'OFFLINE', 'AWAY'][i], lastSeenAt: null,
        activityType: null, activityName: null, activityStartedAt: null,
      })) });
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto('/');
  const panel = page.getByLabel('群组成员', { exact: true });
  const rows = panel.locator('.group-member-row');
  const sync = page.locator('.chat-heading .chat-sync-status');
  await expect(sync).toHaveCount(1);
  await expect(sync).toContainText('暂时无法更新成员状态。');
  const retry = sync.getByRole('button', { name: '重试', exact: true });
  await expect(retry).toBeEnabled();
  await expect.poll(() => messageWaits).toBe(1);
  const attempts = presenceRequests;
  await expect.poll(() => presenceRequests).toBeGreaterThan(attempts);
  await expect(panel.getByText('状态未同步', { exact: true })).toHaveCount(0);
  await expect(panel.locator('.is-unsynced')).toHaveCount(3);
  await expect(panel.locator('.group-member-avatar').getByText('?', { exact: true })).toHaveCount(0);
  await expect(panel.locator('.is-offline')).toHaveCount(0);
  await expect(rows.filter({ hasText: '听松' }).locator('.status-dot')).toHaveCount(0);
  await expect(rows.filter({ hasText: '听松' })).toHaveAttribute('aria-description', '状态未同步');
  const heading = (await page.locator('.chat-heading').boundingBox())!;
  const bounds = (await panel.boundingBox())!;
  const clip = { x: heading.x, y: heading.y, width: bounds.x + bounds.width - heading.x, height: 240 };
  await page.screenshot({ path: testInfo.outputPath('presence-unknown.png'), clip, animations: 'disabled' });
  await expect(retry).toBeEnabled();
  connected = true;
  await retry.click();
  await expect(sync.getByRole('button', { name: '重试中…' })).toBeDisabled();
  await expect(sync).toHaveAttribute('aria-busy', 'true');
  await page.screenshot({ path: testInfo.outputPath('presence-retrying.png'), clip, animations: 'disabled' });
  releaseSnapshot();
  await expect(panel.locator('.is-unsynced')).toHaveCount(0);
  await expect(sync).toHaveCount(0);
  expect(messageWaits).toBe(1);
  await expect(rows.filter({ hasText: '六月' }).locator('.status-dot.ONLINE')).toBeVisible();
  await expect(rows.filter({ hasText: '小川' }).locator('.status-dot.AWAY')).toBeVisible();
  await expect(rows.last()).toHaveClass(/is-offline/);
  await expect(rows.last()).toContainText('听松');
  await page.screenshot({ path: testInfo.outputPath('presence-restored.png'), clip, animations: 'disabled' });
});
