const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');
const { createActivityHelper, normalizeActivity, normalizeMappings } = require('./activity-helper.cjs');

function fixture(enabled = true, autoStart = true) {
  const children = [];
  const readers = [];
  const activities = [];
  const timers = new Map();
  let timerId = 0;
  let clock = 0;
  const monitor = createActivityHelper({ enabled, executablePath: () => 'test-helper',
    onActivity: (activity) => activities.push(activity), fileExists: () => true,
    spawnProcess: () => {
      const child = new EventEmitter();
      child.stdout = {};
      child.commands = [];
      child.stdin = new EventEmitter();
      child.stdin.write = (line, callback) => { child.commands.push(JSON.parse(line)); callback?.(); };
      child.kill = () => child.emit('exit');
      children.push(child);
      return child;
    },
    openLines: () => {
      const reader = new EventEmitter();
      reader.close = () => {};
      readers.push(reader);
      return reader;
    },
    schedule: (callback, delay) => { timers.set(++timerId, { callback, delay }); return timerId; },
    cancel: (id) => timers.delete(id),
    now: () => clock,
  });
  if (autoStart) monitor.start();
  const reply = (index, command, result = {}) => readers[index].emit('line', JSON.stringify({ requestId: command.requestId, ...result }));
  const activity = (index, name, type = 'GAME', configurationId = children[index].commands.findLast((command) => command.method === 'configure').requestId) => {
    readers[index].emit('line', JSON.stringify({ configurationId, activityType: name ? type : null,
      activityName: name, startedAtEpochSeconds: Math.floor(Date.now() / 1000) }));
  };
  if (enabled && autoStart) reply(0, children[0].commands[0]);
  return { monitor, children, readers, activities, timers, reply, activity,
    advanceClock: (milliseconds) => { clock += milliseconds; } };
}

test('更新准备完成不提前枚举活动，进入账号后的真实配置按需启动一次', async () => {
  const f = fixture(true, false);
  const main = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const handlers = new Map();
  const state = { closing: false, startupReady: false, currentActivity: null,
    trustedSender: event => event.trusted,
    startupUpdate: { start: async () => ({ phase: 'ready' }) },
    activityMonitor: f.monitor,
    nativeVideo: { prepare: async () => {} },
    ipcMain: { handle: (name, callback) => handlers.set(name, callback) } };
  for (const [from, to] of [["ipcMain.handle('update:startup'", "ipcMain.handle('update:state:get'"],
    ["ipcMain.handle('activity:current'", "ipcMain.handle('media:capabilities'"]]) {
    const start = main.indexOf(from), end = main.indexOf(to, start);
    assert.ok(start >= 0 && end > start);
    runInNewContext(main.slice(start, end), state);
  }
  try {
    await assert.rejects(handlers.get('update:startup')({ trusted: false }), /当前不能检查更新/);
    await handlers.get('update:startup')({ trusted: true });
    await handlers.get('update:startup')({ trusted: true });
    assert.equal(state.startupReady, true);
    assert.equal(f.children.length, 0);
    const configuration = handlers.get('activity:configure')({ trusted: true }, []);
    assert.equal(f.children.length, 1);
    assert.equal(f.children[0].commands.length, 1);
    f.reply(0, f.children[0].commands[0]);
    await configuration;
    const updated = handlers.get('activity:configure')({ trusted: true }, [{ executable: 'c:\\test.exe', name: '合成程序' }]);
    f.reply(0, f.children[0].commands.at(-1));
    await updated;
    assert.equal(f.children.length, 1);
    assert.equal(f.children[0].commands.at(-1).mappings[0].name, '合成程序');
  } finally { f.monitor.stop(); }
});

