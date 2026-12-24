import { expect, it, vi } from 'vitest';
import { authenticatedFetch } from '../auth/authApi';
import { createVoiceGroups } from './voiceGroups';

vi.mock('../auth/authApi', () => ({ authenticatedFetch: vi.fn() }));

const groups = [{ id: 1, name: '怪猎', restricted: false }, { id: 2, name: '双人', restricted: true }];
function fixture() {
  const rooms = createVoiceGroups('me', 'chat', () => 'PA_local');
  rooms.sync(JSON.stringify({ version: 1, groups, membership: { A: 1, B: 2 } }));
  return rooms;
}

it('默认只显示本组，切换预览不迁移本人的共享或声音', () => {
  const rooms = fixture();
  expect(rooms.current).toEqual({ id: 0, name: '分组1', restricted: false });
  expect(rooms.visible('A')).toBe(false);
  rooms.selected = 1;
  expect(rooms.visible('A')).toBe(true);
  expect(rooms.visible('me')).toBe(false);
  expect(rooms.sameGroup('A')).toBe(false);
  expect(rooms.joined).toBe(0);
  rooms.selected = 2;
  expect(rooms.locked).toBe(true);
  expect(rooms.visible('B')).toBe(false);
  expect(rooms.canWatch('me', 'B')).toBe(true);
});

it('加入以服务器确认为准，解散后迟到的旧快照不能复活分组', async () => {
  const rooms = fixture();
  rooms.selected = 2;
  const joined = JSON.stringify({ version: 2, groups, membership: { me: 2, A: 1, B: 2 } });
  vi.mocked(authenticatedFetch).mockResolvedValueOnce(new Response(joined));
  const request = rooms.change('JOIN', 2);
  expect(rooms.joined).toBe(0);
  expect(await request).toBe(true);
  expect(JSON.parse(String(vi.mocked(authenticatedFetch).mock.calls[0][1]?.body)))
    .toEqual({ action: 'JOIN', groupId: 'chat', participantSid: 'PA_local', teamId: 2 });
  expect(rooms.visible('B')).toBe(true);
  expect(rooms.sameGroup('B')).toBe(true);
  expect(rooms.canWatch('me', 'A')).toBe(false);
  rooms.sync(JSON.stringify({ version: 3, groups: [groups[0]], membership: { A: 1 } }));
  rooms.sync(joined);
  expect(rooms.selected).toBe(0);
  expect(rooms.joined).toBe(0);
  expect(rooms.visible('B')).toBe(true);
  expect(rooms.visible('A')).toBe(false);
});

it('加入失败仍留在原组，正在浏览的组消失时返回自己的组', async () => {
  const rooms = fixture();
  rooms.selected = 1;
  vi.mocked(authenticatedFetch).mockRejectedValueOnce(new Error('offline'));
  expect(await rooms.change('JOIN', 1)).toBe(false);
  expect(rooms.joined).toBe(0);
  expect(rooms.error).toBeTruthy();
  rooms.sync(JSON.stringify({ version: 2, groups: [groups[1]], membership: { B: 2 } }));
  expect(rooms.selected).toBe(0);
});
