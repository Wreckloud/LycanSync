import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import type { AccessLinkRecord, AccessLinkRevocationReason } from '../src/auth/accountAccess';
import type { ManagedGroup, ManagedMember, ManagementEvent, SuspensionReason } from '../src/settings/serverManagement';
import { expectPassiveToggleRow } from './settings-toggle';

test.beforeEach(async ({ page }) => {
  // 未提供模拟的业务请求明确失败，不能落到 Vite 的真实服务器代理。
  await page.route(url => url.pathname.startsWith('/api/'), (route) => route.fulfill({ status: 503, json: { detail: '未提供的测试接口' } }));
  await page.route('**/api/auth/server-settings/qq', route => route.fulfill({ json: {
    enabled: false, appId: '', callbackUrl: '', appKeyConfigured: false, configurationError: '',
  } }));
  await page.route('**/api/auth/server-management/creation', route => route.fulfill({ json: { membersCanCreateGroups: false } }));
  await page.route('**/api/auth/server-management/invitations', route => route.fulfill({ json: { groupOwnersCanInviteNewAccounts: false } }));
});

test('两级邀请权限在服主、群主和普通群成员界面下分别生效', async ({ page }, testInfo) => {
  const date = new Date().toISOString();
  const owner = { id: 'owner', nickname: '服主', avatar: '', administrator: true };
  const groupOwner = { id: 'group-owner', nickname: '群主', avatar: '', administrator: false };
  const member = { id: 'member', nickname: '风铃', avatar: '', administrator: false };
  let current = groupOwner;
  const notificationModes = new Map([[groupOwner.id, 'ALL'], [member.id, 'PRIORITY']]);
  let finishSave!: () => void;
  const saving = new Promise<void>(resolve => { finishSave = resolve; });
  let saveCount = 0;
  await page.route('**/api/chat/activity', route => {
    if (route.request().postDataJSON().cursors) return;
    return route.fulfill({ json: [{ groupId: 'friends', cursor: 1, newMessages: 0,
      notifications: { membershipId: current.id + '-membership', mode: notificationModes.get(current.id) } }] });
  });
  await page.route('**/api/chat/activity/notifications', async route => {
    saveCount++;
    const { mode, membershipId, groupId } = route.request().postDataJSON();
    expect(membershipId).toBe(current.id + '-membership');
    expect(groupId).toBe('friends');
    if (mode === 'ALL') return route.fulfill({ status: 409 });
    await saving;
    notificationModes.set(current.id, mode);
    return route.fulfill({ status: 204 });
  });
  let groupOwnersCanInviteNewAccounts = false;
  let membersCanInvite = false;
  let membersCanEditProfile = true;
  let link: (AccessLinkRecord & { useCount: number; useLimit: number; registrationAllowed: boolean; creatorId: string }) | undefined;
  const url = `https://example.com/join#group=${'a'.repeat(43)}`;
  let copied = '';
  let generated = 0;
  let accountInvitationReads = 0;
  const historyOffsets: number[] = [];
  await page.exposeFunction('recordInvitationClipboard', (text: string) => { copied = text; });
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: (text: string) =>
    (window as unknown as { recordInvitationClipboard: (value: string) => Promise<void> }).recordInvitationClipboard(text) } }));
  const group = () => ({ id: 'friends', name: '周末联机', description: '', avatar: '', role: current.id === member.id ? 'MEMBER' : 'OWNER',
    createdAt: date, updatedAt: date, membersCanInvite, membersCanEditProfile, memberCount: 2, members: [] });
  await page.route('**/api/auth/me', route => route.fulfill({ json: current }));
  await page.route('**/api/auth/session', route => route.fulfill({ json: current }));
  await page.route('**/api/auth/options', route => route.fulfill({ json: { initialized: true, mode: 'invite', qqAvailable: false } }));
  await page.route('**/api/system/initialization', route => route.fulfill({ json: { initialized: true } }));
  await page.route('**/api/presence/heartbeat', route => route.fulfill({ status: 204 }));
  await page.route('**/api/auth/account', route => route.fulfill({ json: { administrator: true, ownedGroups: [] } }));
  await page.route('**/api/auth/server-settings', route => route.fulfill({ json: { serverName: '测试服', publicUrlConfigured: true, mediaConfigured: true } }));
  await page.route('**/api/auth/server-management/invitations', route => {
    if (route.request().method() === 'PUT') groupOwnersCanInviteNewAccounts = route.request().postDataJSON().groupOwnersCanInviteNewAccounts;
    return route.fulfill({ json: { groupOwnersCanInviteNewAccounts } });
  });
  await page.route('**/api/groups', route => route.fulfill({ json: [group()] }));
  await page.route('**/api/groups/friends', route => route.fulfill({ json: group() }));
  await page.route('**/api/groups/friends/member-profile-editing', route => {
    membersCanEditProfile = route.request().postDataJSON().membersCanEditProfile;
    return route.fulfill({ json: group() });
  });
  await page.route('**/api/groups/friends/member-invitations', route => {
    membersCanInvite = route.request().postDataJSON().membersCanInvite;
    return route.fulfill({ json: group() });
  });
  await page.route('**/api/groups/friends/account-invitations**', route => {
    accountInvitationReads++;
    const request = route.request();
    if (request.url().endsWith('/policy')) return route.fulfill({ json: { canInviteNewAccounts: groupOwnersCanInviteNewAccounts } });
    if (request.method() === 'POST') {
      if (!link || link.revokedAt || link.creatorId !== current.id || link.registrationAllowed !== groupOwnersCanInviteNewAccounts
          || new URL(request.url()).searchParams.has('replace')) {
        generated++;
        link = { id: 'invitation-' + generated, useCount: 0, useLimit: 10, creatorId: current.id,
          registrationAllowed: groupOwnersCanInviteNewAccounts, kind: 'INVITE', inviteGroupId: 'friends', targetId: null, note: '', createdAt: date,
        expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(), consumedAt: null, revokedAt: null, resultUserId: null, lastFailure: null };
      }
      return route.fulfill({ json: { record: link, url } });
    }
    if (request.method() === 'DELETE') {
      link!.revokedAt = date;
      return route.fulfill({ status: 204 });
    }
    if (request.url().endsWith('/url')) return route.fulfill({ json: { record: link, url } });
    if (!link) return route.fulfill({ json: [] });
    const offset = Number(new URL(request.url()).searchParams.get('offset'));
    historyOffsets.push(offset);
    if (offset === 20 && historyOffsets.length === 2) return route.fulfill({ status: 503 });
    const records = Array.from({ length: 40 }, (_, index) => index === 0 ? { record: link, creatorNickname: current.nickname, usedByNicknames: [] }
      : { record: { ...link, id: String(index), revokedAt: null, useCount: 1, useLimit: 1, consumedAt: date }, creatorNickname: '风铃', usedByNicknames: ['朋友' + index] });
    return route.fulfill({ json: records.slice(offset, offset + 20) });
  });

  const menu = page.getByRole('button', { name: '群组菜单' });
  const invite = page.getByRole('button', { name: '邀请成员', exact: true });
  const invitationSettings = page.getByRole('button', { name: '群组设置', exact: true });
  const manage = page.getByRole('button', { name: '管理成员', exact: true });
  const members = page.getByRole('dialog', { name: '管理成员' });
  const dialog = page.getByRole('dialog', { name: '邀请成员' });
  const settings = page.getByRole('dialog', { name: '群组设置' });
  async function openInvitation() {
    await menu.click();
    await manage.click();
    await invite.click();
  }
  await page.goto('/');
  await menu.click();
  await expect(page.locator('.group-menu-options button')).toHaveText(['编辑资料', '管理成员', '群组设置']);
  await page.locator('.group-menu-options').screenshot({ path: testInfo.outputPath('owner-menu.png'), animations: 'disabled' });
  await invitationSettings.click();
  await expect(settings.getByRole('button', { name: '解散群聊' })).toBeVisible();
  await expect(settings.getByRole('button', { name: '退出群聊' })).toHaveCount(0);
  const options = settings.getByRole('group', { name: '消息通知' });
  await expect(options.getByRole('button', { name: '所有消息' })).toHaveAttribute('aria-pressed', 'true');
  await settings.screenshot({ path: testInfo.outputPath('owner-settings.png'), animations: 'disabled' });
  expect(accountInvitationReads).toBe(0);
  await settings.getByRole('button', { name: '解散群聊' }).click();
  const dissolve = page.getByRole('dialog', { name: '解散群聊' });
  await dissolve.getByLabel('输入群聊名称以确认').fill('周末');
  await expect(dissolve.getByRole('button', { name: '确认解散' })).toBeDisabled();
  await dissolve.getByLabel('输入群聊名称以确认').fill('周末联机');
  await expect(dissolve.getByRole('button', { name: '确认解散' })).toBeEnabled();
  await dissolve.getByRole('button', { name: '取消' }).click();
  await settings.getByRole('button', { name: '解散群聊' }).click();
  await expect(dissolve.getByLabel('输入群聊名称以确认')).toHaveValue('');
  await page.keyboard.press('Escape');
  await settings.getByRole('button', { name: '关闭' }).click();
  await openInvitation();
  await expect(dialog.getByText(/此链接仅限已有本服账号/)).toBeVisible();
  await expect(dialog.getByRole('button', { name: '生成新人邀请链接' })).toHaveCount(0);
  await dialog.getByRole('button', { name: '返回' }).click();
  await members.getByRole('button', { name: '关闭' }).click();
  await expect(menu).toBeFocused();
  current = owner;
  await page.reload();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '服主管理', exact: true }).click();
  const policy = page.getByRole('combobox', { name: '谁可以邀请新人加入服务器' });
  await expect(policy).toHaveValue('owner');
  await policy.selectOption('group-owners');
  await expect(policy).toHaveValue('group-owners');
  await page.locator('.settings-block').filter({ has: policy }).screenshot({ path: testInfo.outputPath('invitation-policy.png'), animations: 'disabled' });
  current = groupOwner;
  await page.reload();
  const readsBeforeInvite = accountInvitationReads;
  await menu.click();
  await invitationSettings.waitFor();
  await page.locator('.group-menu-options').screenshot({ path: testInfo.outputPath('group-menu.png'), animations: 'disabled' });
  await manage.click();
  await invite.click();
  await expect(dialog.locator('header').getByRole('button', { name: '返回', exact: true })).toBeVisible();
  await expect(dialog.getByRole('searchbox')).toHaveCount(0);
  await expect(dialog.getByLabel('通用邀请链接')).toHaveValue(url);
  await expect(dialog.getByText(/新朋友可注册并加入本群/)).toBeVisible();
  await expect(dialog.getByRole('button', { name: '添加', exact: true })).toHaveCount(0);
  await dialog.screenshot({ path: testInfo.outputPath('group-invitations.png'), animations: 'disabled' });
  expect(accountInvitationReads).toBe(readsBeforeInvite + 1);
  await page.setViewportSize({ width: 390, height: 740 });
  await dialog.screenshot({ path: testInfo.outputPath('group-invitations-narrow.png'), animations: 'disabled' });
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(members).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toBeFocused();
  await menu.press('Enter');
  await invitationSettings.press('Enter');
  await expect(settings).toBeFocused();
  await expect(settings.locator('header').getByRole('button', { name: '关闭', exact: true })).toBeVisible();
  await expect(settings.getByRole('searchbox')).toHaveCount(0);
  await expect(settings.getByRole('button', { name: '返回邀请', exact: true })).toHaveCount(0);
  const memberPolicy = settings.getByRole('checkbox', { name: '允许群成员邀请朋友进群' });
  await settings.screenshot({ path: testInfo.outputPath('notifications-narrow.png'), animations: 'disabled' });
  expect(await settings.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await expect(memberPolicy).not.toBeChecked();
  await expectPassiveToggleRow(memberPolicy);
  const editPolicy = settings.getByRole('checkbox', { name: '编辑群组资料' });
  await expect(editPolicy).toBeChecked();
  await expectPassiveToggleRow(editPolicy);
  await editPolicy.click();
  await expect(editPolicy).not.toBeChecked();
  await expect(memberPolicy).not.toBeChecked();
  await memberPolicy.click();
  await expect(memberPolicy).toBeChecked();
  await expect(editPolicy).not.toBeChecked();
  await settings.getByRole('button', { name: '关闭' }).click();
  await openInvitation();
  await expect(dialog.getByLabel('通用邀请链接')).toHaveValue(url);
  expect(copied).toBe('');
  expect(generated).toBe(2);
  await dialog.screenshot({ path: testInfo.outputPath('group-invitation-settings-narrow.png'), animations: 'disabled' });
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await dialog.screenshot({ path: testInfo.outputPath('group-invitation-dialog.png'), animations: 'disabled' });
  await dialog.getByRole('button', { name: '返回' }).click();
  await members.getByRole('button', { name: '关闭' }).click();
  await expect(menu).toBeFocused();
  await openInvitation();
  await dialog.getByRole('button', { name: '复制链接' }).click();
  await expect.poll(() => copied).toBe(url);
  await dialog.getByRole('button', { name: '更换链接' }).click();
  await expect.poll(() => generated).toBe(3);
  await dialog.getByRole('button', { name: '撤销', exact: true }).click();
  await dialog.getByRole('button', { name: '确认撤销' }).click();
  await expect(dialog.getByRole('button', { name: '生成邀请链接' })).toBeVisible();
  await dialog.getByRole('button', { name: '邀请记录' }).click();
  await expect(dialog.getByText(/^已撤销/)).toBeVisible();
  const history = dialog.locator('.group-invitation-history');
  await expect(history.locator('.group-invitation-record')).toHaveCount(20);
  await history.evaluate(el => el.scrollTop = el.scrollHeight);
  await expect(history.locator('.group-invitation-record')).toHaveCount(40);
  await history.evaluate(el => el.scrollTop = el.scrollHeight);
  await expect.poll(() => historyOffsets).toEqual([0, 20, 20, 40]);
  await dialog.screenshot({ path: testInfo.outputPath('history.png'), animations: 'disabled' });
  expect(historyOffsets).toEqual([0, 20, 20, 40]);
  await dialog.getByRole('button', { name: '返回' }).click();
  await members.getByRole('button', { name: '关闭' }).click();
  expect(generated).toBe(3);

  current = member;
  await page.reload();
  await menu.click();
  await expect(manage).toHaveCount(0);
  await invitationSettings.click();
  await expect(settings.getByRole('button', { name: '退出群聊' })).toBeVisible();
  await expect(settings.getByText(/转让群主|解散群聊/)).toHaveCount(0);
  await expect(settings.getByText('仅群主可修改')).toBeVisible();
  await expect(memberPolicy).toBeChecked();
  await expect(memberPolicy).toBeDisabled();
  await expect(editPolicy).not.toBeChecked();
  await expect(editPolicy).toBeDisabled();
  await expect(options.getByRole('button', { name: '仅 @ 和回复' })).toHaveAttribute('aria-pressed', 'true');
  await settings.screenshot({ path: testInfo.outputPath('member-settings.png'), animations: 'disabled' });
  const muted = options.getByRole('button', { name: '免打扰' });
  const opacity = () => settings.locator('button, input').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).opacity));
  const before = await opacity();
  try {
    await muted.click();
    await expect.poll(() => saveCount).toBe(1);
    await settings.screenshot({ path: testInfo.outputPath('notification-saving.png'), animations: 'disabled' });
    expect(await opacity()).toEqual(before);
    await expect(muted).toHaveAttribute('aria-pressed', 'true');
    await muted.press('ArrowLeft');
    await expect(muted).toHaveAttribute('aria-pressed', 'true');
    expect(saveCount).toBe(1);
  } finally { finishSave(); }
  await expect.poll(() => notificationModes.get(member.id)).toBe('MUTED');
  await expect(settings).not.toHaveAttribute('aria-busy', 'true');
  await expect(muted).toHaveAttribute('aria-pressed', 'true');
  await options.getByRole('button', { name: '所有消息' }).click();
  await expect(settings.getByText('群组或成员资格已变化，无法修改消息通知。')).toBeVisible();
  await expect(muted).toHaveAttribute('aria-pressed', 'true');
  expect(notificationModes.get(groupOwner.id)).toBe('ALL');
  expect(notificationModes.get(member.id)).toBe('MUTED');
  await settings.getByRole('button', { name: '关闭' }).click();
  await menu.click();
  await invite.click();
  await expect(dialog.getByLabel('通用邀请链接')).toHaveValue(url);
  await expect(dialog.getByRole('button', { name: '生成新人邀请链接' })).toHaveCount(0);
  await expect(dialog.getByRole('checkbox')).toHaveCount(0);
  await expect(dialog.getByRole('searchbox')).toHaveCount(0);
  await dialog.screenshot({ path: testInfo.outputPath('member-invitations-narrow.png'), animations: 'disabled' });
});

