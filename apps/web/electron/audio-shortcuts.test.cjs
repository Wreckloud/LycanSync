const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createAudioShortcuts, parseBinding, validateBindings } = require('./audio-shortcuts.cjs');
const { createMediaBackgroundPolicy } = require('./media-background.cjs');

function fixture(onActivityChanged) {
  const registered = new Map(), sent = [], hooks = new Map();
  const operations = { register: 0, unregister: 0 };
  let rejectedKey;
  let held = false;
  const releases = [];
  const window = { isDestroyed: () => false, getNativeWindowHandle: () => Buffer.alloc(8, 1),
    hookWindowMessage: (id, fn) => hooks.set(id, fn), unhookWindowMessage: id => hooks.delete(id),
    webContents: { send: (...message) => sent.push(message) } };
  const bridge = {
    audioHotkeyPressed: () => held,
    registerAudioHotkey: (_window, id, modifiers, key) => {
      operations.register++;
      if (key === rejectedKey) throw new Error('occupied');
      assert.equal(registered.has(id), false);
      registered.set(id, { modifiers, key });
    },
    unregisterAudioHotkey: (_window, id) => { operations.unregister++; assert.equal(registered.delete(id), true); },
  };
  const shortcuts = createAudioShortcuts({ getWindow: () => window, bridge: () => bridge,
    onRelease: () => releases.push(true), onActivityChanged });
  const owner = shortcuts.begin();
  return { shortcuts, owner, registered, sent, hooks, releases, operations, bridge,
    setHeld: value => { held = value; }, rejectKey: key => { rejectedKey = key; },
    press: id => { const param = Buffer.alloc(8); param.writeUInt32LE(id); hooks.get(0x0312)?.(param); } };
}

test('接受单键与组合键，拒绝保留键、非法顺序和重复动作', () => {
  assert.deepEqual(parseBinding('Ctrl+Alt+Shift+M'), { modifiers: 7, key: 77 });
  assert.deepEqual(parseBinding('F11'), { modifiers: 0, key: 122 });
  assert.deepEqual(parseBinding('M'), { modifiers: 0, key: 77 });
  assert.deepEqual(parseBinding('Shift+F'), { modifiers: 4, key: 70 });
  assert.deepEqual(parseBinding(';'), { modifiers: 0, key: 0xba });
  assert.deepEqual(parseBinding('Ctrl+;'), { modifiers: 2, key: 0xba });
  for (const [key, virtualKey] of Object.entries({ ';': 0xba, '=': 0xbb, ',': 0xbc, '-': 0xbd, '.': 0xbe,
    '/': 0xbf, '`': 0xc0, '[': 0xdb, '\\': 0xdc, ']': 0xdd, "'": 0xde })) {
    assert.deepEqual(parseBinding(key), { modifiers: 0, key: virtualKey });
    assert.deepEqual(parseBinding(`Ctrl+Alt+Shift+${key}`), { modifiers: 7, key: virtualKey });
  }
  for (const value of ['F12', 'Win+M', 'Alt+F4', 'Ctrl+Ctrl+M', 'Alt+Ctrl+M', 'Enter', 'Ctrl', '中文', 'constructor', null]) {
    assert.throws(() => parseBinding(value));
  }
  assert.throws(() => validateBindings({ microphone: 'Ctrl+M', listening: 'Ctrl+M', pushToTalk: '', recording: '' }), /同一快捷键/);
  assert.throws(() => validateBindings({ microphone: '', listening: '', pushToTalk: 'F2', recording: 'F2' }), /同一快捷键/);
  assert.throws(() => validateBindings({ microphone: '', listening: '', other: '' }));
});

test('单键按键发言在确认松开后停止，录入期间注销且结束录入恢复', () => {
  const f = fixture();
  try {
    f.shortcuts.configure(f.owner, { microphone: 'M', listening: 'L', pushToTalk: ';', recording: '' }, true);
    f.shortcuts.activate(f.owner, 'room');
    assert.deepEqual(f.registered.get(0x4c03), { modifiers: 0, key: 0xba });
    f.setHeld(true); f.press(0x4c03);
    const sequence = f.sent.at(-1)[1].sequence;
    assert.equal(f.shortcuts.readHold(f.owner, 'room', sequence), true);
    f.setHeld(false);
    assert.equal(f.shortcuts.readHold(f.owner, 'room', sequence), false);
    f.shortcuts.capture(f.owner, true);
    assert.equal(f.registered.size, 0);
    f.shortcuts.capture(f.owner, false);
    assert.equal(f.registered.size, 3);
  } finally { f.shortcuts.end(f.owner); }
});

