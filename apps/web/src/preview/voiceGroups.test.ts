import { expect, it } from 'vitest';
import { createVoiceGroups } from './voiceGroups';

function fixture() {
  const rooms = createVoiceGroups('me');
  rooms.groups = [{ id: 0, name: '默认', private: false }, { id: 1, name: '怪猎', private: false },
    { id: 2, name: '双人', private: true }];
  rooms.membership = { me: 0, A: 1, B: 2 };
  return rooms;
}

it('默认可浏览公开画面，预览不会切换自己的语音分组', () => {
  const rooms = fixture();
  expect(rooms.visible('A')).toBe(true);
  expect(rooms.visible('B')).toBe(false);
  rooms.selected = 1;
  expect(rooms.visible('me')).toBe(false);
  expect(rooms.joined).toBe(0);
  rooms.selected = 2;
  expect(rooms.locked).toBe(true);
  expect(rooms.visible('B')).toBe(false);
  rooms.join(2);
  expect(rooms.visible('B')).toBe(true);
  expect(rooms.locked).toBe(false);
  rooms.disband();
  expect(rooms.count(0)).toBe(2);
  expect(rooms.selected).toBe(0);
  expect(rooms.groups.map(group => group.id)).toEqual([0, 1]);
});

it('最后一人离开后移除临时组，默认组保留', () => {
  const rooms = fixture();
  rooms.groups.push({ id: 3, name: '临时', private: false });
  rooms.join(3);
  expect(rooms.groups.map(group => group.id)).toEqual([0, 1, 2, 3]);
  rooms.join(1);
  expect(rooms.groups.map(group => group.id)).toEqual([0, 1, 2]);
});
