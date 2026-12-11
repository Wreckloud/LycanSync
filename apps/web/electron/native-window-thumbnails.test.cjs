const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { captureSourceThumbnail, createSourceThumbnailLoader } = require('./native-window-thumbnails.cjs');

const source = index => ({ sourceId: `window:1:${index}`, windowId: String(index + 1), title: 'window' });
const tick = () => new Promise(setImmediate);
function fixture() {
  let time = 0;
  const captures = [], events = [];
  const loader = createSourceThumbnailLoader({ executablePath: () => 'helper', now: () => time,
    inspectSource: async id => ({ id }), encode: () => 'data:image/jpeg;base64,YQ==',
    onTiming: event => events.push(event), capture: (_path, target, options) => {
      let resolve, reject;
      const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
      captures.push({ target, options, resolve, reject });
      return { promise, cancel: () => reject(new Error('thumbnailCancelled')) };
    } });
  return { loader, captures, events, setTime: value => { time = value; } };
}

test('两个窗口独立出图，慢任务不阻挡另一槽位，重复请求合并且总并发有界', async () => {
  const f = fixture(), owner = {};
  const slow = f.loader.load(owner, source(0));
  const fast = f.loader.load(owner, source(1));
  const third = f.loader.load(owner, source(2));
  const duplicate = f.loader.load(owner, source(0));
  await tick(); assert.equal(f.captures.length, 2);
  f.captures[1].resolve({});
  assert.equal((await fast)[0].sourceId, source(1).sourceId);
  await tick(); assert.equal(f.captures.length, 3);
  f.captures[2].resolve({}); await third;
  f.captures[0].resolve({});
  assert.deepEqual(await slow, await duplicate);
  f.loader.dispose();
});

test('显示器预览直接使用已发现的物理坐标，显示器移位后重新截图', async () => {
  const f = fixture(), owner = {};
  const source = { sourceId: 'monitor:1:0', kind: 'monitor', title: 'DISPLAY', width: 1920, height: 1080,
    monitorOrigin: { x: -1920, y: 0 } };
  const first = f.loader.load(owner, source);
  await tick();
  assert.deepEqual(f.captures[0].target, { device: 'DISPLAY', x: -1920, y: 0, width: 1920, height: 1080 });
  assert.equal(f.captures[0].options.monitor, true);
  f.captures[0].resolve({});
  assert.equal((await first).length, 1);
  await tick();
  const moved = f.loader.load(owner, { ...source, monitorOrigin: { x: 0, y: 0 } });
  await tick();
  assert.equal(f.captures[1].target.x, 0);
  f.captures[1].resolve({});
  assert.equal((await moved).length, 1);
  assert.equal(f.events.at(-1).stage, 'sourceMonitorThumbnail');
  f.loader.dispose();
});

test('关闭旧选择器取消独占任务，新选择器跳过旧队列并复用仍有等待者的截图', async () => {
  const f = fixture(), owner = {};
  const old = Array.from({ length: 8 }, (_, index) => f.loader.load(owner, source(index), 'old-picker'));
  const shared = f.loader.load(owner, source(0));
  try {
    await tick();
    assert.equal(f.captures.length, 2);
    f.loader.cancelPicker?.('old-picker');
    const next = f.loader.load(owner, source(8), 'next-picker');
    await tick();
    assert.deepEqual(f.captures.map(capture => capture.target.id), [source(0).sourceId, source(1).sourceId, source(8).sourceId]);
    assert.ok((await Promise.all(old.slice(1))).every(result => result.length === 0));

    f.captures[2].resolve({});
    assert.equal((await next)[0].sourceId, source(8).sourceId);
    f.captures[0].resolve({});
    assert.equal((await shared)[0].sourceId, source(0).sourceId);
    await old[0];
    assert.equal(f.captures.length, 3);
  } finally { f.loader.dispose(); }
});

test('正在显示的预览优先于尚未开始的预加载，等待同一来源仍共用截图', async () => {
  const f = fixture(), owner = {};
  const preload = Array.from({ length: 4 }, (_, index) => f.loader.load(owner, source(index)));
  try {
    await tick();
    const visible = f.loader.load(owner, source(3), 'picker');
    f.captures[0].resolve({});
    await tick();
    assert.equal(f.captures[2].target.id, source(3).sourceId);
    f.captures[2].resolve({});
    assert.deepEqual(await visible, await preload[3]);
    await tick();
    assert.equal(f.captures[3].target.id, source(2).sourceId);
  } finally { f.loader.dispose(); }
});