test('返回账号页停止待确认配置，旧进程迟到与失败不能影响新账号', async () => {
  const f = fixture();
  const main = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const start = main.indexOf('async function returnToAccountEntry()');
  const end = main.indexOf("ipcMain.handle('auth:return'", start);
  const noop = () => {};
  const leave = runInNewContext(`${main.slice(start, end)}; returnToAccountEntry`, {
    audioShortcuts: { clear: noop }, screenShareWindows: { closeAll: noop }, activityMonitor: f.monitor,
    voiceOverlay: { clear: noop }, recordingEditor: { cancel: noop }, recording: { stopAll: noop },
    nativeVideo: {}, applicationAudio: {}, nativeScreenAudio: {}, nativeMicrophone: {}, savedDiagnosticReports: { flush: noop },
    writeMediaDiagnostic: Object.assign(noop, { flush: noop }),
  });
  try {
    f.activity(0, '账号 A');
    const previous = f.monitor.configure([{ executable: 'c:\\old.exe', name: '账号 A' }])
      .then(() => null, error => error);
    const oldCommand = f.children[0].commands.at(-1);
    await leave();
    assert.equal((await previous).message, '动态检测已停止。');
    assert.equal(f.timers.size, 0);
    assert.equal(f.activities.at(-1), null);
    const next = f.monitor.configure([{ executable: 'c:\\new.exe', name: '账号 B' }]);
    assert.equal(f.children.length, 2);
    assert.equal(f.children[1].commands.length, 1);
    assert.equal(f.children[1].commands[0].mappings[0].name, '账号 B');
    f.reply(0, oldCommand, { error: '旧账号迟到失败' });
    f.activity(0, '账号 A', 'GAME', oldCommand.requestId);
    f.children[0].emit('exit');
    assert.equal(f.activities.at(-1), null);
    for (const command of f.children[1].commands) f.reply(1, command);
    await next;
    f.activity(1, '账号 B');
    assert.equal(f.activities.at(-1).name, '账号 B');
    assert.equal(f.children.length, 2);
    assert.equal(f.timers.size, 0);
  } finally { f.monitor.stop(); }
});

test('补充输入合并系统闲置时间，保留锁屏与未知状态，不发布坐标或按键', () => {
  const f = fixture();
  const idle = { state: 'idle', idleSeconds: 600 };
  try {
    assert.deepEqual(f.monitor.systemIdleState(idle), idle);
    f.readers[0].emit('line', JSON.stringify({ inputIdleSeconds: 0 }));
    assert.deepEqual(f.monitor.systemIdleState(idle), { state: 'active', idleSeconds: 0 });
    f.advanceClock(1500);
    assert.deepEqual(f.monitor.systemIdleState(idle), { state: 'active', idleSeconds: 1.5 });
    assert.deepEqual(f.monitor.systemIdleState({ state: 'active', idleSeconds: 0 }), { state: 'active', idleSeconds: 0 });
    for (const state of ['locked', 'unknown']) {
      assert.deepEqual(f.monitor.systemIdleState({ state, idleSeconds: 600 }), { state, idleSeconds: 600 });
    }
    assert.deepEqual(f.activities, []);
    f.advanceClock(1501);
    assert.deepEqual(f.monitor.systemIdleState(idle), idle);
    f.readers[0].emit('line', JSON.stringify({ inputIdleSeconds: 301 }));
    assert.deepEqual(f.monitor.systemIdleState(idle), { state: 'idle', idleSeconds: 301 });
  } finally { f.monitor.stop(); }
});

test('无输入、无效快照、停止或旧进程迟到消息不能维持在线', () => {
  const f = fixture();
  const idle = { state: 'idle', idleSeconds: 600 };
  try {
    for (const value of [null, -1, '0']) {
      f.readers[0].emit('line', JSON.stringify({ inputIdleSeconds: 0 }));
      f.readers[0].emit('line', JSON.stringify({ inputIdleSeconds: value }));
      assert.deepEqual(f.monitor.systemIdleState(idle), idle);
    }
    f.readers[0].emit('line', JSON.stringify({ inputIdleSeconds: 0 }));
    f.children[0].emit('exit');
    assert.deepEqual(f.monitor.systemIdleState(idle), idle);
    f.readers[0].emit('line', JSON.stringify({ inputIdleSeconds: 0 }));
    assert.deepEqual(f.monitor.systemIdleState(idle), idle);
    [...f.timers.values()].find(timer => timer.delay === 5000).callback();
    f.readers[1].emit('line', JSON.stringify({ inputIdleSeconds: 0 }));
    f.monitor.stop();
    assert.deepEqual(f.monitor.systemIdleState(idle), idle);
  } finally { f.monitor.stop(); }
});