test('按键说话仅在启用时注册，真实松开后撤销授权，旧房间与旧按下不能续期', () => {
  const f = fixture();
  const bindings = { microphone: '', listening: '', pushToTalk: 'F2', recording: '' };
  f.shortcuts.configure(f.owner, bindings, false);
  f.shortcuts.activate(f.owner, 'room');
  assert.equal(f.registered.size, 0);
  f.shortcuts.configure(f.owner, bindings, true);
  assert.equal(f.registered.has(0x4c03), true);
  f.setHeld(true); f.press(0x4c03);
  const first = f.sent.at(-1)[1];
  assert.equal(first.held, true);
  assert.equal(f.shortcuts.readHold(f.owner, 'room', first.sequence), true);
  assert.equal(f.shortcuts.readHold(f.owner, 'old-room', first.sequence), false);
  f.setHeld(false);
  assert.equal(f.shortcuts.readHold(f.owner, 'room', first.sequence), false);
  assert.equal(f.releases.length, 1);
  assert.equal(f.sent.at(-1)[1].held, false);
  f.setHeld(true); f.press(0x4c03);
  const next = f.sent.at(-1)[1];
  assert.equal(f.shortcuts.readHold(f.owner, 'room', first.sequence), false);
  assert.equal(f.shortcuts.readHold(f.owner, 'room', next.sequence), true);
  f.shortcuts.end(f.owner);
});

test('锁屏与休眠分别拦住按键，恢复后必须松开旧组合再按；结束回收等待计时器', async () => {
  const f = fixture();
  f.shortcuts.configure(f.owner, { microphone: '', listening: '', pushToTalk: 'F2', recording: '' }, true);
  f.shortcuts.activate(f.owner, 'room');
  f.setHeld(true); f.press(0x4c03);
  f.shortcuts.block('lock', true);
  f.shortcuts.block('sleep', true);
  assert.equal(f.releases.length, 1);
  f.shortcuts.block('sleep', false);
  f.press(0x4c03);
  assert.equal(f.sent.at(-1)[1].held, false);
  f.shortcuts.block('lock', false);
  f.press(0x4c03);
  assert.equal(f.sent.at(-1)[1].held, false);
  f.setHeld(false);
  await new Promise(resolve => setTimeout(resolve, 65));
  f.setHeld(true); f.press(0x4c03);
  assert.equal(f.sent.at(-1)[1].held, true);
  f.shortcuts.end(f.owner);
  assert.equal(f.registered.size, 0);
});

test('共享与按键说话按任意顺序结束，最后一个用途才恢复原页面节流状态', () => {
  for (const original of [false, true]) {
    for (const first of ['video', 'pushToTalk']) {
      const update = createMediaBackgroundPolicy();
      let current = original;
      const renderer = { isDestroyed: () => false, getBackgroundThrottling: () => current,
        setBackgroundThrottling: value => { current = value; } };
      const second = first === 'video' ? 'pushToTalk' : 'video';
      update(renderer, first, true);
      update(renderer, second, true);
      assert.equal(current, false);
      update(renderer, first, false);
      assert.equal(current, false);
      update(renderer, second, false);
      assert.equal(current, original);
    }
  }
});

test('只在当前通话注册，事件只包含动作和会话，离房释放', () => {
  const f = fixture();
  f.shortcuts.configure(f.owner, { microphone: 'Ctrl+M', listening: 'Alt+F2', pushToTalk: '', recording: 'Ctrl+Shift+R' });
  assert.equal(f.registered.size, 0);
  f.shortcuts.activate(f.owner, 'room-one');
  assert.equal(f.registered.size, 3);
  f.press(0x4c01);
  assert.deepEqual(f.sent, [['audio-shortcuts:action', { owner: f.owner, roomId: 'room-one', action: 'microphone' }]]);
  assert.deepEqual(f.registered.get(0x4c04), { modifiers: 6, key: 82 });
  f.press(0x4c04);
  assert.deepEqual(f.sent.at(-1), ['audio-shortcuts:action', { owner: f.owner, roomId: 'room-one', action: 'recording' }]);
  f.shortcuts.activate(f.owner, null);
  f.press(0x4c01);
  f.press(0x4c04);
  assert.equal(f.sent.length, 2);
  assert.equal(f.registered.size, 0);
});

test('录入暂停两项绑定，冲突恢复原绑定且不会假报配置成功', () => {
  const f = fixture();
  f.shortcuts.configure(f.owner, { microphone: 'Ctrl+M', listening: 'Ctrl+L', pushToTalk: '', recording: '' });
  f.shortcuts.activate(f.owner, 'room');
  f.shortcuts.capture(f.owner, true);
  assert.equal(f.registered.size, 0);
  f.press(0x4c01);
  assert.equal(f.sent.length, 0);
  f.rejectKey(75);
  assert.throws(() => f.shortcuts.configure(f.owner, { microphone: 'Ctrl+K', listening: 'Ctrl+L', pushToTalk: '', recording: '' }), /占用/);
  assert.equal(f.registered.get(0x4c01).key, 77);
  assert.equal(f.registered.get(0x4c02).key, 76);
});