test('服主可开通建群、停用恢复群组、确认解散及封禁解封', async ({ page }, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const owner = { id: 'owner', nickname: '服主', avatar: '', administrator: true };
  const timestamp = '2026-12-06T11:00:00Z';
  const avatar = `data:image/png;base64,${readFileSync(new URL('../src/preview/assets/stardew.png', import.meta.url), 'base64')}`;
  const groups: ManagedGroup[] = [
    { id: 'friends', name: '周末联机', avatar, restrictedOwnerId: 'member', storedBytes: 2097152, ownerNickname: '风铃', ownerAvatar: '', memberCount: 8, createdAt: timestamp, suspendedAt: null, suspensionReason: null },
    { id: 'drawing', name: '一起画画', avatar: '', ownerNickname: '小满', ownerAvatar: '', memberCount: 5, createdAt: timestamp, suspendedAt: timestamp, suspensionReason: 'SERVICE_ENDED' },
  ];
  const members: ManagedMember[] = [
    { ...owner, createdAt: timestamp, freeGroupSlots: 0, usedGroupSlots: 0, bannedAt: null, deletedAt: null },
    { id: 'member', nickname: '风铃', avatar: '', administrator: false, createdAt: timestamp, freeGroupSlots: 0, usedGroupSlots: 0, bannedAt: null, deletedAt: null },
    { id: 'closed', nickname: '账号已注销', avatar: '', administrator: false, createdAt: timestamp, freeGroupSlots: 0, usedGroupSlots: 0, bannedAt: null, deletedAt: timestamp },
  ];
  const events = new Map<string, ManagementEvent[]>();
  let canCreate = false;
  const record = (id: string, action: string) => events.set(id, [{ actorNickname: owner.nickname, action, createdAt: timestamp }, ...(events.get(id) ?? [])]);
  await page.route('**/api/auth/me', route => route.fulfill({ json: owner }));
  await page.route('**/api/auth/session', route => route.fulfill({ json: owner }));
  await page.route('**/api/auth/options', route => route.fulfill({ json: { initialized: true, mode: 'invite', qqAvailable: false } }));
  await page.route('**/api/system/initialization', route => route.fulfill({ json: { initialized: true } }));
  await page.route('**/api/groups', route => route.fulfill({ json: [] }));
  await page.route('**/api/auth/account', route => route.fulfill({ json: { administrator: true, ownedGroups: [] } }));
  await page.route('**/api/auth/server-settings', route => route.fulfill({ json: { serverName: '测试服', publicUrlConfigured: true, mediaConfigured: true } }));
  await page.route('**/api/auth/server-management/**', route => {
    const request = route.request();
    const url = new URL(request.url());
    const [resource, id, detail] = url.pathname.split('/').slice(4);
    if (resource === 'overview') return route.fulfill({ json: {
      totals: { accounts: 18, groups: 2, storedBytes: 128 * 1024 ** 2 }, pendingRetry: false,
      media: { voice: 4, shares: 1, sampledAt: timestamp },
      days: [{ day: '2026-12-06', activeAccounts: 13, uploadedBytes: 8388608, downloadedBytes: 87 * 1024 ** 2, peakVoice: 7, peakShares: 2 },
        { day: '2026-12-05', activeAccounts: 8, uploadedBytes: 0, downloadedBytes: 2097152, peakVoice: null, peakShares: null }],
    } });
    if (resource === 'history') return route.fulfill({ json: {
      items: [
        { actor: '小鹿', target: '周末联机', targetId: 'friends', action: 'JOIN_GROUP', related: '风铃', relatedId: 'member', createdAt: timestamp },
        { actor: '风铃', target: '周末联机', targetId: 'friends', action: 'CREATE_INVITE', createdAt: timestamp },
        { actor: '服主', target: '风铃', targetId: 'member', action: 'SET_GROUP_SLOTS', reason: '0 → 2', createdAt: timestamp },
      ], hasMore: false,
    } });
    if (resource === 'creation') {
      if (request.method() === 'PUT') canCreate = request.postDataJSON().membersCanCreateGroups;
      return route.fulfill({ json: { membersCanCreateGroups: canCreate } });
    }
    if (resource === 'events') return route.fulfill({ json: events.get(id) ?? [] });
    if (!id) {
      const search = url.searchParams.get('search') ?? '';
      const items = resource === 'groups' ? groups.filter(group => group.name.includes(search)) : members.filter(member => member.nickname.includes(search));
      const offset = Number(url.searchParams.get('offset'));
      return route.fulfill({ json: { items: items.slice(offset, offset + 30), hasMore: items.length > offset + 30 } });
    }
    if (resource === 'groups') {
      const group = groups.find(item => item.id === id)!;
      if (detail === 'handover') {
        expect(request.postDataJSON()).toEqual({ ownerId: 'member', memberId: 'next', confirmation: group.name });
        group.ownerNickname = '小鹿';
        group.restrictedOwnerId = null;
      } else if (detail === 'suspension') {
        const suspended = request.method() === 'PUT';
        group.suspendedAt = suspended ? timestamp : null;
        group.suspensionReason = suspended ? request.postDataJSON().reason as SuspensionReason : null;
        record(id, suspended ? 'SUSPEND_GROUP' : 'RESUME_GROUP');
      } else {
        expect(request.postDataJSON().confirmation).toBe(group.name);
        groups.splice(groups.indexOf(group), 1);
      }
    } else {
      const member = members.find(item => item.id === id)!;
      if (detail === 'restriction') {
        const restricted = request.method() === 'PUT';
        if (restricted) expect(request.postDataJSON()).toEqual({ reason: '等待复核', downloadsBlocked: true });
        member.restrictionReason = restricted ? '等待复核' : null;
        member.downloadsBlocked = restricted;
        member.appeal = restricted ? '请复核我的情况。' : null;
        return route.fulfill({ status: 204 });
      }
      if (detail === 'group-slots') {
        expect(request.postDataJSON()).toEqual({ expected: 0, available: 2 });
        member.freeGroupSlots = 2;
        return route.fulfill({ status: 204 });
      }
      const banned = request.method() === 'PUT';
      member.bannedAt = banned ? timestamp : null;
      record(id, banned ? 'BAN_MEMBER' : 'UNBAN_MEMBER');
    }
    return route.fulfill({ status: 204 });
  });

  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '服主管理', exact: true }).click();
  const creation = page.getByRole('checkbox', { name: '允许普通成员创建群聊' });
  await expect(creation).not.toBeChecked();
  await expectPassiveToggleRow(creation);
  await creation.evaluate(input => {
    input.addEventListener('transitionend', event => {
      if (event instanceof TransitionEvent && event.pseudoElement === '::after' && event.propertyName === 'transform' && event.elapsedTime > 0) {
        input.setAttribute('data-slide-ended', String(input.matches(':checked')));
      }
    });
  });
  await creation.click();
  await expect(creation).toBeChecked();
  await expect(creation).toHaveAttribute('data-slide-ended', 'true');
  await creation.press('Space');
  await expect(creation).not.toBeChecked();
  await expect(creation).toHaveAttribute('data-slide-ended', 'false');
  await page.locator('.settings-block').filter({ has: creation }).screenshot({ path: testInfo.outputPath('server-management-entry.png'), animations: 'disabled' });

  for (const title of ['运行统计', '管理记录']) {
    await page.getByRole('button', { name: title, exact: true }).click();
    const panel = page.getByRole('dialog', { name: title });
    if (title === '运行统计') {
      await expect(panel.getByText(/18 个账号/)).toBeVisible();
      await expect(panel.getByText('87 MiB')).toBeVisible();
      await expect(panel.getByText('—')).toHaveCount(2);
    } else await expect(panel.getByText(/邀请人 风铃/)).toBeVisible();
    await panel.screenshot({ path: testInfo.outputPath(title === '运行统计' ? 'overview.png' : 'history.png'), animations: 'disabled' });
    await panel.getByRole('button', { name: '关闭' }).click();
  }
  await page.getByRole('button', { name: '群组管理', exact: true }).click();
  const groupDialog = page.getByRole('dialog', { name: '群组管理' });
  const groupAvatar = groupDialog.locator('.management-group-avatar img');
  await expect(groupAvatar).toHaveAttribute('src', avatar);
  await expect.poll(() => groupAvatar.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  await expect(groupDialog.locator('.management-group-avatar svg')).toHaveCount(1);
  await expect(groupDialog.getByText('解散群聊', { exact: true })).toHaveCount(0);
  await groupDialog.getByRole('button', { name: '展开详情，周末联机' }).click();
  await groupDialog.getByRole('button', { name: '停用群组', exact: true }).click();
  await groupDialog.getByLabel('停用原因').selectOption('SERVICE_ENDED');
  await groupDialog.getByRole('button', { name: '确认停用群组' }).click();
  await expect(groupDialog.getByText(/停用 · 服务到期/)).toBeVisible();
  await expect(groupDialog.getByText(/服主.*停用群组/)).toBeVisible();
  await groupDialog.screenshot({ path: testInfo.outputPath('server-management-groups.png'), animations: 'disabled' });
  await groupDialog.getByRole('button', { name: '恢复群组', exact: true }).click();
  await groupDialog.getByRole('button', { name: '确认恢复群组' }).click();
  await expect(groupDialog.getByText('群组已恢复。')).toBeVisible();
  await groupDialog.getByRole('button', { name: '交接群主', exact: true }).click();
  await groupDialog.getByLabel('接任成员账号 ID').fill('next');
  await expect(groupDialog.getByRole('button', { name: '确认交接群主' })).toBeDisabled();
  await groupDialog.getByLabel('输入完整群名确认').fill('周末联机');
  await groupDialog.getByRole('button', { name: '确认交接群主' }).click();
  await expect(groupDialog.getByText(/群主 小鹿/)).toBeVisible();
  await groupDialog.getByRole('button', { name: '解散群聊', exact: true }).click();
  const confirm = groupDialog.getByRole('button', { name: '确认解散群聊' });
  await expect(confirm).toBeDisabled();
  await groupDialog.getByLabel('输入完整群名确认').fill('周末联');
  await expect(confirm).toBeDisabled();
  await groupDialog.getByLabel('输入完整群名确认').fill('周末联机');
  await expect(confirm).toBeEnabled();
  await page.setViewportSize({ width: 390, height: 740 });
  await groupDialog.screenshot({ path: testInfo.outputPath('server-management-dissolve-narrow.png'), animations: 'disabled' });
  await confirm.click();
  await expect(groupDialog.getByText('周末联机', { exact: true })).toHaveCount(0);
  await groupDialog.getByRole('button', { name: '关闭' }).click();

  let release!: () => void;
  const firstBatch = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/server-management/members?*', async route => {
    await firstBatch;
    await route.fallback();
  }, { times: 1 });
  await page.getByRole('button', { name: '成员管理', exact: true }).click();
  const memberDialog = page.getByRole('dialog', { name: '成员管理' });
  const search = memberDialog.getByRole('searchbox', { name: '搜索成员' });
  await expect(memberDialog.getByText('正在读取…')).toBeVisible();
  const bounds = await memberDialog.boundingBox();
  const inputBounds = await search.boundingBox();
  release();
  await expect(memberDialog.getByText('风铃', { exact: true })).toBeVisible();
  expect(await memberDialog.boundingBox()).toEqual(bounds);
  expect(await search.boundingBox()).toEqual(inputBounds);
  await memberDialog.getByRole('button', { name: '展开详情，服主' }).click();
  await expect(memberDialog.getByRole('button', { name: '封禁本服账号' })).toHaveCount(0);
  await memberDialog.getByRole('button', { name: '展开详情，风铃' }).click();
  await memberDialog.getByRole('button', { name: '建群额度', exact: true }).click();
  await memberDialog.getByLabel('可用额度').fill('2');
  await memberDialog.screenshot({ path: testInfo.outputPath('member-slots.png'), animations: 'disabled' });
  await memberDialog.getByRole('button', { name: '确认调整额度' }).click();
  await expect(memberDialog.getByText('建群额度 · 可用 2 · 已用 0')).toBeVisible();
  await memberDialog.getByRole('button', { name: '限制使用', exact: true }).click();
  await memberDialog.getByLabel('限制原因').fill('等待复核');
  await memberDialog.getByText('同时暂停附件下载', { exact: true }).click();
  await expect(memberDialog.getByLabel('同时暂停附件下载')).not.toBeChecked();
  await memberDialog.getByLabel('同时暂停附件下载').check();
  await memberDialog.screenshot({ path: testInfo.outputPath('restrict.png'), animations: 'disabled' });
  await memberDialog.getByRole('button', { name: '确认限制使用' }).click();
  await expect(memberDialog.getByText('申诉 · 请复核我的情况。')).toBeVisible();
  await memberDialog.screenshot({ path: testInfo.outputPath('review-appeal.png'), animations: 'disabled' });
  await memberDialog.getByRole('button', { name: '解除限制', exact: true }).click();
  await memberDialog.getByRole('button', { name: '确认解除限制' }).click();
  await expect(memberDialog.getByText('待看申诉')).toHaveCount(0);
  await memberDialog.getByRole('button', { name: '封禁本服账号', exact: true }).click();
  await memberDialog.getByRole('button', { name: '确认封禁本服账号' }).click();
  await expect(memberDialog.getByText('已封禁', { exact: true })).toBeVisible();
  await expect(memberDialog.getByText(/服主.*封禁账号/)).toBeVisible();
  await memberDialog.screenshot({ path: testInfo.outputPath('server-management-members-narrow.png'), animations: 'disabled' });
  expect(await memberDialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await memberDialog.getByRole('button', { name: '解除本服封禁', exact: true }).click();
  await memberDialog.getByRole('button', { name: '确认解除本服封禁' }).click();
  await expect(memberDialog.getByText('已封禁', { exact: true })).toHaveCount(0);
  members.push(...Array.from({ length: 31 }, (_, i) => ({ ...members[1]!, id: `guest-${i}`, nickname: `访客${i}` })));
  await search.fill('访客');
  await search.press('Enter');
  await expect(memberDialog.getByText('访客0', { exact: true })).toBeVisible();
  await search.fill('风铃');
  const batches: string[] = [];
  await page.route('**/server-management/members?*', route => {
    const params = new URL(route.request().url()).searchParams;
    batches.push(params.get('search') + ':' + params.get('offset'));
    return route.fallback();
  });
  const list = memberDialog.locator('.management-list');
  await expect(memberDialog.getByRole('button', { name: '下一页' })).toHaveCount(0);
  await list.evaluate(node => {
    node.scrollTop = node.scrollHeight - node.clientHeight - 180;
    node.dispatchEvent(new Event('scroll'));
    node.dispatchEvent(new Event('scroll'));
  });
  await expect(memberDialog.getByText('访客30', { exact: true })).toBeVisible();
  await expect(search).toHaveValue('风铃');
  await expect(list.locator('article')).toHaveCount(31);
  expect(await memberDialog.boundingBox()).toEqual(bounds);
  expect(await search.boundingBox()).toEqual(inputBounds);
  expect(await list.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
  await list.evaluate(node => { node.scrollTop = node.scrollHeight; });
  await memberDialog.screenshot({ path: testInfo.outputPath('member-search-draft.png'), animations: 'disabled' });
  await memberDialog.getByRole('button', { name: '搜索', exact: true }).click();
  await expect(memberDialog.getByText('风铃', { exact: true })).toBeVisible();
  await expect(memberDialog.getByRole('button', { name: '上一页' })).toHaveCount(0);
  expect(await list.evaluate(node => node.scrollTop)).toBe(0);
  expect(batches).toEqual(['访客:30', '风铃:0']);

  let failures = 0;
  await page.route('**/server-management/members?*', route => {
    failures++;
    return route.fulfill({ status: 503, json: { detail: '暂时不可用' } });
  });
  await search.fill('不存在');
  await search.press('Enter');
  await expect(memberDialog.getByText('列表加载失败，请关闭窗口后重新打开。')).toBeVisible();
  expect(failures).toBe(2);
  expect(await memberDialog.boundingBox()).toEqual(bounds);
  await expect(memberDialog.getByRole('button', { name: '重试' })).toHaveCount(0);
  await expect(memberDialog.getByText('账号已注销', { exact: true })).toHaveCount(0);
});