test('语音直连只接受主窗口，代理配置必须明确为 DIRECT', async () => {
  const main = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const start = main.indexOf("ipcMain.handle('voice:direct-network'");
  const end = main.indexOf("ipcMain.handle('settings:auto-start:get'", start);
  assert.ok(start >= 0 && end > start);
  let check;
  const context = { ipcMain: { handle: (_, callback) => { check = callback; } },
    backend: { href: 'https://example.test/' }, trustedSender: event => event.trusted, closing: false };
  runInNewContext(main.slice(start, end), context);
  assert.equal(await check({ trusted: false }), false);
  for (const result of ['DIRECT', 'PROXY local:1234; DIRECT', '']) {
    assert.equal(await check({ trusted: true, sender: { session: { resolveProxy: async url => {
      assert.equal(url, context.backend.href);
      return result;
    } } } }), result === 'DIRECT');
  }
});

test('闲置 IPC 实际合并输入快照，来源校验仍在系统读取之前', () => {
  const f = fixture();
  const main = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const start = main.indexOf("ipcMain.handle('presence:system-idle-state'");
  const end = main.indexOf("ipcMain.handle('voice:direct-network'", start);
  assert.ok(start >= 0 && end > start);
  let handler;
  let reads = 0;
  runInNewContext(main.slice(start, end), {
    ipcMain: { handle: (_, callback) => { handler = callback; } },
    trustedSender: event => event.trusted,
    activityMonitor: f.monitor,
    powerMonitor: {
      getSystemIdleState: threshold => { reads++; assert.equal(threshold, 300); return 'idle'; },
      getSystemIdleTime: () => 600,
    },
  });
  try {
    assert.throws(() => handler({ trusted: false }), /请求来源无效/);
    assert.equal(reads, 0);
    f.readers[0].emit('line', JSON.stringify({ inputIdleSeconds: 0.25 }));
    assert.deepEqual(handler({ trusted: true }), { state: 'active', idleSeconds: 0.25 });
    assert.equal(reads, 1);
  } finally { f.monitor.stop(); }
});

test('游戏窗口身份只接受有界数字句柄，音乐不附带窗口信息', () => {
  const { monitor, children, readers, activities } = fixture();
  const configurationId = children[0].commands.findLast(command => command.method === 'configure').requestId;
  const send = (windowIds, activityType = 'GAME') => readers[0].emit('line', JSON.stringify({ configurationId,
    activityType, activityName: '游戏', startedAtEpochSeconds: Math.floor(Date.now() / 1000), windowIds }));
  try {
    send(['12', '12', '34']);
    assert.deepEqual(activities.at(-1).windowIds, ['12', '34']);
    assert.equal(monitor.recordingName('C:\\Games\\game.exe', 'window:12:0'), '游戏');
    assert.equal(monitor.recordingName('C:\\Games\\other.exe', 'window:99:0'), 'other');
    const count = activities.length;
    for (const invalid of [['0'], ['-1'], ['window:123'], [123], Array(33).fill('12')]) send(invalid);
    assert.equal(activities.length, count);
    send(['12'], 'MUSIC');
    assert.equal(activities.at(-1).windowIds, undefined);
  } finally { monitor.stop(); }
});

test('采集分类只查所选程序，不受当前动态影响，也不暴露路径给动态订阅者', async () => {
  const { monitor, children, activities, reply, activity } = fixture();
  try {
    activity(0, '另一个游戏');
    const before = activities.length;
    const query = monitor.isCaptureGame('C:\\Games\\selected.exe');
    const command = children[0].commands.at(-1);
    assert.equal(command.method, 'captureGame');
    assert.equal(command.executable, 'C:\\Games\\selected.exe');
    reply(0, command, { game: true });
    assert.equal(await query, true);
    const ordinary = monitor.isCaptureGame('C:\\Apps\\app.exe');
    reply(0, children[0].commands.at(-1), { game: false });
    assert.equal(await ordinary, false);
    assert.equal(activities.length, before);
    await assert.rejects(monitor.isCaptureGame('relative.exe'), /obsCaptureGameDetectionFailed/);
  } finally { monitor.stop(); }
});

test('诊断只返回现存子进程，停止请求后仍保留至真正关闭，不启动或重建helper', () => {
  const { monitor, children } = fixture();
  assert.deepEqual(monitor.diagnosticProcesses(), [children[0]]);
  monitor.stop();
  assert.deepEqual(monitor.diagnosticProcesses(), [children[0]]);
  children[0].emit('close');
  assert.deepEqual(monitor.diagnosticProcesses(), []);
  assert.equal(children.length, 1);
  const unsupported = fixture(false);
  assert.deepEqual(unsupported.monitor.diagnosticProcesses(), []);
  assert.equal(unsupported.children.length, 0);
});

