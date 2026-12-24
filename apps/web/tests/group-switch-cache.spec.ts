import { expect, test, type Route } from '@playwright/test';

const self = { id: 'cache-self', nickname: '自己', avatar: '', administrator: false };
const joinedAt = '2026-12-01T00:00:00Z';
const groups = ['甲', '乙'].map(name => ({
  id: 'group-' + name, name: '测试群' + name, description: '', avatar: '', role: 'MEMBER',
  memberCount: 3, createdAt: joinedAt, updatedAt: joinedAt,
  members: [{ userId: self.id, nickname: self.nickname, avatar: '', role: 'MEMBER', joinedAt },
    { userId: 'online-' + name, nickname: '在线成员' + name, avatar: '', role: 'MEMBER', joinedAt },
    { userId: 'hidden-' + name, nickname: '隐身成员' + name, avatar: '', role: 'MEMBER', joinedAt }],
}));

test('弱网下切回群复用资料与在线状态，后台变更仍能到达', async ({ page }, testInfo) => {
  const baseline = process.env.GROUP_CACHE_BASELINE === '1';
  const counts = { detail: 0, presence: 0, change: 0, voice: 0, occupancy: 0 };
  const waiters = new Map<string, Route>();
  let latency = 0;
  let measuring = false;
  let version = 1;
  let firstAccessible = true;
  let secondAccessible = true;
  let failMessages = false;
  let freshGroupList: Route | undefined;
  const messageText = (name: string) => '缓存消息 · ' + name;
  const [first, second] = groups;
  await page.route(url => url.pathname.startsWith('/api/'), async route => {
    const { pathname, searchParams } = new URL(route.request().url());
    const segments = pathname.split('/');
    const group = groups.find(group => group.id === decodeURIComponent(segments[3] ?? ''));
    const respond = async (kind: keyof typeof counts, json: unknown) => {
      if (measuring) counts[kind]++;
      if (latency) await new Promise(resolve => setTimeout(resolve, latency));
      await route.fulfill({ json }).catch(error => {
        if (!/Target page|Invalid InterceptionId|Request.*(canceled|cancelled)/i.test(String(error))) throw error;
      });
    };
    if (pathname === '/api/auth/options') return route.fulfill({ json: { mode: 'invite' } });
    if (pathname === '/api/auth/me' || pathname === '/api/auth/session') return route.fulfill({ json: self });
    if (pathname === '/api/presence/heartbeat') return route.fulfill({ status: 204 });
    if (pathname === '/api/groups') {
      if (!secondAccessible) return route.fulfill({ json: [] });
      if (!firstAccessible) { freshGroupList = route; return; }
      return route.fulfill({ json: groups.map(({ members, ...detail }) => detail) });
    }
    if (group === second && route.request().method() === 'DELETE' && pathname.endsWith('/members/' + self.id)) {
      secondAccessible = false;
      return route.fulfill({ status: 204 });
    }
    if (pathname === '/api/rtc/room-occupancies') {
      return respond('occupancy', groups.map(group => ({ groupId: group.id, participantCount: 1 })));
    }
    if (pathname === '/api/rtc/room-summary') {
      const member = groups.find(group => group.id === searchParams.get('groupId'))!.members[2];
      return respond('voice', { participantCount: 1, participants: [{ participantIdentity: 'user-' + member.userId, displayName: member.nickname }] });
    }
    if (group && pathname.endsWith('/messages')) {
      if (group === first && !firstAccessible) {
        return route.fulfill({ status: 404, json: { code: 'GROUP_NOT_FOUND', detail: '已离开群组' } });
      }
      if (failMessages) return route.abort('internetdisconnected');
      const messages = searchParams.has('afterMessageId') ? [] : [{ id: 'msg-' + group.id, type: 'TEXT',
        senderUserId: group.members[1].userId, senderNickname: group.members[1].nickname,
        content: messageText(group.name), attachment: null, createdAt: joinedAt }];
      return route.fulfill({ json: { messages, hasMore: false } });
    }
    if (group && segments.length === 4) {
      const members = group.members.map(member => version === 2 && group === first && member.userId === 'online-甲'
        ? { ...member, nickname: '更新后的成员甲' } : member);
      return respond('detail', { ...group, members });
    }
    if (group && pathname.endsWith('/presences')) {
      return respond('presence', group.members.map((member, index) => ({ userId: member.userId,
        status: index === 2 || (version === 2 && group === first && index === 1) ? 'OFFLINE' : 'ONLINE',
        lastSeenAt: null, activityType: null, activityName: null, activityStartedAt: null })));
    }
    if (group && pathname.endsWith('/presence-changes')) {
      if (searchParams.get('version') === String(version)) {
        if (measuring) counts.change++;
        waiters.set(group.id, route);
        return;
      }
      return respond('change', { serverInstanceId: 'cache-test', version, detailVersion: version, changed: true });
    }
    return route.fulfill({ status: 404, json: { detail: '未提供的测试接口' } });
  });

  const rows = page.locator('#group-members-sidebar .group-member-row');
  const select = (name: string) => page.getByRole('button', { name: new RegExp('^' + name + '，') });
  const cachedKinds = (groupId: string) => page.evaluate(async (id) => {
    const request = indexedDB.open('lycan-content-cache');
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const entries = db.transaction('entries').objectStore('entries').getAll();
      return await new Promise<string[]>((resolve, reject) => {
        entries.onsuccess = () => resolve(entries.result
          .filter(entry => entry.groupId === id).map(entry => entry.kind as string).sort());
        entries.onerror = () => reject(entries.error);
      });
    } finally { db.close(); }
  }, groupId);
  await page.goto('/');
  await expect(page.locator('.app-loading')).toHaveCount(0);
  for (const group of groups) {
    await select(group.name).click();
    await expect(rows).toHaveCount(3);
    await expect(page.getByText(messageText(group.name), { exact: true })).toBeVisible();
    await expect.poll(() => waiters.has(group.id)).toBe(true);
    await expect(page.locator('.voice-preview')).toContainText(group.members[2].nickname);
    const hidden = rows.filter({ hasText: group.members[2].nickname });
    await expect(hidden).toHaveClass(/is-offline/);
    await expect(hidden.getByLabel('离线', { exact: true })).toHaveCount(1);
    await expect(hidden).not.toContainText('语音中');
  }
  await expect(rows.filter({ hasText: second.members[1].nickname }).getByLabel('在线', { exact: true })).toHaveCount(1);

  latency = 600;
  measuring = true;
  const frames = await page.evaluate(async ({ groupNames, memberNames }) => {
    let blank = 0;
    let missingPresence = 0;
    let samples = 0;
    for (let index = 0; index < 7; index++) {
      const target = index % 2;
      const button = [...document.querySelectorAll<HTMLButtonElement>('.group-button')]
        .find(button => button.getAttribute('aria-label')?.startsWith(groupNames[target] + '，'))!;
      button.click();
      const until = performance.now() + 125;
      do {
        await new Promise(requestAnimationFrame);
        const row = [...document.querySelectorAll('#group-members-sidebar .group-member-row')]
          .find(row => row.textContent?.includes(memberNames[target]));
        if (!row) blank++;
        else if (!row.querySelector('.status-dot.ONLINE')) missingPresence++;
        samples++;
      } while (performance.now() < until);
    }
    return { samples, blank, missingPresence };
  }, { groupNames: groups.map(group => group.name), memberNames: groups.map(group => group.members[1].nickname) });
  measuring = false;
  console.log(JSON.stringify({ baseline, latency, switches: 7, frames, counts }));
  if (baseline) return;

  expect(frames.blank).toBe(0);
  expect(frames.missingPresence).toBe(0);
  expect(counts.detail).toBe(0);
  expect(counts.presence).toBe(0);
  expect(counts.voice).toBe(0);
  await page.screenshot({ path: testInfo.outputPath('warm-group.png') });

  failMessages = true;
  const offline = page.waitForEvent('requestfailed', request =>
    new URL(request.url()).pathname === '/api/groups/' + encodeURIComponent(second.id) + '/messages');
  await select(second.name).click();
  await offline;
  await expect(page.getByText(messageText(second.name), { exact: true })).toBeVisible();
  await expect(rows.filter({ hasText: second.members[1].nickname })).toHaveCount(1);
  await expect(page.locator('.voice-preview')).toContainText(second.members[2].nickname);
  failMessages = false;
  await select(first.name).click();

  version = 2;
  await waiters.get(first.id)!.fulfill({ json: { serverInstanceId: 'cache-test', version, detailVersion: version, changed: true } });
  await expect(rows).toContainText([self.nickname, first.members[1].nickname, first.members[2].nickname]);
  const changed = rows.filter({ hasText: '更新后的成员甲' });
  await expect(changed).toHaveClass(/is-offline/);
  await expect(page.locator('.voice-preview')).toContainText(first.members[2].nickname);

  await expect.poll(() => new URL(waiters.get(first.id)!.request().url()).searchParams.get('version')).toBe('2');
  await expect.poll(() => cachedKinds(first.id)).toEqual(expect.arrayContaining(['members', 'messages']));
  await expect.poll(() => cachedKinds(second.id)).toEqual(expect.arrayContaining(['members', 'messages']));
  firstAccessible = false;
  await expect(select(first.name)).toHaveCount(0);
  await expect.poll(() => freshGroupList !== undefined).toBe(true);
  await expect(rows.filter({ hasText: second.members[1].nickname })).toHaveCount(1);
  await expect(page.locator('.voice-preview')).toContainText(second.members[2].nickname);
  await expect(page.getByText(messageText(first.name), { exact: true })).toHaveCount(0);
  await expect(page.getByText(messageText(second.name), { exact: true })).toBeVisible();
  await expect.poll(() => cachedKinds(first.id)).toEqual([]);
  await expect.poll(() => cachedKinds(second.id)).toEqual(expect.arrayContaining(['members', 'messages']));
  // 列表落后于失权通知时，不能立刻把已移出的群加回来。
  await freshGroupList!.fulfill({ json: groups.map(({ members, ...summary }) => summary) });
  await page.screenshot({ path: testInfo.outputPath('group-access-revoked.png') });
  await expect(select(first.name)).toHaveCount(0);

  await page.getByRole('button', { name: '群组菜单', exact: true }).click();
  await page.getByRole('button', { name: '群组设置', exact: true }).click();
  await page.getByRole('button', { name: '退出群聊', exact: true }).click();
  await page.getByRole('dialog', { name: '退出群聊' }).getByRole('button', { name: '取消' }).click();
  await page.getByRole('dialog', { name: '群组设置' }).getByRole('button', { name: '退出群聊' }).click();
  await page.getByRole('dialog', { name: '退出群聊' }).getByRole('button', { name: '退出群聊', exact: true }).click();
  await expect(select(second.name)).toHaveCount(0);
  await expect(rows).toHaveCount(0);
  await expect(page.locator('.voice-preview')).toHaveCount(0);
  await expect(page.getByText(messageText(second.name), { exact: true })).toHaveCount(0);
  await expect.poll(() => cachedKinds(second.id)).toEqual([]);
});