test('刷新超时时新选择器保留上一张预览，按失败间隔重试，重启不接受旧预览', async () => {
  const f = fixture(), owner = {};
  const first = f.loader.load(owner, source(0)); await tick(); f.captures[0].resolve({}); await first;
  assert.equal((await f.loader.load(owner, source(0))).length, 1);
  assert.equal(f.captures.length, 1);
  f.setTime(10_001);
  assert.equal((await f.loader.load(owner, source(0))).length, 1); await tick();
  f.captures[1].reject(new Error('thumbnailTimeout')); await tick();
  assert.deepEqual(await f.loader.load(owner, source(0), 'new-picker'), await first);
  assert.equal(f.captures.length, 2);
  f.setTime(11_502);
  assert.deepEqual(await f.loader.load(owner, source(0)), await first);
  await tick(); assert.equal(f.captures.length, 3);
  const replacement = f.loader.load({}, source(0)); await tick();
  assert.equal(f.captures.length, 4);
  f.captures.at(-1).resolve({}); assert.equal((await replacement).length, 1);
  assert.ok(f.events.some(event => event.outcome === 'timeout'));
  assert.ok(f.events.every(event => !('windowId' in event) && !('title' in event)));
  f.loader.dispose();
});

test('失败退避不延长成功预览的六十秒寿命，超时后同一来源可出新图', async () => {
  const f = fixture(), owner = {}, target = source(0);
  try {
    const first = f.loader.load(owner, target); await tick(); f.captures[0].resolve({});
    const original = await first;
    await tick();
    for (const at of [55_000, 59_999]) {
      f.setTime(at);
      const cached = f.loader.load(owner, target, 'picker');
      await tick(); f.captures.at(-1).reject(new Error('thumbnailTimeout')); await tick();
      assert.deepEqual(await cached, original);
    }
    f.setTime(60_000);
    assert.deepEqual(await f.loader.load(owner, target, 'picker'), []);
    assert.equal(f.captures.length, 3);
    f.setTime(65_000);
    const retry = f.loader.load(owner, target, 'picker'); await tick(); f.captures[3].resolve({});
    assert.equal((await retry).length, 1);
  } finally { f.loader.dispose(); }
});

test('原生明确报告来源失效后，退避期间不再返回旧图', async () => {
  const f = fixture(), owner = {}, target = source(0);
  try {
    const first = f.loader.load(owner, target); await tick(); f.captures[0].resolve({}); await first;
    await tick(); f.setTime(10_001);
    assert.equal((await f.loader.load(owner, target)).length, 1);
    await tick(); f.captures[1].reject(new Error('thumbnailSourceExpired')); await tick();
    assert.deepEqual(await f.loader.load(owner, target, 'picker'), []);
  } finally { f.loader.dispose(); }
});

test('退出取消活动和排队任务，之后不能重新创建截图进程', async () => {
  const f = fixture(), owner = {};
  const tasks = Array.from({ length: 8 }, (_, index) => f.loader.load(owner, source(index)));
  await tick(); f.loader.dispose();
  assert.ok((await Promise.all(tasks)).every(value => value.length === 0));
  assert.equal(f.captures.length, 2);
  assert.deepEqual(await f.loader.load(owner, source(9)), []);
});

test('窗口改名不能得到旧任务的预览，排队总量限制为32', async () => {
  const f = fixture(), owner = {};
  const tasks = Array.from({ length: 32 }, (_, index) => f.loader.load(owner, source(index)));
  assert.deepEqual(await f.loader.load(owner, source(33)), []);
  assert.deepEqual(await f.loader.load(owner, { ...source(0), title: 'renamed' }), []);
  f.loader.dispose(); await Promise.all(tasks);
});

test('截图任务超时杀死自身进程并等待退出，畸形位图不能进入预览', async () => {
  let child;
  const spawnProcess = () => {
    child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
    child.kill = () => { setImmediate(() => child.emit('close', null)); return true; };
    return child;
  };
  const timeout = captureSourceThumbnail('helper', {}, { spawnProcess, timeoutMs: 5 });
  await assert.rejects(timeout.promise, /thumbnailTimeout/);
  const expired = captureSourceThumbnail('helper', {}, { spawnProcess });
  child.stderr.write('thumbnailSource'); child.stderr.write('Expired\r\n'); child.emit('close', 1);
  await assert.rejects(expired.promise, /thumbnailSourceExpired/);
  const malformed = captureSourceThumbnail('helper', {}, { spawnProcess });
  child.stdout.write(Buffer.alloc(8)); child.emit('close', 0);
  await assert.rejects(malformed.promise, /thumbnailOutputInvalid/);
  const valid = captureSourceThumbnail('helper', {}, { spawnProcess });
  const bytes = Buffer.alloc(12); bytes.writeUInt32LE(1, 0); bytes.writeUInt32LE(1, 4);
  child.stdout.write(bytes); child.emit('close', 0);
  assert.equal((await valid.promise).bitmap.length, 4);
});