test('修改显示名称不作废同一进程已发出的采集分类', async () => {
  const { monitor, children, reply } = fixture();
  const executable = 'C:\\Games\\selected.exe';
  try {
    const classification = monitor.isCaptureGame(executable);
    const query = children[0].commands.at(-1);
    const configuring = monitor.configure([{ executable, name: '新显示名称' }]);
    reply(0, children[0].commands.at(-1));
    await configuring;
    reply(0, query, { game: true });
    assert.equal(await classification, true);
    assert.equal(monitor.recordingName(executable), '新显示名称');
    assert.equal(children.length, 1);
  } finally { monitor.stop(); }
});

test('分类响应缺失、超时或清空账号配置时明确失败，不把未知当普通窗口', async () => {
  const { monitor, children, timers, reply } = fixture();
  try {
    const invalid = assert.rejects(monitor.isCaptureGame('C:\\Games\\a.exe'), /obsCaptureGameDetectionFailed/);
    reply(0, children[0].commands.at(-1), {});
    await invalid;
    const stale = assert.rejects(monitor.isCaptureGame('C:\\Games\\a.exe'), /obsCaptureGameDetectionFailed/);
    const query = children[0].commands.at(-1);
    monitor.clearMappings();
    reply(0, children[0].commands.at(-1));
    reply(0, query, { game: true });
    await stale;
    const timeout = assert.rejects(monitor.isCaptureGame('C:\\Games\\a.exe'), /obsCaptureGameDetectionFailed/);
    [...timers.values()].find((entry) => entry.delay === 10_000).callback();
    await timeout;
  } finally { monitor.stop(); }
});

test('退出、重启及配置变化后旧 helper 输出不能恢复活动', async () => {
  const { monitor, children, readers, activities, timers, reply, activity } = fixture();
  try {
    activity(0, '旧游戏');
    assert.equal(activities.at(-1).name, '旧游戏');
    children[0].emit('exit');
    assert.equal(activities.at(-1), null);
    const count = activities.length;
    activity(0, '退出后的旧游戏');
    assert.equal(activities.length, count);
    [...timers.values()].find((timer) => timer.delay === 5000).callback();
    reply(1, children[1].commands[0]);
    activity(0, '重启后的旧游戏');
    assert.equal(activities.length, count);
    activity(1, '新音乐', 'MUSIC');
    assert.equal(activities.at(-1).type, 'MUSIC');
    const previousId = children[1].commands.at(-1).requestId;
    const configuring = monitor.configure([{ executable: 'c:\\games\\game.exe', name: '自定义' }]);
    assert.equal(activities.at(-1).type, 'MUSIC');
    activity(1, '旧配置', 'GAME', previousId);
    assert.equal(activities.at(-1).type, 'MUSIC');
    reply(1, children[1].commands.at(-1));
    await configuring;
    activity(1, '自定义');
    assert.equal(activities.at(-1).name, '自定义');
    readers[1].emit('line', '{broken');
    assert.equal(activities.at(-1).name, '自定义');
  } finally { monitor.stop(); }
});

test('停止后旧消息不能重新发布，待处理窗口请求明确失败且不重启', async () => {
  const { monitor, activities, timers, activity } = fixture();
  activity(0, '游戏');
  const querying = monitor.listWindows();
  const rejected = assert.rejects(querying, /已停止/);
  monitor.stop();
  await rejected;
  activity(0, '迟到游戏');
  assert.equal(activities.at(-1), null);
  assert.equal(timers.size, 0);
});

test('故障等待重启时手动重试，随后停止不能被遗留计时器重新启动', async () => {
  const f = fixture();
  try {
    f.children[0].emit('exit');
    const configuring = f.monitor.configure([]);
    for (const command of f.children[1].commands) f.reply(1, command);
    await configuring;
    f.children[1].emit('exit');
    f.monitor.stop();
    for (const timer of [...f.timers.values()]) if (timer.delay === 5000) timer.callback();
    assert.equal(f.children.length, 2);
    assert.equal(f.timers.size, 0);
  } finally { f.monitor.stop(); }
});