test('通话中保存相同快捷键不重复注册，也不中断正在按键发言', context => {
  const f = fixture();
  context.after(() => f.shortcuts.end(f.owner));
  const bindings = { microphone: 'Ctrl+M', listening: 'Ctrl+L', pushToTalk: 'F2', recording: 'Ctrl+R' };
  f.shortcuts.configure(f.owner, bindings, true);
  f.shortcuts.activate(f.owner, 'room');
  f.setHeld(true);
  f.press(0x4c03);
  const { sequence } = f.sent.at(-1)[1];
  assert.equal(f.shortcuts.readHold(f.owner, 'room', sequence), true);
  Object.assign(f.operations, { register: 0, unregister: 0 });

  f.shortcuts.configure(f.owner, { ...bindings }, true);

  assert.deepEqual({ ...f.operations }, { register: 0, unregister: 0 });
  assert.equal(f.releases.length, 0);
  assert.equal(f.shortcuts.readHold(f.owner, 'room', sequence), true);
});

test('通话中变更配置只注册一轮，录入暂停后保存相同配置会恢复绑定', context => {
  const f = fixture();
  context.after(() => f.shortcuts.end(f.owner));
  const bindings = { microphone: 'Ctrl+M', listening: 'Ctrl+L', pushToTalk: 'F2', recording: 'Ctrl+R' };
  f.shortcuts.configure(f.owner, bindings, true);
  f.shortcuts.activate(f.owner, 'room');
  Object.assign(f.operations, { register: 0, unregister: 0 });

  const changed = { ...bindings, microphone: 'Ctrl+K' };
  f.shortcuts.configure(f.owner, changed, true);
  assert.deepEqual({ ...f.operations }, { register: 4, unregister: 4 });
  assert.equal(f.registered.get(0x4c01).key, 75);

  f.shortcuts.capture(f.owner, true);
  Object.assign(f.operations, { register: 0, unregister: 0 });
  f.shortcuts.configure(f.owner, changed, true);
  assert.deepEqual({ ...f.operations }, { register: 4, unregister: 0 });
  assert.equal(f.registered.size, 4);
});

test('恢复旧绑定失败后，保存相同配置仍会尝试注册', context => {
  const f = fixture();
  context.after(() => f.shortcuts.end(f.owner));
  const bindings = { microphone: 'Ctrl+M', listening: '', pushToTalk: '', recording: '' };
  f.shortcuts.configure(f.owner, bindings);
  f.shortcuts.activate(f.owner, 'room');
  f.rejectKey(77);
  assert.throws(() => f.shortcuts.configure(f.owner, { ...bindings, listening: 'Ctrl+L' }), /占用/);
  assert.equal(f.registered.size, 0);
  f.rejectKey(undefined);

  f.shortcuts.configure(f.owner, bindings);

  assert.equal(f.registered.get(0x4c01).key, 77);
});

test('按住发言键时更换会话，旧房间只撤销一次发言和后台保活', () => {
  const activity = [];
  const f = fixture(active => activity.push(active));
  const bindings = { microphone: '', listening: '', pushToTalk: 'F2', recording: '' };
  f.shortcuts.configure(f.owner, bindings, true);
  f.shortcuts.activate(f.owner, 'old');
  f.setHeld(true); f.press(0x4c03);
  const pressed = f.sent.at(-1)[1];
  activity.length = 0;
  const next = f.shortcuts.begin();
  assert.deepEqual(f.sent.at(-1)[1], { ...pressed, held: false, sequence: pressed.sequence + 1 });
  assert.equal(f.releases.length, 1);
  assert.deepEqual(activity, [false]);
  assert.equal(f.registered.size, 0);
  f.setHeld(false);
  f.shortcuts.configure(next, bindings, true);
  f.shortcuts.activate(next, 'new');
  f.setHeld(true); f.press(0x4c03);
  assert.equal(f.sent.at(-1)[1].sequence, pressed.sequence + 2);
  f.shortcuts.end(next);
});

test('旧窗口注销失败时，开始新会话前仍会重试释放残留的快捷键', () => {
  const f = fixture();
  f.shortcuts.configure(f.owner, { microphone: 'M', listening: '', pushToTalk: '', recording: '' });
  f.shortcuts.activate(f.owner, 'room');
  const unregister = f.bridge.unregisterAudioHotkey;
  f.bridge.unregisterAudioHotkey = () => { throw new Error('busy'); };
  assert.throws(() => f.shortcuts.end(f.owner), /停止快捷键/);
  assert.throws(() => f.shortcuts.begin(), /停止快捷键/);
  f.bridge.unregisterAudioHotkey = unregister;
  const next = f.shortcuts.begin();
  assert.equal(f.registered.size, 0);
  f.shortcuts.end(next);
});

test('失效会话不能修改配置或清理新会话，结束后释放窗口消息钩子', () => {
  const f = fixture();
  const next = f.shortcuts.begin();
  assert.throws(() => f.shortcuts.activate(f.owner, 'old'), /失效/);
  f.shortcuts.configure(next, { microphone: 'Ctrl+M', listening: '', pushToTalk: '', recording: '' });
  f.shortcuts.activate(next, 'new');
  f.shortcuts.end(f.owner);
  assert.equal(f.registered.size, 1);
  f.shortcuts.end(next);
  assert.equal(f.registered.size, 0);
  assert.equal(f.hooks.size, 0);
});