test('邀请模式不展示测试密码注册入口', async ({ page }) => {
  await page.route('**/api/auth/options', (route) => route.fulfill({ json: { mode: 'invite', qqAvailable: false, initialized: true } }));
  await page.route('**/api/auth/me', (route) => route.fulfill({ status: 401, json: { detail: '请先登录' } }));
  await page.goto('/');
  await expect(page.getByText('使用服主分享的邀请链接即可加入。', { exact: false })).toBeVisible();
  await expect(page.getByLabel('用户名', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('密码', { exact: true })).toHaveCount(0);
});

test('账号受限仍可查看说明和提交申诉', async ({ page }, testInfo) => {
  const user = { id: 'member', nickname: '风铃', avatar: '', administrator: false };
  await page.route('**/api/auth/options', route => route.fulfill({ json: { initialized: true, mode: 'invite' } }));
  await page.route('**/api/auth/me', route => route.fulfill({ json: user }));
  await page.route('**/api/auth/session', route => route.fulfill({ json: { ...user, restrictionReason: '等待复核', downloadsBlocked: true } }));
  await page.route('**/api/groups', route => route.fulfill({ json: [] }));
  await page.route('**/api/auth/account', route => route.fulfill({ json: { administrator: false, ownedGroups: [] } }));
  await page.route('**/api/auth/appeal', route => {
    expect(route.request().method()).toBe('PUT');
    expect(route.request().postDataJSON()).toEqual({ message: '请复核我的情况。' });
    return route.fulfill({ status: 204 });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(page.getByText('限制原因 · 等待复核')).toBeVisible();
  await page.getByLabel('申诉说明').fill('请复核我的情况。');
  await page.locator('form').filter({ hasText: '提交申诉' }).screenshot({ path: testInfo.outputPath('appeal.png'), animations: 'disabled' });
  await page.getByRole('button', { name: '提交申诉' }).click();
  await expect(page.getByText('已提交给服主。')).toBeVisible();
});

test('QQ 关闭时保留已有绑定，慢刷新和暂时失败保留已确认昵称', async ({ page }, testInfo) => {
  const user = { id: 'member', nickname: '成员', avatar: '', signature: '', administrator: false };
  let available = false;
  let bound = false;
  let bindingFailed = false;
  let optionsFailed = false;
  let bindingReads = 0;
  let bindingGate: Promise<void> | undefined;
  await page.route('**/api/auth/options', route => route.fulfill(optionsFailed
    ? { status: 503, json: { detail: '无法读取登录方式' } }
    : { json: { mode: 'invite', qqAvailable: available, initialized: true } }));
  await page.route('**/api/auth/me', route => route.fulfill({ json: user }));
  await page.route('**/api/auth/session', route => route.fulfill({ json: user }));
  await page.route('**/api/groups', route => route.fulfill({ json: [] }));
  await page.route('**/api/presence/heartbeat', route => route.fulfill({ status: 204 }));
  await page.route('**/api/auth/account', route => route.fulfill({ json: {
    administrator: false, ownedGroups: [], incomingTransfer: null, transferTargetId: null,
  } }));
  await page.route('**/api/auth/qq/binding', async route => {
    bindingReads++;
    await bindingGate;
    return route.fulfill(bindingFailed ? { status: 503, json: { detail: '无法读取 QQ 绑定状态' } }
      : { json: { bound, nickname: bound ? '朋友' : '' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const account = page.locator('.account-settings');
  await expect(account.getByText('绑定第三方账号', { exact: true })).toHaveCount(0);
  await expect(account.getByText(/未开启 QQ|查看 QQ 绑定说明/)).toHaveCount(0);
  await expect.poll(() => bindingReads).toBe(1);

  async function reopen() {
    await page.getByRole('button', { name: '快捷键', exact: true }).click();
    await page.getByRole('button', { name: '账号设置', exact: true }).click();
  }
  available = true;
  await reopen();
  await expect(account.getByRole('button', { name: '绑定 QQ', exact: true })).toBeEnabled();
  bound = true;
  await reopen();
  await expect(account.getByText('已绑定 QQ · 朋友', { exact: true })).toBeVisible();
  await expect(account.getByRole('button', { name: '绑定 QQ', exact: true })).toHaveCount(0);

  let release!: () => void;
  bindingGate = new Promise(resolve => { release = resolve; });
  const readsBeforeSwitch = bindingReads;
  const logout = account.getByRole('button', { name: '退出登录', exact: true });
  const before = await logout.boundingBox();
  await reopen();
  await expect.poll(() => bindingReads).toBe(readsBeforeSwitch + 1);
  await reopen();
  await expect(account.getByText('已绑定 QQ · 朋友', { exact: true })).toBeVisible();
  expect(await logout.boundingBox()).toEqual(before);
  expect(bindingReads).toBe(readsBeforeSwitch + 1);
  await account.screenshot({ path: testInfo.outputPath('qq-binding-refresh.png'), animations: 'disabled' });
  bindingFailed = true;
  release();
  bindingGate = undefined;
  await expect(account.getByText('无法读取 QQ 绑定状态（当前显示上次结果）')).toBeVisible();
  await expect(account.getByText('已绑定 QQ · 朋友', { exact: true })).toBeVisible();
  await expect(account.getByRole('button', { name: '绑定 QQ', exact: true })).toHaveCount(0);
  bindingFailed = false;
  await account.getByRole('button', { name: '重试', exact: true }).click();
  await expect(account.getByRole('button', { name: '重试', exact: true })).toHaveCount(0);
  await expect(account.getByText('已绑定 QQ · 朋友', { exact: true })).toBeVisible();

  optionsFailed = true;
  await reopen();
  await expect(account.getByText('无法读取登录方式（当前显示上次结果）')).toBeVisible();
  await expect(account.getByText('已绑定 QQ · 朋友', { exact: true })).toBeVisible();
  optionsFailed = false;
  available = false;
  const readsBeforeRetry = bindingReads;
  await account.getByRole('button', { name: '重试', exact: true }).click();
  await expect(account.getByText('无法读取登录方式', { exact: true })).toHaveCount(0);
  await expect(account.getByText('已绑定 QQ · 朋友', { exact: true })).toBeVisible();
  expect(bindingReads).toBe(readsBeforeRetry + 1);
});

test('账号设置可取消、重试并解除 QQ 绑定，保留当前会话', async ({ page }, testInfo) => {
  const user = { id: 'member', nickname: '成员', avatar: '', signature: '', administrator: false };
  const revision = '6736f580-4579-11ee-be56-0242ac120002';
  let bound = true;
  let available = true;
  let deletes = 0;
  await page.route('**/api/auth/options', route => route.fulfill({ json: { mode: 'invite', qqAvailable: available, initialized: true } }));
  await page.route('**/api/auth/me', route => route.fulfill({ json: user }));
  await page.route('**/api/auth/session', route => route.fulfill({ json: user }));
  await page.route('**/api/groups', route => route.fulfill({ json: [] }));
  await page.route('**/api/presence/heartbeat', route => route.fulfill({ status: 204 }));
  await page.route('**/api/auth/account', route => route.fulfill({ json: {
    administrator: false, ownedGroups: [], incomingTransfer: null, transferTargetId: null,
  } }));
  await page.route('**/api/auth/qq/binding', route => {
    if (route.request().method() === 'DELETE') {
      expect(route.request().postDataJSON()).toEqual({ revision });
      if (++deletes === 1) return route.fulfill({ status: 503, json: { detail: '解除失败，请重试' } });
      bound = false;
    }
    return route.fulfill({ json: { bound, nickname: bound ? '朋友的 QQ' : '', revision: bound ? revision : null } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const account = page.locator('.account-settings');
  const unlink = account.getByRole('button', { name: '解除绑定', exact: true });
  await expect(unlink).toBeEnabled();
  const logout = await account.getByRole('button', { name: '退出登录', exact: true }).boundingBox();
  expect(await unlink.boundingBox()).toMatchObject({ x: logout!.x, width: logout!.width, height: logout!.height });
  await account.screenshot({ path: testInfo.outputPath('qq-unlink-account.png'), animations: 'disabled' });
  await unlink.click();
  const dialog = page.getByRole('dialog', { name: '解除 QQ 绑定？' });
  await expect(dialog).toContainText('联系服主获取恢复链接');
  await dialog.screenshot({ path: testInfo.outputPath('qq-unlink-confirm.png'), animations: 'disabled' });
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(dialog).toHaveCount(0);
  expect(deletes).toBe(0);
  available = false;
  await page.getByRole('button', { name: '快捷键', exact: true }).click();
  await page.getByRole('button', { name: '账号设置', exact: true }).click();
  await unlink.click();
  await dialog.getByRole('button', { name: '解除绑定', exact: true }).click();
  await expect(dialog.getByText('解除失败，请重试')).toBeVisible();
  await dialog.getByRole('button', { name: '解除绑定', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('已解除 QQ 绑定。', { exact: true })).toBeVisible();
  await expect(account.getByRole('button', { name: '退出登录', exact: true })).toBeVisible();
  await expect(unlink).toHaveCount(0);
  await expect(account.getByRole('button', { name: '绑定 QQ', exact: true })).toHaveCount(0);
  expect(deletes).toBe(2);
});

test('服主确认解绑 QQ 保留当前登录并提醒终端登录', async ({ page }, testInfo) => {
  const owner = { id: 'owner', nickname: '服主', avatar: '', signature: '', administrator: true };
  let deletes = 0;
  await page.route('**/api/auth/options', route => route.fulfill({ json: { mode: 'invite', qqAvailable: true, initialized: true } }));
  await page.route('**/api/auth/me', route => route.fulfill({ json: owner }));
  await page.route('**/api/auth/session', route => route.fulfill({ json: owner }));
  await page.route('**/api/groups', route => route.fulfill({ json: [] }));
  await page.route('**/api/presence/heartbeat', route => route.fulfill({ status: 204 }));
  await page.route('**/api/auth/account', route => route.fulfill({ json: {
    administrator: true, ownedGroups: [], incomingTransfer: null, transferTargetId: null,
  } }));
  await page.route('**/api/auth/qq/binding', route => {
    if (route.request().method() === 'DELETE') {
      expect(route.request().postDataJSON()).toEqual({ revision: '6736f580-4579-11ee-be56-0242ac120002' });
      deletes++;
      return route.fulfill({ json: { bound: false, nickname: '' } });
    }
    return route.fulfill({ json: { bound: true, nickname: '服主的 QQ', revision: '6736f580-4579-11ee-be56-0242ac120002' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.locator('.account-settings').getByRole('button', { name: '解除绑定', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '解除 QQ 绑定？' });
  await expect(dialog).toContainText('当前登录会保留');
  await expect(dialog).toContainText('服务器终端');
  await dialog.screenshot({ path: testInfo.outputPath('owner-unlink.png'), animations: 'disabled' });
  expect(deletes).toBe(0);
  await dialog.getByRole('button', { name: '解除绑定', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.account-settings')).toBeVisible();
  expect(deletes).toBe(1);
});

test('服主权限首次留位，切回保留确认值，合并慢查询并在撤权后清空', async ({ page }) => {
  // 比较加载前后的占位，避免把设置页入场位移算作布局变化。
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.clock.install();
  const owner = { id: 'owner', nickname: '服主', avatar: '', administrator: true };
  await page.route('**/api/auth/me', route => route.fulfill({ json: owner }));
  await page.route('**/api/auth/session', route => route.fulfill({ json: owner }));
  await page.route('**/api/auth/options', route => route.fulfill({ json: { initialized: true, mode: 'invite' } }));
  await page.route('**/api/groups', route => route.fulfill({ json: [] }));
  await page.route('**/api/auth/server-settings', route => route.fulfill({ json: { serverName: '测试服' } }));
  let release!: () => void;
  let gate = new Promise<void>(resolve => { release = resolve; });
  let reads = 0;
  let status = 200;
  await page.route('**/api/auth/server-management/*', async route => {
    if (route.request().method() === 'PUT') {
      const detail = route.request().url().endsWith('/creation') ? '建群权限保存失败' : '邀请权限保存失败';
      return route.fulfill({ status: 409, json: { detail } });
    }
    reads++;
    await gate;
    const key = route.request().url().endsWith('/creation') ? 'membersCanCreateGroups' : 'groupOwnersCanInviteNewAccounts';
    await route.fulfill({ status, json: status === 200 ? { [key]: true } : { detail: '权限读取失败' } });
  });
  const tab = (name: string) => page.getByRole('button', { name, exact: true }).click();
  const creation = page.getByRole('checkbox', { name: '允许普通成员创建群聊' });
  const invitations = page.getByRole('combobox', { name: '谁可以邀请新人加入服务器' });
  await page.goto('/');
  await tab('设置');
  expect(reads).toBe(0);
  await tab('服主管理');
  const policyRow = page.locator('.owner-settings .invitation-policy');
  await expect(policyRow).toBeVisible();
  const position = await policyRow.boundingBox();
  await expect(creation).toHaveCount(0);
  await expect(invitations).toBeHidden();
  await expect.poll(() => reads).toBe(2);
  await page.clock.fastForward(1200);
  await expect(page.locator('.owner-settings')).not.toContainText(/读取中|正在读取|—/);
  expect(await policyRow.boundingBox()).toEqual(position);
  release();
  await expect(creation).toBeChecked();
  await expect(invitations).toHaveValue('group-owners');
  expect(await policyRow.boundingBox()).toEqual(position);
  gate = new Promise(resolve => { release = resolve; });
  for (let i = 0; i < 2; i++) {
    await tab('快捷键');
    await tab('服主管理');
    await expect(creation).toBeDisabled();
    await expect(creation).toBeChecked();
    await expect(invitations).toBeDisabled();
    await expect(invitations).toHaveValue('group-owners');
  }
  await expect.poll(() => reads).toBe(4);
  status = 503;
  release();
  await expect(page.getByText('权限读取失败（当前显示上次结果）')).toHaveCount(2);
  await expect(creation).toBeChecked();
  await expect(invitations).toHaveValue('group-owners');
  expect(reads).toBe(4);
  await creation.click();
  await invitations.selectOption('owner');
  await expect(page.getByText('建群权限保存失败')).toBeVisible();
  await expect(page.getByText('邀请权限保存失败')).toBeVisible();
  await expect(page.getByText('权限读取失败（当前显示上次结果）')).toHaveCount(0);
  await expect(creation).toBeChecked();
  await expect(invitations).toHaveValue('group-owners');
  status = 200;
  await tab('重新读取建群权限');
  await expect(page.getByText('建群权限保存失败')).toHaveCount(0);
  await expect(page.getByText('邀请权限保存失败')).toBeVisible();
  await tab('快捷键');
  await tab('服主管理');
  await expect(invitations).toBeEnabled();
  await expect(page.getByText('邀请权限保存失败')).toHaveCount(0);
  status = 403;
  await tab('快捷键');
  await tab('服主管理');
  await expect(page.getByText('权限读取失败', { exact: true })).toBeVisible();
  await expect(creation).toHaveCount(0);
  await expect(invitations).toHaveCount(0);
});

test('服主摘要与日志跨栏目复用，重开、错误及撤权后仅展示有效数据', async ({ page }, testInfo) => {
  await page.clock.install();
  const owner = { id: 'preview-owner', nickname: '服主', avatar: '', administrator: true };
  await page.route('**/api/auth/me', route => route.fulfill({ json: owner }));
  await page.route('**/api/auth/session', route => route.fulfill({ json: owner }));
  await page.route('**/api/auth/options', route => route.fulfill({ json: { initialized: true, mode: 'invite', qqAvailable: false } }));
  await page.route('**/api/groups', route => route.fulfill({ json: [] }));
  await page.route('**/api/auth/account', route => route.fulfill({ json: { administrator: true, ownedGroups: [] } }));
  let summaryReads = 0;
  let reportsReads = 0;
  let summaryCode = 200;
  let reportsCode = 200;
  let name = '旧名称';
  let reports = [{ id: 'sample-report', userId: 'first', nickname: '上传成员', byteSize: 1024, uploadedAt: '2026-11-01T09:00:00Z' }];
  let release!: () => void;
  let gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/auth/server-settings', async route => {
    summaryReads++;
    await gate;
    await route.fulfill({ status: summaryCode, json: summaryCode === 200 ? { serverName: name, publicUrlConfigured: true, mediaConfigured: true } : { detail: '配置刷新失败' } });
  });
  await page.route('**/api/diagnostics/reports', async route => {
    reportsReads++;
    await gate;
    await route.fulfill({ status: reportsCode, json: reportsCode === 200 ? reports : { detail: '日志读取失败' } });
  });
  const tab = (name: string) => page.getByRole('button', { name, exact: true });
  const values = page.locator('.owner-status dd');
  await page.goto('/');
  await tab('设置').click();
  expect(summaryReads).toBe(0);
  await tab('服主管理').click();
  await expect.poll(() => summaryReads).toBe(1);
  await page.clock.fastForward(1200);
  await expect(values).toHaveText(['', '', '']);
  await expect(page.getByText('还没有成员上传日志。')).toHaveCount(0);
  release();
  await expect(values.first()).toHaveText(name);
  expect(reportsReads).toBe(0);
  const advanced = tab('高级配置');
  const before = await advanced.boundingBox();
  gate = new Promise(resolve => { release = resolve; });
  await tab('快捷键').click();
  await tab('服主管理').click();
  await expect.poll(() => summaryReads).toBe(2);
  await expect(values.first()).toHaveText(name);
  await page.waitForTimeout(1200);
  expect(await advanced.boundingBox()).toEqual(before);
  expect(reportsReads).toBe(0);
  name = '新名称'; release();
  await expect(values.first()).toHaveText(name);
  await tab('查看收到的日志').click();
  const dialog = page.getByRole('dialog', { name: '日志管理器' });
  await expect(dialog.getByText('上传成员', { exact: true })).toBeVisible();
  reports = [
    { id: 'c', userId: 'second', nickname: '同名', byteSize: 32, uploadedAt: '2026-11-03T09:00:00Z' },
    { id: 'b', userId: 'first', nickname: '同名', byteSize: 32, uploadedAt: '2026-11-02T09:00:00Z' },
    { id: 'a', userId: 'first', nickname: '同名', byteSize: 32, uploadedAt: '2026-11-01T09:00:00Z' },
  ];
  await tab('刷新').click();
  await expect(dialog.getByText('同名', { exact: true })).toHaveCount(3);
  expect(await dialog.locator('time').evaluateAll(times => times.map(time => time.getAttribute('datetime')))).toEqual(reports.map(report => report.uploadedAt));
  await expect(tab('下载日志')).toHaveCount(3);
  await dialog.screenshot({ path: testInfo.outputPath('grouped-inbox.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 430, height: 660 });
  await expect(tab('下载日志').first()).toBeVisible();
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await dialog.screenshot({ path: testInfo.outputPath('narrow-inbox.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 1440, height: 1000 });
  reportsCode = 503;
  await tab('刷新').click();
  await expect(dialog.getByText('日志读取失败（当前显示上次结果）')).toBeVisible();
  reportsCode = 403;
  await tab('刷新').click();
  await expect(dialog).toHaveCount(0);
  await expect(values).toHaveCount(0);
  await expect(tab('邀请新朋友')).toHaveCount(0);
  reportsCode = 200; summaryCode = 200;
  await tab('重试').click(); await expect(values.first()).toHaveText(name);
  await tab('返回应用').click(); gate = new Promise(resolve => { release = resolve; });
  await tab('设置').click(); await tab('服主管理').click();
  await expect(values).toHaveText(['', '', '']);
  release(); await expect(values.first()).toHaveText(name);
});

test('服主直接打开收件文件夹，成员可手动上传最新日志或开启启动发送', async ({ page }, testInfo) => {
  const owner = { id: 'owner', nickname: '服主', avatar: '', administrator: true };
  await page.route('**/api/auth/me', route => route.fulfill({ json: owner }));
  await page.route('**/api/auth/session', route => route.fulfill({ json: owner }));
  await page.route('**/api/auth/options', route => route.fulfill({ json: { mode: 'invite', initialized: true } }));
  await page.route('**/api/groups', route => route.fulfill({ json: [] }));
  await page.route('**/api/auth/server-settings', route => route.fulfill({ json: { serverName: '测试服' } }));
  let opens = 0;
  await page.exposeFunction('openInboxForTest', () => ({ receivedCount: 1, capacityReached: ++opens > 1 }));
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await page.addInitScript(() => {
    const noop = () => {};
    const openDiagnosticInbox = (window as unknown as { openInboxForTest(): Promise<void> }).openInboxForTest;
    const ready = async () => ({ phase: 'ready', supported: false, version: 'test', message: '' });
    Object.defineProperty(window, 'lycanDesktop', { value: {
      openDiagnosticInbox, getAutoLogin: async () => ({ enabled: true, manualEntryRequired: false }),
      getServerSettings: async () => ({ apiUrl: window.location.origin, editable: true }),
      getAccessLink: async () => null, onAccessLink: () => noop,
      getUpdateState: ready, runStartupUpdate: ready, onUpdateState: () => noop,
      getWindowVisibility: async () => true, onWindowVisibility: () => noop, isMaximized: async () => false,
      onMaximizedChange: () => noop, onViewerClosed: () => noop, onClose: () => noop,
      showChatNotice: noop, dismissChatNotice: noop, onOpenChatNotice: () => noop,
      getSystemIdleState: async () => ({ state: 'active', idleSeconds: 0 }),
      getCurrentActivity: async () => null, onActivityChange: () => noop,
      prepareCapture: async () => {}, getProcessMetrics: async () => ({ cpuPercent: 0, memoryMb: 0, entries: [] }),
      getNativeMediaCapabilities: async () => ({}), setMicrophoneEchoOutput: async () => ({ changed: false }),
      getRecordingSettings: async () => ({}), getRecordingStatus: async () => ({ phase: 'idle' }),
      onRecordingState: () => noop, onRecordingClipProgress: () => noop,
      getSavedDiagnosticReport: async () => null, saveDiagnosticSnapshot: async () => null,
    } });
  });
  await page.goto('/');
  const windowButtons = page.locator('.window-actions button');
  await expect(windowButtons).toHaveCount(3);
  await windowButtons.last().hover();
  expect(await windowButtons.evaluateAll(buttons => buttons.map(button => getComputedStyle(button).borderRadius))).toEqual(['0px', '0px', '0px']);
  await page.locator('.window-actions').screenshot({ path: testInfo.outputPath('window-controls-square.png'), animations: 'disabled' });
  await button('设置').click();
  await button('服主管理').click();
  expect(opens).toBe(0);
  await button('打开收到的日志').click();
  await expect(page.getByText('已收到 1 份新日志。')).toBeVisible();
  expect(opens).toBe(1);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(button('请求成员日志')).toHaveCount(0);
  await button('打开收到的日志').click();
  await expect(page.getByText('已收到 1 份新日志。 本机优先保留较新的日志，其余报告可在网页版查看。')).toBeVisible();
  await page.locator('.settings-block').filter({ has: page.getByRole('heading', { name: '成员日志' }) })
    .screenshot({ path: testInfo.outputPath('log-folder-settings.png'), animations: 'disabled' });
  await button('客户端').click();
  await expect(button('上传最新日志')).toBeEnabled();
  await expect(page.getByText('允许服主请求日志')).toHaveCount(0);
  const automatic = page.getByRole('checkbox', { name: /自动发送诊断摘要/ });
  await expect(automatic).toBeChecked();
  await expectPassiveToggleRow(automatic);
  await page.locator('.diagnostic-report-settings').screenshot({ path: testInfo.outputPath('log-upload-settings.png'), animations: 'disabled' });
  await automatic.uncheck();
  await expect(automatic).not.toBeChecked();
});

test('仅服主显示邀请面板且生成链接只在成功后展示', async ({ page }, testInfo) => {
  let configurationReads = 0;
  let uploadedLimits = { maxFileBytes: 512 * 1024 ** 2, maxStorageBytes: 10 * 1024 ** 3 };
  await page.route('**/api/chat/upload-limits', route => {
    if (route.request().method() === 'PUT') uploadedLimits = route.request().postDataJSON();
    return route.fulfill({ json: uploadedLimits });
  });
  const user = { id: 'admin', nickname: '服主', avatar: '', signature: '', administrator: true };
  const suggestedCallbackUrl = 'https://voice.example.com/api/auth/qq/callback';
  await page.route('**/api/auth/server-settings/qq', route => route.fulfill({ json: {
    enabled: true, appId: '', callbackUrl: '', suggestedCallbackUrl, appKeyConfigured: false, configurationError: '请检查 App ID',
  } }));
  await page.route('**/api/auth/options', (route) => route.fulfill({ json: { mode: 'invite', qqAvailable: false } }));
  await page.route('**/api/system/initialization', (route) => route.fulfill({ json: { initialized: true } }));
  await page.route('**/api/auth/me', (route) => route.fulfill({ json: user }));
  await page.route('**/api/auth/session', (route) => route.fulfill({ json: user }));
  await page.route('**/api/groups', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/presence/heartbeat', (route) => route.fulfill({ status: 204 }));
  await page.route('**/api/auth/access/members?offset=0', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/auth/server-settings', (route) => { configurationReads++; return route.fulfill({ json: {
    serverName: '测试服务器', publicUrlConfigured: true, qqEnabled: false, mediaConfigured: true,
  } }); });
  await page.route('**/api/auth/account', (route) => route.fulfill({ json: {
    administrator: true, ownedGroups: [], incomingTransfer: null, transferTargetId: null,
  } }));
  await page.route('**/api/auth/qq/binding', route => route.fulfill({ json: { bound: false, nickname: '' } }));
  const invitation = { id: 'new-link', kind: 'INVITE', note: '', createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86400000).toISOString(), consumedAt: null, revokedAt: null };
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => {} } }));
  await page.route('**/api/auth/access/links**', route => route.fulfill({ json: route.request().url().endsWith('/status')
    ? { status: 'PENDING' } : { record: invitation, url: `https://example.com/join#token=${'a'.repeat(43)}` } }));
  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '服主管理', exact: true }).click();
  await expect(page.getByText('测试服务器', { exact: true })).toBeVisible();
  expect(configurationReads).toBe(1);
  const invite = await page.getByRole('button', { name: '邀请新朋友', exact: true }).boundingBox();
  const recovery = await page.getByRole('button', { name: '恢复成员登录', exact: true }).boundingBox();
  const links = await page.getByRole('button', { name: '链接管理', exact: true }).boundingBox();
  expect(invite!.y).toBe(recovery!.y);
  expect(Math.abs(invite!.width - recovery!.width)).toBeLessThan(1);
  expect(links!.width).toBeGreaterThan(invite!.width * 2);
  const ownerActions = page.locator('.owner-account-actions');
  const command = ownerActions.locator('code');
  await expect(command).toHaveText('sudo python3 install.py --owner-login');
  const copyCommand = ownerActions.getByRole('button', { name: '复制命令' });
  const transfer = ownerActions.getByRole('button', { name: '转让服主', exact: true });
  await expect(transfer).toBeVisible();
  const copyBounds = (await copyCommand.boundingBox())!;
  const transferBounds = (await transfer.boundingBox())!;
  expect((await command.boundingBox())!.x).toBe((await ownerActions.boundingBox())!.x);
  expect(Math.abs(copyBounds.x + copyBounds.width - transferBounds.x - transferBounds.width)).toBeLessThan(1);
  await copyCommand.click();
  await expect(ownerActions.getByRole('button', { name: '已复制' })).toHaveCSS('width', `${copyBounds.width}px`);
  const accessSection = page.locator('section.settings-block').filter({ has: page.getByRole('heading', { name: '成员访问', exact: true }) });
  await expect(accessSection.getByRole('button', { name: /刷新/ })).toHaveCount(0);
  await page.locator('.owner-settings').screenshot({ path: testInfo.outputPath('owner-settings.png') });
  await expect(page.getByRole('button', { name: '配置 QQ 登录', exact: true })).toBeHidden();
  await page.getByRole('button', { name: '高级配置', exact: true }).click();
  await expect(page.getByLabel('单个文件上限（MiB）')).toHaveValue('512');
  await page.getByLabel('单个文件上限（MiB）').fill('1024');
  await page.getByLabel('所有群聊共用容量（GiB）').fill('20');
  await page.getByRole('button', { name: '保存限额' }).click();
  await expect.poll(() => uploadedLimits).toEqual({ maxFileBytes: 1024 ** 3, maxStorageBytes: 20 * 1024 ** 3 });
  await page.locator('.owner-settings').screenshot({ path: testInfo.outputPath('owner-advanced.png') });
  const qqRow = page.locator('.qq-login-settings');
  const qqStatus = qqRow.locator('.qq-status');
  const advanced = page.getByRole('button', { name: '高级配置', exact: true });
  async function reopenAdvanced() {
    await advanced.click();
    await expect(qqRow).toBeHidden();
    await advanced.click();
  }
  await expect(qqStatus).toHaveText('配置异常');
  await expect(qqRow.getByRole('button', { name: '测试登录' })).toHaveCount(0);
  await expect(page.getByText('请检查 App ID', { exact: true })).toBeVisible();
  let qqConfiguration = { enabled: false, appId: '', callbackUrl: '', appKeyConfigured: false };
  const qqWrites: unknown[] = [];
  let lastAuthorization: { successful: boolean; at: string } | null = null;
  let qqReads = 0;
  let failures = 0;
  let rejectQqSave = true;
  await page.route('**/api/auth/server-settings/qq', async route => {
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON();
      qqWrites.push(body);
      if (rejectQqSave) return route.fulfill({ status: 503, json: { detail: '配置暂时无法保存' } });
      qqConfiguration = { enabled: body.enabled, appId: body.appId, callbackUrl: body.callbackUrl, appKeyConfigured: true };
    } else {
      qqReads++;
      if (failures > 0) {
        failures--;
        return route.fulfill({ status: 503, json: { detail: '暂时无法读取配置' } });
      }
    }
    return route.fulfill({ json: { ...qqConfiguration, suggestedCallbackUrl, configurationError: '', lastAuthorization } });
  });
  await page.getByRole('button', { name: '配置 QQ 登录', exact: true }).click();
  const qqDialog = page.getByRole('dialog', { name: '配置 QQ 登录' });
  await expect(qqDialog.getByRole('link', { name: /前往申请/ })).toHaveAttribute('href', 'https://connect.qq.com/manage.html#/');
  await expect(qqDialog.getByText(suggestedCallbackUrl, { exact: true })).toBeVisible();
  await page.getByLabel('允许 QQ 登录', { exact: true }).uncheck();
  await qqDialog.screenshot({ path: testInfo.outputPath('qq-setup.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 400, height: 600 });
  expect(await qqDialog.evaluate(form => form.scrollWidth <= form.clientWidth)).toBe(true);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.evaluate(() => {
    navigator.clipboard.writeText = async value => { document.body.dataset.copied = value; };
  });
  await qqDialog.getByRole('button', { name: '复制网站地址' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-copied', 'https://voice.example.com/');
  await qqDialog.getByRole('button', { name: '复制回调地址' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-copied', suggestedCallbackUrl);
  await qqDialog.getByRole('button', { name: '手动填写回调地址' }).click();
  await page.getByLabel('回调地址', { exact: true }).fill('https://example.com/api/auth/qq/callback');
  await expect(qqDialog.getByText(/与部署地址不同/)).toBeVisible();
  await qqDialog.getByRole('button', { name: '使用默认地址' }).click();
  await page.getByLabel('允许 QQ 登录', { exact: true }).check();
  await page.getByLabel('App ID', { exact: true }).fill('1234567');
  await qqDialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(qqDialog.getByRole('alert')).toHaveText('请填写此应用的 App Key。');
  expect(qqWrites).toHaveLength(0);
  await page.getByLabel('App Key', { exact: true }).fill('test-private-key');
  await page.getByRole('dialog', { name: '配置 QQ 登录', exact: true }).screenshot({ path: testInfo.outputPath('qq-settings.png') });
  await page.getByRole('dialog', { name: '配置 QQ 登录', exact: true }).getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByText('配置暂时无法保存', { exact: true })).toBeVisible();
  rejectQqSave = false;
  await page.getByRole('dialog', { name: '配置 QQ 登录', exact: true }).getByRole('button', { name: '保存', exact: true }).click();
  await expect(qqStatus).toHaveText('等待首次授权');
  expect(qqReads).toBe(0);
  await qqRow.screenshot({ path: testInfo.outputPath('qq-waiting.png'), animations: 'disabled' });
  lastAuthorization = { successful: true, at: '2026-12-15T03:30:00Z' };
  failures = 1;
  await reopenAdvanced();
  await expect(qqStatus).toHaveText('授权正常');
  expect(qqReads).toBe(2);
  await expect(qqRow.getByText(/最近授权成功于/)).toBeVisible();
  await qqRow.screenshot({ path: testInfo.outputPath('qq-success.png'), animations: 'disabled' });
  failures = 2;
  await reopenAdvanced();
  await expect(qqRow.getByRole('alert')).toContainText('当前显示上次结果');
  await expect(qqRow.getByRole('button', { name: '配置 QQ 登录' })).toBeDisabled();
  await expect(qqRow.getByRole('button', { name: '重试' })).toHaveCount(0);
  expect(qqReads).toBe(4);
  lastAuthorization = { successful: false, at: '2026-12-15T03:35:00Z' };
  await reopenAdvanced();
  await expect(qqStatus).toHaveText('授权异常');
  await expect(qqRow.getByRole('alert')).toHaveCount(0);
  expect(qqReads).toBe(5);
  await qqRow.getByRole('button', { name: '授权问题排查' }).click();
  await expect(qqRow.getByText(/提示 100008/)).toBeVisible();
  await qqRow.screenshot({ path: testInfo.outputPath('qq-failed.png'), animations: 'disabled' });
  expect(qqWrites).toHaveLength(2);
  expect(qqWrites[1]).toMatchObject({ callbackUrl: suggestedCallbackUrl });
  await page.getByRole('button', { name: '配置 QQ 登录', exact: true }).click();
  await expect(page.getByLabel('App Key', { exact: true })).toHaveValue('');
  await expect(page.getByLabel('App Key', { exact: true })).toHaveAttribute('placeholder', '已设置，留空保留原密钥');
  await page.getByLabel('允许 QQ 登录', { exact: true }).uncheck();
  await page.getByRole('dialog', { name: '配置 QQ 登录', exact: true }).getByRole('button', { name: '保存', exact: true }).click();
  await expect(qqStatus).toHaveText('未开启');
  expect(qqWrites[2]).toMatchObject({ enabled: false, appKey: '' });
  expect(qqWrites).toHaveLength(3);
  await page.getByRole('button', { name: '配置 QQ 登录', exact: true }).click();
  await page.getByLabel('App Key', { exact: true }).fill('discard-this-secret');
  await page.getByRole('dialog', { name: '配置 QQ 登录', exact: true }).getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('button', { name: '配置 QQ 登录', exact: true }).click();
  await expect(page.getByLabel('App Key', { exact: true })).toHaveValue('');
  await page.getByRole('dialog', { name: '配置 QQ 登录', exact: true }).getByRole('button', { name: '取消', exact: true }).click();
  await expect(page.getByRole('button', { name: '设置恢复密码', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '注销账号', exact: true })).toHaveCount(0);
  await expect(page.getByLabel('新恢复密码（至少 6 位）', { exact: true })).toHaveCount(0);
  await expect(page.getByText(/换设备时，在服务器部署目录/)).toBeVisible();
  await ownerActions.screenshot({ path: testInfo.outputPath('owner-account.png'), animations: 'disabled' });
  await page.getByRole('button', { name: '账号设置', exact: true }).click();
  await expect(page.getByRole('button', { name: '注销账号', exact: true })).toBeEnabled();
  await expect(page.getByText('请先完成服主转让，再注销账号。', { exact: true })).toBeVisible();
  await page.locator('.settings-view').screenshot({ path: testInfo.outputPath('account-actions.png'), animations: 'disabled' });
  await expect(page.getByRole('button', { name: '修改恢复密码', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '服主管理', exact: true }).click();
  await expect.poll(() => configurationReads).toBe(2);
  await expect(qqRow).toBeHidden();
  expect(qqReads).toBe(5);
  qqConfiguration = { enabled: false, appId: '', callbackUrl: '', appKeyConfigured: false };
  lastAuthorization = null;
  await advanced.click();
  await expect(qqStatus).toHaveText('未配置');
  expect(qqReads).toBe(6);
  await page.getByRole('button', { name: '邀请新朋友', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '复制链接', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: '邀请链接已复制。' })).toBeVisible();
  await expect(page.getByRole('dialog').getByLabel('生成的链接')).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click();
  await expect(page.getByRole('button', { name: '恢复成员登录', exact: true })).toBeEnabled();
  let deniedRequests = 0;
  await page.route('**/api/auth/server-settings/qq', route => {
    deniedRequests++;
    return route.fulfill({ status: 403, json: { detail: '已失去服主权限' } });
  });
  await reopenAdvanced();
  await expect(page.getByText('已失去服主权限', { exact: true })).toBeVisible();
  await expect(qqRow).toHaveCount(0);
  expect(deniedRequests).toBe(1);
});

test('成员访问弹窗独立处理备注、全服搜索、复制与链接管理', async ({ page }, testInfo) => {
  const user = { id: 'admin', nickname: '服主', avatar: '', signature: '', administrator: true };
  const member = { id: 'member-b', nickname: '朋友乙', avatar: '', signature: '', administrator: false };
  const records: { id: string; kind: string; targetId: string | null; note: string; createdAt: string; expiresAt: string; consumedAt: string | null; revokedAt: string | null; resultUserId: string | null; lastFailure: string | null }[] = [];
  const memberQueries: string[] = [];
  const detailRequests: string[] = [];
  const revocations = new Map<string, AccessLinkRevocationReason>();
  let failGeneration = true;
  let failList = false;
  let generationCount = 0;
  let copied = '';
  let rejectCopy = false;
  let delayList = false;
  await page.exposeFunction('copyTestLink', (value: string) => { if (rejectCopy) throw new Error('Clipboard unavailable'); copied = value; });
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: async (text: string) => {
      // 模拟复制按钮禁用后焦点退回页面的浏览器行为。
      (document.activeElement as HTMLElement | null)?.blur();
      await (window as unknown as { copyTestLink: (text: string) => Promise<void> }).copyTestLink(text);
    } },
  }));
  await page.route('**/api/auth/options', route => route.fulfill({ json: { mode: 'invite', qqAvailable: false } }));
  await page.route('**/api/system/initialization', route => route.fulfill({ json: { initialized: true } }));
  await page.route('**/api/auth/me', route => route.fulfill({ json: user }));
  await page.route('**/api/auth/session', route => route.fulfill({ json: user }));
  await page.route('**/api/groups', route => route.fulfill({ json: [] }));
  await page.route('**/api/presence/heartbeat', route => route.fulfill({ status: 204 }));
  await page.route('**/api/auth/server-settings', route => route.fulfill({ json: {
    serverName: '测试服务器', publicUrlConfigured: true, qqEnabled: false, mediaConfigured: true,
  } }));
  await page.route('**/api/auth/account', route => route.fulfill({ json: {
    administrator: true, ownedGroups: [], incomingTransfer: null, transferTargetId: null,
  } }));
  await page.route('**/api/auth/access/recovery-members?*', route => {
    const search = new URL(route.request().url()).searchParams.get('search') ?? '';
    memberQueries.push(search);
    const current = records.find(record => record.targetId === member.id && !record.consumedAt && !record.revokedAt);
    return route.fulfill({ json: member.nickname.includes(search) || member.id.includes(search)
      ? [{ ...member, pendingRecoveryId: current?.id ?? null }] : [] });
  });
  await page.route('**/api/auth/access/links**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const current = records.find(record => url.pathname.includes(`/${record.id}`));
    const result = (record: typeof records[number]) => ({ record, url: `https://example.com/join#token=${record.id}` });
    if (request.method() === 'GET') {
      if (url.pathname.endsWith('/status')) return route.fulfill({ json: { status: current!.consumedAt ? 'COMPLETED' : current!.revokedAt ? 'REVOKED' : 'PENDING' } });
      if (url.pathname.endsWith('/url')) return route.fulfill({ json: result(current!) });
      if (url.pathname.endsWith('/details')) {
        detailRequests.push(current!.id);
        const avatar = 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"%3E%3Crect width="24" height="24" fill="%23436579"/%3E%3Ccircle cx="12" cy="12" r="6" fill="%23cddde8"/%3E%3C/svg%3E';
        const revocationReason = revocations.get(current!.id);
        return route.fulfill({ json: { creatorNickname: user.nickname, creatorAvatar: avatar.replace('436579', '775b85'),
          revocationReason, revokedBy: revocationReason === 'MANUAL' ? { nickname: '新服主', avatar } : null,
          usedBy: current!.consumedAt ? { nickname: '实际使用人', avatar } : null } });
      }
      if (failList) {
        failList = false;
        return route.fulfill({ status: 503, json: { detail: '暂时无法读取链接' } });
      }
      if (delayList) await new Promise(resolve => setTimeout(resolve, 400));
      const status = url.searchParams.get('status');
      const kind = url.searchParams.get('kind');
      return route.fulfill({ json: records.filter(record => (!kind || record.kind === kind) && (status === 'ALL'
        || status === 'USED' && record.consumedAt || status === 'REVOKED' && record.revokedAt
        || status === 'PENDING' && !record.consumedAt && !record.revokedAt)) });
    }
    if (request.method() === 'PUT') {
      current!.note = request.postDataJSON().note.trim(); return route.fulfill({ status: 204 });
    }
    if (request.method() === 'DELETE') {
      current!.revokedAt = new Date().toISOString();
      revocations.set(current!.id, 'MANUAL');
      return route.fulfill({ status: 204 });
    }
    if (failGeneration) return route.fulfill({ status: 503, json: { detail: '暂时无法生成链接' } });
    const ensure = url.pathname.endsWith('/invite');
    const pending = records.find(record => record.kind === 'INVITE' && !record.consumedAt && !record.revokedAt
      && Date.parse(record.expiresAt) > Date.now());
    if (ensure && pending) return route.fulfill({ json: result(pending) });
    generationCount++;
    if (current) {
      current.revokedAt = new Date().toISOString();
      revocations.set(current.id, 'REPLACED');
    }
    const payload = current ?? (ensure ? { kind: 'INVITE', targetId: null, note: '' } : request.postDataJSON());
    if (payload.kind === 'RECOVERY') records.filter(record => record.targetId === payload.targetId && !record.consumedAt && !record.revokedAt).forEach(record => { record.revokedAt = new Date().toISOString(); });
    const record = { ...payload, id: `link-${generationCount}`, createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 43_200_000).toISOString(), consumedAt: null, revokedAt: null, resultUserId: null, lastFailure: null };
    records.unshift(record);
    await route.fulfill({ json: result(record) });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '服主管理', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await page.getByRole('button', { name: '邀请新朋友', exact: true }).click();
  await expect(dialog.getByText('暂时无法生成链接', { exact: true })).toBeVisible();
  expect(memberQueries).toHaveLength(0);
  failGeneration = false;
  await dialog.getByRole('button', { name: '重试', exact: true }).click();
  await expect(dialog.getByLabel('生成的链接')).toHaveValue('https://example.com/join#token=link-1');
  expect(copied).toBe('');
  await expect(page.getByRole('status').filter({ hasText: '邀请链接已复制。' })).toHaveCount(0);
  const invitationHeader = dialog.locator('.access-heading');
  await expect(invitationHeader.getByRole('button', { name: '关闭', exact: true })).toBeVisible();
  await expect(invitationHeader.getByRole('button')).toHaveCount(1);
  const statusRow = dialog.locator('.invitation-status');
  await expect(statusRow.getByRole('button', { name: '链接管理', exact: true }).locator('svg')).toHaveCount(1);
  await expect(statusRow.getByRole('button')).toHaveCSS('font-size', '12px');
  await expect(statusRow.locator('small')).toHaveCSS('font-size', '12px');
  const statusTextBox = await statusRow.locator('small').boundingBox();
  const managementLinkBox = await statusRow.getByRole('button').boundingBox();
  expect(Math.abs(statusTextBox!.y + statusTextBox!.height / 2 - managementLinkBox!.y - managementLinkBox!.height / 2)).toBeLessThanOrEqual(1);
  await dialog.getByRole('button', { name: '复制链接', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: '邀请链接已复制。' })).toBeVisible();
  await expect.poll(() => copied).toBe('https://example.com/join#token=link-1');
  await expect(dialog.getByLabel('生成的链接')).toHaveValue(copied);
  await dialog.getByLabel('备注', { exact: false }).fill('一起开黑');
  await dialog.getByRole('button', { name: '保存备注', exact: true }).click();
  await expect.poll(() => records[0].note).toBe('一起开黑');
  expect(generationCount).toBe(1);
  await dialog.screenshot({ path: testInfo.outputPath('invite-link.png') });
  await page.setViewportSize({ width: 390, height: 740 });
  await dialog.screenshot({ path: testInfo.outputPath('invite-link-narrow.png') });
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await page.getByRole('button', { name: '邀请新朋友', exact: true }).click();
  await expect(dialog.getByLabel('生成的链接')).toHaveValue('https://example.com/join#token=link-1');
  await expect(dialog.getByLabel('备注', { exact: false })).toHaveValue('一起开黑');
  expect(generationCount).toBe(1);
  await dialog.getByRole('button', { name: '生成新链接', exact: true }).click();
  await expect(dialog.getByLabel('生成的链接')).toHaveValue('https://example.com/join#token=link-2');
  expect(copied).toBe('https://example.com/join#token=link-1');
  expect(generationCount).toBe(2);
  copied = '';
  await dialog.getByRole('button', { name: '复制链接', exact: true }).click();
  await expect.poll(() => copied).toBe('https://example.com/join#token=link-2');
  await expect(dialog.getByRole('button', { name: '复制链接', exact: true })).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await page.getByRole('button', { name: '恢复成员登录', exact: true }).click();
  const recovery = page.getByRole('dialog', { name: '恢复成员登录', exact: true });
  await expect(recovery.locator('.card-actions')).toHaveCount(0);
  await expect(recovery.getByRole('button', { name: '链接管理', exact: true })).toHaveCount(0);
  await expect(recovery.locator('.access-heading').getByRole('button', { name: '关闭', exact: true })).toBeVisible();
  const search = recovery.getByRole('searchbox', { name: '搜索可恢复成员' });
  await search.fill('不存在');
  await expect(recovery.getByText('没有匹配的成员', { exact: true })).toBeVisible();
  await search.fill('member-b');
  await recovery.getByRole('button', { name: '选择', exact: true }).click();
  const confirmation = page.getByRole('dialog', { name: '确认恢复成员登录', exact: true });
  await expect(confirmation.locator('.member-identity')).toContainText('朋友乙');
  await expect(confirmation.locator('.member-identity')).toContainText('尚未生成恢复链接');
  await expect(confirmation.getByLabel('备注', { exact: false })).toHaveValue('朋友乙 的恢复链接');
  expect(generationCount).toBe(2);
  await confirmation.getByLabel('备注', { exact: false }).fill('恢复备注草稿');
  await confirmation.getByRole('button', { name: '返回', exact: true }).click();
  await expect(search).toHaveValue('member-b');
  await recovery.getByRole('button', { name: '选择', exact: true }).click();
  await expect(confirmation.getByLabel('备注', { exact: false })).toHaveValue('恢复备注草稿');
  await confirmation.getByLabel('备注', { exact: false }).fill('朋友乙 的恢复链接');
  await confirmation.screenshot({ path: testInfo.outputPath('recover-member.png') });
  rejectCopy = true;
  await confirmation.getByRole('button', { name: '生成恢复链接', exact: true }).click();
  const retry = page.getByRole('dialog', { name: '恢复链接已生成', exact: true });
  await expect(retry.getByLabel('生成的链接')).toHaveValue('https://example.com/join#token=link-3');
  expect(copied).toBe('https://example.com/join#token=link-2');
  await expect(retry.getByText('复制失败，请选择链接手动复制。', { exact: true })).toHaveCount(0);
  await retry.screenshot({ path: testInfo.outputPath('recovery-link-ready.png') });
  await retry.getByRole('button', { name: '复制链接', exact: true }).click();
  await expect(retry.getByText('复制失败，请选择链接手动复制。', { exact: true })).toBeVisible();
  await expect(retry.getByLabel('生成的链接')).toHaveValue('https://example.com/join#token=link-3');
  rejectCopy = false;
  await retry.getByRole('button', { name: '复制链接', exact: true }).click();
  await expect(retry).toHaveCount(0);
  expect(generationCount).toBe(3);
  await expect(page.getByRole('status').filter({ hasText: '恢复链接已复制。' })).toBeVisible();
  await expect(page.getByRole('dialog', { name: '恢复链接', exact: true })).toHaveCount(0);
  expect(records[0]).toMatchObject({ kind: 'RECOVERY', targetId: 'member-b', note: '朋友乙 的恢复链接' });
  await recovery.getByRole('button', { name: '已生成', exact: true }).click();
  const regeneration = page.getByRole('dialog', { name: '重新生成恢复链接', exact: true });
  await expect(regeneration.getByText(/之前的恢复链接将失效/)).toBeVisible();
  const replacing = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/access/links'));
  await regeneration.getByRole('button', { name: '重新生成恢复链接', exact: true }).click();
  expect((await replacing).postDataJSON().replacesRecoveryId).toBe('link-3');
  await expect(retry.getByLabel('生成的链接')).toHaveValue('https://example.com/join#token=link-4');
  expect(copied).toBe('https://example.com/join#token=link-3');
  await retry.getByRole('button', { name: '返回', exact: true }).click();
  expect(generationCount).toBe(4);
  await recovery.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(recovery).toHaveCount(0);
  const usedRecord = records.find(record => record.id === 'link-1')!;
  const usedDay = new Date();
  usedDay.setHours(19, 0, 0, 0);
  usedRecord.createdAt = usedDay.toISOString();
  usedDay.setMinutes(12);
  usedRecord.consumedAt = usedDay.toISOString();
  failList = true;
  await page.getByRole('button', { name: '链接管理', exact: true }).click();
  const management = page.getByRole('dialog', { name: '链接管理', exact: true });
  const openingHeight = await management.evaluate(el => el.clientHeight);
  await expect(management.getByRole('button', { name: '重试', exact: true })).toHaveCount(0);
  await expect(management.locator('.access-record')).toHaveCount(2);
  expect(await management.evaluate(el => el.clientHeight)).toBe(openingHeight);
  await expect(management.getByRole('tab', { name: '待使用', exact: true })).toHaveAttribute('aria-selected', 'true');
  const copyButton = management.locator('[data-link-id="link-2"]').getByRole('button', { name: '复制链接', exact: true });
  await copyButton.focus();
  let resumeRefresh!: () => void;
  const refreshGate = new Promise<void>(resolve => { resumeRefresh = resolve; });
  const pendingLinks = '**/api/auth/access/links?offset=0&status=PENDING';
  await page.route(pendingLinks, async route => { await refreshGate; await route.fallback(); }, { times: 1 });
  const backgroundRequest = page.waitForRequest(pendingLinks);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await backgroundRequest;
  try {
    await expect(copyButton).toBeFocused();
    await expect(copyButton).toBeEnabled();
    await expect(management.getByRole('tabpanel')).toHaveAttribute('aria-busy', 'false');
  } finally { resumeRefresh(); }
  const initialBox = await management.boundingBox();
  await management.locator('[data-link-id="link-2"]').getByRole('button', { name: '修改备注', exact: true }).click();
  const noteInput = management.getByRole('textbox', { name: '备注', exact: true });
  await expect(noteInput).toBeFocused();
  await noteInput.fill('已放弃的备注');
  await noteInput.press('Escape');
  await expect(management.locator('[data-link-id="link-2"]').getByRole('button', { name: '修改备注', exact: true })).toBeFocused();
  await management.locator('[data-link-id="link-2"]').getByRole('button', { name: '修改备注', exact: true }).click();
  await noteInput.fill('管理页备注');
  await noteInput.press('Enter');
  await expect(noteInput).toHaveCount(0);
  await expect(management.getByText('管理页备注', { exact: true })).toBeVisible();
  await expect.poll(async () => (await management.boundingBox())!.height).toBe(initialBox!.height);
  await management.locator('[data-link-id="link-4"]').getByRole('button', { name: '撤销链接', exact: true }).click();
  await page.getByRole('dialog', { name: '撤销链接', exact: true }).getByRole('button', { name: '撤销链接', exact: true }).click();
  await expect(management.locator('.access-record')).toHaveCount(1);
  delayList = true;
  await management.getByRole('tab', { name: '已使用', exact: true }).click();
  await expect(management.getByRole('tabpanel')).toHaveAttribute('aria-busy', 'true');
  expect(await management.boundingBox()).toEqual(initialBox);
  await expect(management.locator('.access-record')).toHaveCount(1);
  expect(await management.boundingBox()).toEqual(initialBox);
  await expect(management.getByRole('button', { name: '复制链接', exact: true })).toHaveCount(0);
  expect(detailRequests).toEqual([]);
  await expect(management.getByText('实际使用人')).toHaveCount(0);
  const disclosure = management.getByRole('button', { name: /展开详情，一起开黑/ });
  await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
  await disclosure.click();
  const usedDetails = management.locator('#access-details-link-1');
  await expect(usedDetails.locator('.access-account')).toHaveText(['服主', '实际使用人']);
  await expect.poll(() => usedDetails.locator('.access-account img').evaluateAll(images => images.filter(img => (img as HTMLImageElement).naturalWidth > 0).length)).toBe(2);
  await expect(usedDetails.locator('p')).toHaveText(/服主\s*.*19:00 创建了邀请链接，\s*实际使用人\s*19:12 接受了邀请。/);
  const times = usedDetails.locator('time');
  await expect(times.first()).toHaveAttribute('datetime', usedRecord.createdAt);
  await expect(times.first()).toHaveText(/\d+月\d+日 19:00/);
  await expect(times.last()).toHaveAttribute('datetime', usedRecord.consumedAt!);
  await expect(times.last()).toHaveText('19:12');
  await expect(times.last()).toHaveAttribute('title', /19:12:00/);
  await expect(usedDetails).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  expect(detailRequests).toEqual(['link-1']);
  await management.screenshot({ path: testInfo.outputPath('link-management-used-details.png') });
  await page.setViewportSize({ width: 390, height: 740 });
  await management.screenshot({ path: testInfo.outputPath('link-management-used-details-narrow.png'), animations: 'disabled' });
  expect(await management.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.setViewportSize({ width: 1440, height: 1000 });
  const collapse = management.getByRole('button', { name: /收起详情，一起开黑/ });
  await expect(collapse).toHaveAttribute('aria-controls', 'access-details-link-1');
  await collapse.press('Enter');
  await expect(disclosure).toBeFocused();
  await expect(usedDetails).toHaveCount(0);
  delayList = false;
  await management.getByRole('tab', { name: '已撤销', exact: true }).click();
  await management.locator('[data-link-id="link-4"]').getByRole('button', { name: /展开详情/ }).click();
  const revokedDetails = management.locator('#access-details-link-4');
  await expect(revokedDetails.locator('p')).toHaveText(/创建了恢复链接，\s*新服主\s*\d{2}:\d{2} 撤销了链接。/);
  await expect(revokedDetails.locator('.access-account')).toHaveText(['服主', '新服主']);
  await page.setViewportSize({ width: 390, height: 740 });
  await management.screenshot({ path: testInfo.outputPath('link-management-manual-revocation-narrow.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await management.getByRole('tab', { name: '全部', exact: true }).click();
  await expect(management.locator('.access-record')).toHaveCount(4);
  await management.screenshot({ path: testInfo.outputPath('link-management.png') });
  await page.setViewportSize({ width: 390, height: 740 });
  await management.screenshot({ path: testInfo.outputPath('link-management-narrow.png') });
  expect(await management.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await management.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(management).toHaveCount(0);
  await expect(page.getByRole('button', { name: '链接管理', exact: true })).toBeFocused();
  await page.getByRole('button', { name: '邀请新朋友', exact: true }).click();
  const draftInvite = page.getByRole('dialog', { name: '邀请新朋友', exact: true });
  await expect(draftInvite.getByLabel('备注', { exact: false })).toHaveValue('管理页备注');
  await draftInvite.getByLabel('备注', { exact: false }).fill('尚未保存的备注');
  await draftInvite.getByRole('button', { name: '链接管理', exact: true }).click();
  await expect(management).toBeVisible();
  await expect(management).not.toHaveAttribute('inert', '');
  await expect(management.getByRole('button', { name: /返回邀请|返回恢复登录/ })).toHaveCount(0);
  await expect(management.locator('.card-actions')).toHaveCount(0);
  await management.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(management).toHaveCount(0);
  await page.getByRole('button', { name: '邀请新朋友', exact: true }).click();
  const inviteAgain = page.getByRole('dialog', { name: '邀请新朋友', exact: true });
  await expect(inviteAgain.getByLabel('生成的链接')).toHaveValue('https://example.com/join#token=link-2');
  await expect(inviteAgain.getByLabel('备注', { exact: false })).toHaveValue('管理页备注');
  await inviteAgain.getByRole('button', { name: '关闭', exact: true }).click();
  await page.getByRole('button', { name: '恢复成员登录', exact: true }).click();
  await recovery.getByRole('searchbox').fill('朋友');
  await expect(recovery.getByRole('button', { name: '链接管理', exact: true })).toHaveCount(0);
  await expect(recovery.getByRole('searchbox')).toHaveValue('朋友');
  await expect(recovery.getByRole('button', { name: '选择', exact: true })).toBeVisible();
  expect(generationCount).toBe(4);
  await recovery.screenshot({ path: testInfo.outputPath('recovery-list.png') });
  await recovery.getByRole('button', { name: '选择', exact: true }).click();
  const conflict = '该成员已有新的恢复链接，请返回列表核对后再生成。';
  await page.route('**/api/auth/access/links', route => route.fulfill({
    status: 409, json: { code: 'RECOVERY_LINK_CHANGED', detail: conflict },
  }), { times: 1 });
  await confirmation.getByRole('button', { name: '生成恢复链接', exact: true }).click();
  await expect(confirmation.getByText(conflict)).toBeVisible();
  await expect(confirmation.locator('.member-identity')).toContainText('已有新的恢复链接');
  await expect(confirmation.getByRole('button', { name: '生成恢复链接', exact: true })).toBeDisabled();
  await confirmation.screenshot({ path: testInfo.outputPath('conflict.png') });
  await page.route('**/api/auth/access/recovery-members?*', route =>
    route.fulfill({ json: [{ ...member, pendingRecoveryId: 'other-device' }] }), { times: 1 });
  await confirmation.getByRole('button', { name: '返回', exact: true }).click();
  await expect(recovery.getByRole('searchbox')).toHaveValue('朋友');
  await expect(recovery.getByRole('button', { name: '已生成', exact: true })).toBeVisible();
  expect(generationCount).toBe(4);
  await recovery.getByRole('button', { name: '关闭', exact: true }).click();
  await page.getByRole('button', { name: '链接管理', exact: true }).click();
  await management.locator('[data-link-id="link-2"]').getByRole('button', { name: '重新生成', exact: true }).click();
  await page.getByRole('dialog', { name: '重新生成链接', exact: true }).getByRole('button', { name: '重新生成', exact: true }).click();
  const renewed = page.getByRole('dialog', { name: '链接已重新生成', exact: true });
  await expect(renewed.getByLabel('生成的链接')).toHaveValue('https://example.com/join#token=link-5');
  await renewed.screenshot({ path: testInfo.outputPath('renewed-link-ready.png') });
  expect(copied).toBe('https://example.com/join#token=link-3');
  await renewed.getByRole('button', { name: '复制链接', exact: true }).click();
  await expect.poll(() => copied).toBe('https://example.com/join#token=link-5');
  await expect(management.locator('[data-link-id="link-5"]')).toBeVisible();
  expect(generationCount).toBe(5);
  const pendingRecord = records.find(record => record.id === 'link-5')!;
  const historical = { ...pendingRecord, createdAt: new Date(2025, 0, 1, 19).toISOString(), expiresAt: new Date(2025, 0, 2, 19).toISOString() };
  records.unshift({ ...historical, id: 'expired-link', note: '到期的邀请' });
  await management.getByRole('tab', { name: '全部', exact: true }).click();
  await management.locator('[data-link-id="link-5"]').getByRole('button', { name: /展开详情/ }).click();
  await expect(management.locator('#access-details-link-5 p')).toHaveText(/创建了邀请链接，还没人用，\s*.* 到期。/);
  await management.getByRole('button', { name: '展开详情，到期的邀请' }).click();
  await expect(management.locator('#access-details-expired-link p')).toHaveText(/创建了邀请链接，到 1月2日 .* 过期时，还是没人用。/);
  const revokedOnFirstDay = new Date(2025, 0, 1, 20, 10).toISOString();
  records.unshift({ ...historical, id: 'legacy-revoked', note: '旧记录', revokedAt: revokedOnFirstDay },
    { ...historical, id: 'closed-link', note: '账号注销', revokedAt: revokedOnFirstDay },
    { ...historical, id: 'transferred-link', note: '服主交接', revokedAt: new Date(2025, 0, 3, 20, 10).toISOString() });
  revocations.set('closed-link', 'ACCOUNT_CLOSED');
  revocations.set('transferred-link', 'OWNER_TRANSFERRED');
  await management.getByRole('tab', { name: '已撤销', exact: true }).click();
  for (const [id, text] of [
    ['link-2', /创建了邀请链接，\s*.* 生成了新链接，旧链接随即被停用。/],
    ['legacy-revoked', /创建了邀请链接，链接在 \d{2}:\d{2} 被撤销。/],
    ['closed-link', /创建了邀请链接，\s*\d{2}:\d{2} 关联账号注销，链接也随之被停用。/],
    ['transferred-link', /链接在 1月2日 .* 到期，\s*1月3日 .* 完成服主交接，链接随之被停用。/],
  ] as const) {
    await management.locator(`[data-link-id="${id}"]`).getByRole('button', { name: /展开详情/ }).click();
    await expect(management.locator(`#access-details-${id} p`)).toContainText(text);
  }

  const offsets: number[] = [];
  const batch = Array.from({ length: 112 }, (_, i) => ({ ...pendingRecord, id: 'batch-' + i, note: '测试邀请' + i }));
  await page.route('**/api/auth/access/links?*', route => {
    const offset = Number(new URL(route.request().url()).searchParams.get('offset'));
    offsets.push(offset);
    return route.fulfill({ json: batch.slice(offset, offset + 100) });
  });
  await management.getByRole('tab', { name: '待使用', exact: true }).click();
  const panel = management.getByRole('tabpanel');
  await expect(panel.locator('.access-record')).toHaveCount(100);
  await panel.evaluate(el => el.scrollTop = el.scrollHeight);
  await expect(panel.locator('.access-record')).toHaveCount(112);
  await panel.evaluate(el => el.scrollTop = el.scrollHeight);
  await panel.locator('[data-link-id="batch-111"]').getByRole('button', { name: '修改备注' }).click();
  const draft = panel.getByLabel('备注', { exact: true });
  await draft.fill('尚未保存');
  const top = await panel.evaluate(el => el.scrollTop);
  batch[110]!.note = '已核对的邀请';
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(panel.getByText('已核对的邀请', { exact: true })).toBeVisible();
  await expect(draft).toHaveValue('尚未保存');
  expect(await panel.evaluate(el => el.scrollTop)).toBe(top);
  await management.screenshot({ path: testInfo.outputPath('links.png') });
  expect(offsets.at(-1)).toBe(100);
  await panel.evaluate(el => el.scrollTop = 0);
  await expect.poll(() => offsets.at(-1)).toBe(0);
  await expect(panel.locator('.access-record')).toHaveCount(112);
  await draft.press('Escape');
  await expect(draft).toHaveCount(0);
  await management.getByRole('button', { name: '关闭', exact: true }).click();
  await page.getByRole('button', { name: '邀请新朋友', exact: true }).click();
  await expect(inviteAgain.getByLabel('生成的链接')).toHaveValue('https://example.com/join#token=link-5');
  pendingRecord.consumedAt = new Date().toISOString();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(inviteAgain.getByText('邀请链接已使用，请点击「生成新链接」。')).toBeVisible();
  await expect(inviteAgain.getByText(/复制链接发给朋友/)).toHaveCount(0);
  await expect(inviteAgain.getByLabel('生成的链接')).toHaveCount(0);
  await expect(inviteAgain.getByRole('button', { name: '复制链接' })).toHaveCount(0);
  expect(generationCount).toBe(5);
  await inviteAgain.screenshot({ path: testInfo.outputPath('used-invitation.png'), animations: 'disabled' });
  await inviteAgain.getByRole('button', { name: '生成新链接' }).click();
  await expect(inviteAgain.getByLabel('生成的链接')).toHaveValue('https://example.com/join#token=link-6');
  expect(generationCount).toBe(6);
});

for (const withdraw of [true, false]) test('注销保留账号页，终端发起转让后' + (withdraw ? '撤回或过期' : '对方拒绝'), async ({ page }, testInfo) => {
  const user = { id: 'owner', nickname: '服主', avatar: '', signature: '', administrator: true };
  let administrator = true;
  const recipient = '9b58caf0-e33a-4c46-b9bb-9a1c194fbec3';
  let transferTargetId: string | null = null;
  let transferExpiry = new Date(Date.now() + 86_400_000).toISOString();
  let ownedGroups = [{ id: 'group-close', name: '待处理群组' }];
  let closed = 0;
  let dissolved = 0;
  await page.route('**/api/auth/options', route => route.fulfill({ json: { mode: 'invite', qqAvailable: true } }));
  await page.route('**/api/auth/qq/binding', route => route.fulfill({ json: { bound: false, nickname: '' } }));
  await page.route('**/api/rtc/voice-time', route => route.fulfill({ json: { seconds: 7200 } }));
  await page.route('**/api/system/initialization', route => route.fulfill({ json: { initialized: true } }));
  await page.route('**/api/auth/me', route => route.fulfill({ json: user }));
  await page.route('**/api/auth/session', route => route.fulfill({ json: user }));
  await page.route('**/api/groups', route => route.fulfill({ json: [] }));
  await page.route('**/api/presence/heartbeat', route => route.fulfill({ status: 204 }));
  await page.route('**/api/auth/server-settings', route => route.fulfill({ json: {
    serverName: '测试服务器', publicUrlConfigured: true, qqEnabled: false, mediaConfigured: true,
  } }));
  await page.route('**/api/auth/account', route => route.fulfill({ json: {
    administrator, ownedGroups, incomingTransfer: null, transferTargetId: Date.parse(transferExpiry) > Date.now() ? transferTargetId : null,
    outgoingTransfer: transferTargetId ? { userId: transferTargetId, nickname: '朋友', avatar: '', expiresAt: transferExpiry } : null,
  } }));
  await page.route('**/api/auth/account/transfer', route => {
    expect(route.request().method()).toBe('DELETE');
    transferTargetId = null;
    return route.fulfill({ status: 204 });
  });
  await page.route('**/api/auth/account/close', route => {
    closed++;
    expect(administrator).toBe(false);
    expect(ownedGroups).toHaveLength(0);
    expect(route.request().postDataJSON()).toEqual({ confirmation: user.nickname });
    return route.fulfill({ status: 503, json: { detail: '测试注销失败，请重试' } });
  });
  await page.route('**/api/groups/group-close', route => {
    if (route.request().method() === 'DELETE') {
      dissolved++; ownedGroups = [];
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ json: { id: 'group-close', name: '待处理群组', description: '', avatar: '', role: 'OWNER', memberCount: 2,
      members: [{ userId: 'owner', nickname: '服主', avatar: '', role: 'OWNER' }, { userId: 'friend', nickname: '朋友', avatar: '', role: 'MEMBER' }] } });
  });
  const memberQueries: { search: string; offset: number }[] = [];
  await page.route('**/api/auth/access/members?**', route => {
    const query = new URL(route.request().url()).searchParams;
    const search = query.get('search') ?? ''; const offset = Number(query.get('offset'));
    memberQueries.push({ search, offset });
    const members = withdraw && !search && offset === 0
      ? Array.from({ length: 100 }, (_, index) => ({ id: `server-${index}`, nickname: `成员${index}`, avatar: '' }))
      : [{ id: recipient, nickname: '朋友', avatar: '' }];
    return route.fulfill({ json: members });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(page.locator('.closure-requirements > span')).toHaveCount(2);
  await page.locator('.account-settings').scrollIntoViewIfNeeded();
  await page.locator('.settings-view').screenshot({ path: testInfo.outputPath('account-actions-conditions.png'), animations: 'disabled' });
  await page.getByRole('button', { name: '注销账号', exact: true }).click();
  await expect(page.getByRole('button', { name: '去转让服主', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '确认注销', exact: true })).toHaveCount(0);
  expect(closed).toBe(0);
  await page.getByRole('button', { name: '去转让服主', exact: true }).click();
  await expect(page.getByRole('searchbox', { name: '搜索服务器成员', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '返回注销流程', exact: true })).toHaveCount(0);
  await expect(page.locator('.settings-header h1')).toHaveText('账号设置');
  const ownerTransfer = page.getByRole('dialog', { name: '选择接任成员', exact: true });
  if (withdraw) {
    await expect(ownerTransfer.locator('.member-picker-row')).toHaveCount(100);
    await ownerTransfer.locator('.member-picker-list').evaluate(element => { element.scrollTop = element.scrollHeight; });
    await expect(ownerTransfer.locator('.member-picker-row')).toHaveCount(101);
    expect(memberQueries).toContainEqual({ search: '', offset: 100 });
    await ownerTransfer.getByRole('searchbox').fill('朋友');
    await expect(ownerTransfer.locator('.member-picker-row')).toHaveCount(1);
    expect(memberQueries).toContainEqual({ search: '朋友', offset: 0 });
    await ownerTransfer.screenshot({ path: testInfo.outputPath('owner-transfer-picker.png'), animations: 'disabled' });
  }
  await ownerTransfer.getByRole('button', { name: '选择', exact: true }).click();
  const transferConfirmation = page.getByRole('dialog', { name: '在服务器确认转让', exact: true });
  await expect(transferConfirmation.locator('.member-identity')).toContainText('朋友');
  await expect(transferConfirmation.locator('.member-identity')).toContainText('账号 ID ' + recipient);
  await expect(transferConfirmation.locator('code')).toHaveText('sudo python3 install.py --transfer-owner ' + recipient);
  await expect(transferConfirmation).toContainText('请同步移交服务器权限');
  await transferConfirmation.getByRole('button', { name: '重新选择', exact: true }).click();
  await ownerTransfer.getByRole('button', { name: '已选择', exact: true }).click();
  await transferConfirmation.screenshot({ path: testInfo.outputPath('owner-transfer-confirm.png'), animations: 'disabled' });
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: async (text: string) => { document.body.dataset.command = text; } },
  }));
  await transferConfirmation.getByRole('button', { name: '复制命令' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-command', 'sudo python3 install.py --transfer-owner ' + recipient);
  expect(transferTargetId).toBeNull();
  // 模拟终端核对后发起，客户端只读取转让状态。
  transferTargetId = recipient;
  const pendingTransfer = page.getByRole('dialog', { name: '服主转让', exact: true });
  await expect(pendingTransfer.getByText('正在等待对方接受，完成前你仍是服主。', { exact: true })).toBeVisible({ timeout: 8000 });
  await pendingTransfer.getByRole('button', { name: '返回', exact: true }).click();
  await page.getByRole('dialog', { name: '注销账号', exact: true }).getByRole('button', { name: '查看转让', exact: true }).click();
  await expect(pendingTransfer.locator('.member-identity')).toContainText('朋友');
  if (!withdraw) {
    // 对方拒绝后，当前窗口自动读取权威状态；无需关闭或点击刷新。
    transferTargetId = null;
    await expect(pendingTransfer.getByText('当前没有待接受的转让。', { exact: true })).toBeVisible({ timeout: 8000 });
    await expect(pendingTransfer.getByRole('button', { name: '撤回转让', exact: true })).toHaveCount(0);
    await expect(pendingTransfer.getByRole('button', { name: '重新发起转让', exact: true })).toBeVisible();
  }
  if (withdraw) {
    await pendingTransfer.getByRole('button', { name: '撤回转让', exact: true }).click();
    await expect(pendingTransfer.getByText('转让已撤回，你仍是服主。', { exact: true })).toBeVisible();
    expect(transferTargetId).toBeNull();
    await pendingTransfer.getByRole('button', { name: '返回', exact: true }).click();
    transferTargetId = recipient; transferExpiry = new Date(Date.now() - 1000).toISOString();
    await page.getByRole('button', { name: '去转让服主', exact: true }).click();
    await expect(pendingTransfer.getByText('转让已过期，你仍是服主。', { exact: true })).toBeVisible();
    await expect(pendingTransfer.getByRole('button', { name: '撤回转让', exact: true })).toHaveCount(0);
    await expect(pendingTransfer.getByRole('button', { name: '重新发起转让', exact: true })).toBeVisible();
  }
  // 模拟接任者在另一设备确认，返回注销时必须重新获取服务器状态。
  administrator = false;
  await pendingTransfer.getByRole('button', { name: '返回', exact: true }).click();

  await expect(page.getByRole('button', { name: '去转让服主', exact: true })).toHaveCount(0);
  await expect(page.getByRole('dialog', { name: '注销账号', exact: true })).toBeVisible();
  await page.getByRole('dialog', { name: '注销账号', exact: true }).screenshot({ path: testInfo.outputPath('close-account-dialog.png') });
  await page.getByRole('button', { name: '处理群组', exact: true }).click();
  await page.getByRole('dialog', { name: '处理群组', exact: true }).screenshot({ path: testInfo.outputPath('group-disposition-dialog.png') });
  await page.getByRole('dialog', { name: '处理群组', exact: true }).getByRole('button', { name: '转让群主', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '转让群主', exact: true })).toBeVisible();
  await page.getByRole('dialog', { name: '转让群主', exact: true }).getByRole('button', { name: '解散群聊', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '解散群聊', exact: true });
  await expect(dialog.getByRole('button', { name: '确认解散', exact: true })).toBeDisabled();
  expect(dissolved).toBe(0);
  await dialog.getByLabel('输入群聊名称以确认').fill('待处理群组');
  await dialog.getByRole('button', { name: '确认解散', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByLabel(`请输入你的昵称“${user.nickname}”确认，此操作不能撤回`)).toBeVisible();
  expect(dissolved).toBe(1);
  expect(closed).toBe(0);
  await page.getByLabel(`请输入你的昵称“${user.nickname}”确认，此操作不能撤回`).fill('注销账号');
  await expect(page.getByRole('button', { name: '确认注销', exact: true })).toBeDisabled();
  await page.getByLabel(`请输入你的昵称“${user.nickname}”确认，此操作不能撤回`).fill(user.nickname);
  await page.getByRole('button', { name: '确认注销', exact: true }).click();
  await expect(page.getByText('测试注销失败，请重试', { exact: true })).toBeVisible();
  expect(closed).toBe(1);
});


test('接任服主无需密码，取消不发请求，失败可以重试', async ({ page }, testInfo) => {
  const user = { id: 'successor', nickname: '接任成员', avatar: '', signature: '', administrator: false };
  await page.route('**/api/auth/options', route => route.fulfill({ json: { mode: 'invite', qqAvailable: false } }));
  await page.route('**/api/auth/me', route => route.fulfill({ json: user }));
  await page.route('**/api/auth/session', route => route.fulfill({ json: user }));
  await page.route('**/api/groups', route => route.fulfill({ json: [] }));
  await page.route('**/api/presence/heartbeat', route => route.fulfill({ status: 204 }));
  await page.route('**/api/auth/account', route => route.fulfill({ json: {
    administrator: false, ownedGroups: [], transferTargetId: null,
    incomingTransfer: { ownerNickname: '原服主', expiresAt: '2099-01-01T00:00:00Z' },
  } }));
  let writes = 0;
  await page.route('**/api/auth/account/transfer/accept', route => {
    writes++;
    expect(route.request().postData()).toBeNull();
    return route.fulfill({ status: 503, json: { detail: '暂时无法接任' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(page.getByLabel('恢复密码（至少 6 位）', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '查看转让', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '接任服主', exact: true });
  await expect(dialog.locator('input')).toHaveCount(0);
  await expect(dialog).toContainText('收回原服主的终端权限');
  await dialog.screenshot({ path: testInfo.outputPath('owner-accept.png'), animations: 'disabled' });
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect(writes).toBe(0);
  await page.getByRole('button', { name: '查看转让', exact: true }).click();
  await dialog.getByRole('button', { name: '确认接任', exact: true }).click();
  await expect(dialog.getByText('暂时无法接任', { exact: true })).toBeVisible();
  expect(writes).toBe(1);
});


test('注销逐个处理群组，切换方式保留草稿并要求确认接任昵称', async ({ page }, testInfo) => {
  const user = { id: 'owner', nickname: '我', avatar: '', signature: '', administrator: false };
  let ownedGroups = [{ id: 'first', name: '第一群' }, { id: 'second', name: '第二群' }];
  let transfers = 0;
  await page.route('**/api/auth/options', route => route.fulfill({ json: { mode: 'invite', initialized: true, qqAvailable: false } }));
  await page.route('**/api/auth/me', route => route.fulfill({ json: user }));
  await page.route('**/api/auth/session', route => route.fulfill({ json: user }));
  await page.route('**/api/groups', route => route.fulfill({ json: [] }));
  await page.route('**/api/presence/heartbeat', route => route.fulfill({ status: 204 }));
  await page.route('**/api/auth/account', route => route.fulfill({ json: { administrator: false,
    ownedGroups, incomingTransfer: null, transferTargetId: null } }));
  const members = [{ userId: 'owner', nickname: '我', avatar: '', role: 'OWNER' },
    ...Array.from({ length: 30 }, (_, i) => ({ userId: `friend-${i}`, nickname: `朋友${i}`, avatar: '', role: 'MEMBER' }))];
  await page.route('**/api/groups/first/owner', route => {
    transfers++; expect(route.request().postDataJSON()).toEqual({ userId: 'friend-29' });
    ownedGroups = ownedGroups.filter(group => group.id !== 'first');
    return route.fulfill({ json: { id: 'first', name: '第一群', role: 'MEMBER', members, memberCount: members.length, avatar: '', description: '' } });
  });
  await page.route(/\/api\/groups\/(first|second)$/, route => {
    const id = new URL(route.request().url()).pathname.split('/').at(-1)!;
    if (route.request().method() === 'DELETE') { ownedGroups = ownedGroups.filter(group => group.id !== id); return route.fulfill({ status: 204 }); }
    return route.fulfill({ json: { id, name: id === 'first' ? '第一群' : '第二群', role: 'OWNER', members, memberCount: members.length, avatar: '', description: '' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '注销账号', exact: true }).click();
  await expect(page.getByRole('button', { name: '处理群组', exact: true })).toHaveCount(1);
  await expect(page.locator('.closure-group-names')).toHaveText('第一群、第二群');
  await page.getByRole('button', { name: '处理群组', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '处理群组', exact: true })).toContainText('还有 1 个群聊待处理');
  await page.getByRole('button', { name: '转让群主', exact: true }).click();
  let dialog = page.getByRole('dialog', { name: '转让群主', exact: true });
  await expect(dialog.getByRole('button', { name: '下一页', exact: true })).toHaveCount(0);
  await expect(dialog.locator('.member-picker-row')).toHaveCount(31);
  expect(await dialog.locator('.member-picker-list').evaluate(element => getComputedStyle(element).overflowY)).toBe('auto');
  await dialog.getByRole('searchbox').fill('朋友29');
  await dialog.getByRole('button', { name: '选择', exact: true }).click();
  await dialog.getByLabel('输入对方昵称以确认').fill('朋友');
  await expect(dialog.getByRole('button', { name: '确认转让', exact: true })).toBeDisabled();
  await dialog.getByRole('button', { name: '解散群聊', exact: true }).click();
  const dissolve = page.getByRole('dialog', { name: '解散群聊', exact: true });
  await dissolve.getByLabel('输入群聊名称以确认').fill('第一');
  await dissolve.getByRole('button', { name: '转让群主', exact: true }).click();
  await expect(dialog.getByLabel('输入对方昵称以确认')).toHaveValue('朋友');
  await expect(dialog.locator('.management-page:not([inert]) .member-identity')).toContainText('朋友29');
  await expect(dialog.locator('.management-header .confirmation-copy')).toContainText('朋友29');
  expect(await dialog.locator('.management-header .confirmation-copy').evaluate(element => getComputedStyle(element).userSelect)).toBe('text');
  await dialog.getByRole('button', { name: '解散群聊', exact: true }).click();
  await expect(dissolve.getByLabel('输入群聊名称以确认')).toHaveValue('第一');
  await dissolve.getByRole('button', { name: '转让群主', exact: true }).click();
  await dialog.getByLabel('输入对方昵称以确认').fill('朋友29');
  await dialog.screenshot({ path: testInfo.outputPath('group-transfer-confirm.png'), animations: 'disabled' });
  await dialog.getByRole('button', { name: '确认转让', exact: true }).click();
  const next = page.getByRole('dialog', { name: '处理群组', exact: true });
  await expect(next).toContainText('第二群');
  await expect(next).not.toContainText('个群聊待处理');
  expect(transfers).toBe(1);
  await next.getByRole('button', { name: '解散群聊', exact: true }).click();
  await dissolve.getByLabel('输入群聊名称以确认').fill('第二群');
  await dissolve.getByRole('button', { name: '确认解散', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: '群聊“第二群”已解散。' })).toBeVisible();
  await expect(page.getByLabel(`请输入你的昵称“${user.nickname}”确认，此操作不能撤回`)).toBeVisible();
  expect(ownedGroups).toHaveLength(0);
});