test('清除账号名称先清空动态，旧配置无权恢复；下一进程只恢复空配置', async () => {
  const { monitor, children, activities, timers, reply, activity } = fixture();
  try {
    const configuring = monitor.configure([{ executable: 'c:\\game.exe', name: '账号 A' }]);
    reply(0, children[0].commands.at(-1));
    await configuring;
    const previousId = children[0].commands.at(-1).requestId;
    activity(0, '账号 A');
    monitor.clearMappings();
    assert.equal(activities.at(-1), null);
    activity(0, '账号 A', 'GAME', previousId);
    assert.equal(activities.at(-1), null);
    reply(0, children[0].commands.at(-1));
    children[0].emit('exit');
    [...timers.values()].find((timer) => timer.delay === 5000).callback();
    assert.deepEqual(children[1].commands[0].mappings, []);
  } finally { monitor.stop(); }
});

test('窗口清单通过固定命令返回，名称映射不上传或执行程序', async () => {
  const { monitor, children, reply } = fixture();
  try {
    const querying = monitor.listWindows();
    const command = children[0].commands.at(-1);
    assert.equal(command.method, 'windows');
    reply(0, command, { windows: [{ executable: 'c:\\game.exe', title: '游戏 - 私人房间' }] });
    assert.deepEqual(await querying, [{ executable: 'c:\\game.exe', title: '游戏 - 私人房间' }]);
    const invalid = monitor.listWindows();
    reply(0, children[0].commands.at(-1), { windows: [{ executable: 'not-an-executable', title: '无效' }] });
    await assert.rejects(invalid, /窗口列表无效/);
  } finally { monitor.stop(); }
});

test('配置失败和超时不会接受旧结果，后续重启恢复上次配置', async () => {
  const { monitor, children, readers, activities, timers, reply, activity } = fixture();
  try {
    const configuring = monitor.configure([{ executable: 'c:\\game.exe', name: '未成功' }]);
    const command = children[0].commands.at(-1);
    const rejected = assert.rejects(configuring, /无法读取/);
    reply(0, command, { error: '无法读取运行窗口' });
    await rejected;
    activity(0, '未成功');
    assert.equal(activities.at(-1) ?? null, null);
    [...timers.values()].find((timer) => timer.delay === 5000).callback();
    assert.deepEqual(children[1].commands[0].mappings, []);
    reply(1, children[1].commands[0]);
    const querying = monitor.listWindows();
    const timeoutRejected = assert.rejects(querying, /超时/);
    [...timers.values()].find((timer) => timer.delay === 10000).callback();
    await timeoutRejected;
    readers[1].emit('line', JSON.stringify({ requestId: children[1].commands.at(-1).requestId, windows: [] }));
  } finally { monitor.stop(); }
});

test('并发新配置胜出，旧确认不能改变新配置；重复活动不广播', async () => {
  const { monitor, children, activities, reply, activity } = fixture();
  try {
    const old = monitor.configure([{ executable: 'c:\\old.exe', name: '旧' }]);
    const oldCommand = children[0].commands.at(-1);
    const rejected = assert.rejects(old, /已有更新的名称设置/);
    const current = monitor.configure([{ executable: 'c:\\new.exe', name: '新' }]);
    reply(0, oldCommand);
    reply(0, children[0].commands.at(-1));
    await rejected;
    await current;
    activity(0, '新');
    const count = activities.length;
    activity(0, '新');
    assert.equal(activities.length, count);
  } finally { monitor.stop(); }
});

test('目标刚关闭时沿用识别器确认的当前动态，拒绝旧序号且不重启进程', async () => {
  const { monitor, children, activities, reply, activity, readers } = fixture();
  try {
    activity(0, '当前游戏');
    const before = children[0].commands.at(-1).requestId;
    const choosing = monitor.configure([], 'c:\\apps\\closed.exe');
    const command = children[0].commands.at(-1);
    assert.deepEqual(command.selection, { executable: 'c:\\apps\\closed.exe' });
    activity(0, '迟到结果', 'GAME', before);
    reply(0, command, { error: '程序已关闭', configurationRetained: true });
    await assert.rejects(choosing, /程序已关闭/);
    assert.equal(children.length, 1);
    assert.deepEqual(activities.map(item => item?.name), ['当前游戏']);
    const resetting = monitor.configure([], null);
    const reset = children[0].commands.at(-1);
    assert.deepEqual(reset.selection, { executable: null });
    readers[0].emit('line', JSON.stringify({ configurationId: reset.requestId, activityType: null }));
    reply(0, reset);
    await resetting;
    assert.equal(activities.at(-1), null);
  } finally { monitor.stop(); }
});

test('非 Windows 明确不支持，不生成子进程', async () => {
  const { monitor, children } = fixture(false);
  await assert.rejects(monitor.listWindows(), /仅支持 Windows/);
  await assert.rejects(monitor.configure([]), /仅支持 Windows/);
  assert.equal(children.length, 0);
});

test('活动与名称设置仅允许有界合法字段', () => {
  const event = { activityType: 'MUSIC', activityName: '歌曲', startedAtEpochSeconds: Math.floor(Date.now() / 1000) };
  assert.equal(normalizeActivity(event).type, 'MUSIC');
  assert.equal(normalizeActivity({ ...event, activityType: 'OTHER' }), undefined);
  assert.equal(normalizeActivity({ ...event, activityName: 'x'.repeat(81) }), undefined);
  assert.equal(normalizeActivity({ ...event, startedAtEpochSeconds: 0 }), undefined);
  assert.deepEqual(normalizeMappings([{ executable: 'C:/Game/App.exe', name: ' 名称 ' }]), [{ executable: 'c:\\game\\app.exe', name: '名称' }]);
  assert.throws(() => normalizeMappings([{ executable: 'c:\\game.exe', name: '' }]), /设置无效/);
  assert.throws(() => normalizeMappings([{ executable: 'game.exe', name: '游戏' }]), /设置无效/);
});

test('窗口/名称 IPC 仅接受启动完成后的可信页面，preload 不开放通用进程操作', async () => {
  const main = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const start = main.indexOf("ipcMain.handle('activity:current'");
  const end = main.indexOf("ipcMain.handle('media:capabilities'", start);
  assert.ok(start >= 0 && end > start);
  const handlers = new Map();
  const calls = [];
  const state = { closing: false, startupReady: false, currentActivity: null,
    nativeVideo: { prepare: async source => { assert.equal(source, null); calls.push('invalidate-preparation'); } },
    ipcMain: { handle: (channel, callback) => handlers.set(channel, callback) },
    trustedSender: (event) => event.trusted,
    activityMonitor: { listWindows: async () => { calls.push('windows'); return []; },
      configure: async (mappings) => { calls.push(mappings); } } };
  runInNewContext(main.slice(start, end), state);
  for (const channel of ['activity:windows', 'activity:configure']) {
    const callback = handlers.get(channel);
    assert.throws(() => callback({ trusted: true }, []), /请求来源无效/);
    state.startupReady = true;
    assert.throws(() => callback({ trusted: false }, []), /请求来源无效/);
    state.startupReady = false;
  }
  assert.deepEqual(calls, []);
  state.startupReady = true;
  await handlers.get('activity:windows')({ trusted: true });
  await handlers.get('activity:configure')({ trusted: true }, []);
  assert.deepEqual(calls, ['windows', 'invalidate-preparation', []]);
  state.closing = true;
  assert.throws(() => handlers.get('activity:windows')({ trusted: true }), /请求来源无效/);
  const preload = readFileSync(join(__dirname, 'preload.cjs'), 'utf8');
  assert.ok(preload.includes("listActivityWindows: () => ipcRenderer.invoke('activity:windows')"));
  assert.ok(preload.includes("configureActivityMappings: (mappings, selectedExecutable) => ipcRenderer.invoke('activity:configure', mappings, selectedExecutable)"));
});

test('旧账号清理失败不能中断新账号已确认的配置', async () => {
  const { monitor, children, activities, reply, activity } = fixture();
  try {
    monitor.clearMappings();
    const clearing = children[0].commands.at(-1);
    const configuring = monitor.configure([{ executable: 'c:\\new.exe', name: '新账号' }]);
    reply(0, clearing, { error: '旧清理失败' });
    reply(0, children[0].commands.at(-1));
    await configuring;
    await Promise.resolve();
    activity(0, '新账号');
    assert.equal(activities.at(-1).name, '新账号');
    assert.equal(children.length, 1);
  } finally { monitor.stop(); }
});
