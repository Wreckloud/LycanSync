const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const { join, resolve, basename } = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { randomUUID, createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { createRecordingLibrary, recordingFileName } = require('./recording-library.cjs');
const { createRecordingEditor } = require('./recording-editor.cjs');

async function fixture(context, io = fs) {
  const cache = resolve(__dirname, '../../../release/test-cache/recording-editor');
  await fs.mkdir(cache, { recursive: true });
  const root = await fs.mkdtemp(join(cache, 'case-'));
  context.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const id = randomUUID();
  const path = join(root, recordingFileName('Krita', 'recording', id));
  await fs.writeFile(path, 'source');
  const library = createRecordingLibrary({ dataDirectory: root, isActive: () => false, io });
  await library.register({ id, librarySessionId: id, path, applicationName: 'Krita', kind: 'recording' });
  await library.finish({ id, saved: true, durationMs: 5000, width: 640, height: 360 });
  return { root, id, path, library };
}
test('输出重建后记录最终文件身份，重启仍可预览；旧记录重新关联不会删除原片', async context => {
  const f = await fixture(context);
  await fs.rename(f.path, f.path + '.old'); await fs.writeFile(f.path, 'recreated');
  assert.equal((await f.library.list()).items[0].availability, 'changed');
  await f.library.finish({ id: f.id, saved: true });
  const next = createRecordingLibrary({ dataDirectory: f.root, isActive: () => false });
  assert.equal(await next.filePath(f.id), f.path);
  await fs.rename(f.path, f.path + '.again'); await fs.writeFile(f.path, 'replaced');
  await next.relink(f.id);
  assert.equal(await next.filePath(f.id), f.path);
  assert.equal(await fs.readFile(f.path, 'utf8'), 'replaced');
  await fs.rename(f.path, f.path + '.relinked'); await fs.writeFile(f.path, 'keep replacement');
  await next.remove(f.id);
  assert.equal(await fs.readFile(f.path, 'utf8'), 'keep replacement');
  assert.deepEqual((await next.list()).items, []);
});

test('64 位文件编号即使转换为 Number 后相同，也不能打开或删除替换文件', async context => {
  let inode = 2n ** 53n;
  const io = { ...fs, async lstat(path, options) {
    const file = await fs.lstat(path, options);
    file.ino = options?.bigint ? inode : Number(inode);
    return file;
  } };
  const f = await fixture(context, io);
  await fs.rename(f.path, f.path + '.old'); await fs.writeFile(f.path, 'keep replacement');
  inode++;
  assert.equal(Number(inode), Number(inode - 1n));
  assert.equal((await f.library.list()).items[0].availability, 'changed');
  await assert.rejects(f.library.filePath(f.id), /recordingFileUnavailable/);
  await f.library.remove(f.id);
  assert.equal(await fs.readFile(f.path, 'utf8'), 'keep replacement');
});

test('旧索引可精确核对时继续使用，编号有歧义时须重新关联', async context => {
  let inode = 42n;
  const io = { ...fs, async lstat(path, options) {
    return Object.assign(await fs.lstat(path, options), { dev: 1n, ino: inode });
  } };
  const f = await fixture(context, io);
  const indexPath = join(f.root, 'recording-library.json');
  const index = JSON.parse(await fs.readFile(indexPath, 'utf8'));
  index.entries[0].fileIdentity = '1:42';
  await fs.writeFile(indexPath, JSON.stringify(index));
  const reopen = () => createRecordingLibrary({ dataDirectory: f.root, isActive: () => false, io });
  assert.equal(await reopen().filePath(f.id), f.path);

  inode = 2n ** 53n;
  index.entries[0].fileIdentity = `1:${inode}`;
  await fs.writeFile(indexPath, JSON.stringify(index));
  const library = reopen();
  assert.equal((await library.list()).items[0].availability, 'changed');
  await assert.rejects(library.filePath(f.id), /recordingFileUnavailable/);
  await library.relink(f.id);
  assert.equal(await reopen().filePath(f.id), f.path);
});

test('按类型过滤、清理失效记录只影响索引，旧版回放前缀仍可识别', async context => {
  const f = await fixture(context);
  const id = randomUUID(), path = join(f.root, `LycanSync-Replay-${id}.mkv`);
  await fs.writeFile(path, 'old replay');
  const index = JSON.parse(await fs.readFile(join(f.root, 'recording-library.json'), 'utf8'));
  const stat = await fs.stat(path, { bigint: true });
  index.entries.push({ ...index.entries[0], id, path, kind: undefined, fileIdentity: `v2:${stat.dev}:${stat.ino}` });
  await fs.writeFile(join(f.root, 'recording-library.json'), JSON.stringify(index));
  const library = createRecordingLibrary({ dataDirectory: f.root, isActive: () => false });
  assert.equal((await library.list(0, 'replay')).items[0].id, id);
  await fs.rename(f.path, f.path + '.changed'); await fs.writeFile(f.path, 'keep me');
  await library.clearUnavailable();
  assert.deepEqual((await library.list()).items.map(entry => entry.id), [id]);
  assert.equal(await fs.readFile(f.path, 'utf8'), 'keep me');
});
test('默认命名包含来源、种类和本地日期，文件名清理 Windows 保留字符', () => {
  const name = recordingFileName('Krita:/画布?', 'replay', 'id', new Date(2026, 10, 15, 12, 34, 56).getTime());
  assert.equal(name, 'Krita__画布_ · 回放 · 2026-11-15 12-34-56-id.mkv');
  assert.match(recordingFileName('', 'clip', 'id'), /^窗口 · 剪辑 · .*\.mp4$/);
});
test('拒绝越界和并发剪辑，取消停止进程并清理半成品，原片保持不变', async context => {
  const f = await fixture(context); let started;
  const ready = new Promise(yes => { started = yes; });
  const editor = createRecordingEditor({ library: f.library, executablePath: 'isolated.exe', onProgress() {},
    spawnProcess() {
      const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.kill = () => { queueMicrotask(() => child.emit('close', 1)); return true; };
      started(); return child;
    } });
  await assert.rejects(editor.exportClip(randomUUID(), f.id, 10, 6000), /超出了录像/);
  const requestId = randomUUID(); const task = editor.exportClip(requestId, f.id, 100, 2000);
  const rejected = assert.rejects(task, /已取消/);
  await ready;
  await assert.rejects(editor.exportClip(randomUUID(), f.id, 100, 2000), /正在保存/);
  await editor.cancel(requestId); await rejected;
  assert.equal(await fs.readFile(f.path, 'utf8'), 'source');
  assert.equal((await fs.readdir(f.root)).filter(name => name.endsWith('.partial')).length, 0);
  assert.equal((await f.library.list()).items.length, 1);
});

test('索引还在写入时取消待处理剪辑，结束等待且不创建半成品', { timeout: 5000 }, async context => {
  const writing = Promise.withResolvers();
  const releaseWrite = Promise.withResolvers();
  let holdIndex = false;
  const f = await fixture(context, { ...fs, async rename(from, to) {
    if (holdIndex && basename(to) === 'recording-library.json') {
      writing.resolve();
      await releaseWrite.promise;
    }
    return fs.rename(from, to);
  } });
  const editor = createRecordingEditor({ library: f.library, executablePath: 'isolated.exe', onProgress() {},
    spawnProcess() { assert.fail('取消后不能启动剪辑进程'); } });
  holdIndex = true;
  const indexUpdate = f.library.finish({ id: f.id, saved: true, durationMs: 5500 });
  await writing.promise;
  const requestId = randomUUID();
  const cancelled = assert.rejects(editor.exportClip(requestId, f.id, 100, 600), /已取消/);
  let cancellationFinished = false;
  const cancellation = editor.cancel(requestId).then(() => { cancellationFinished = true; });
  try {
    await new Promise(resolveImmediate => setImmediate(resolveImmediate));
    assert.equal(cancellationFinished, true, '取消应在索引写入放行前完成');
    await cancelled;
    const retry = assert.rejects(editor.exportClip(randomUUID(), f.id, 100, 600), /已取消/);
    await editor.cancel();
    await retry;
  } finally {
    releaseWrite.resolve();
    await Promise.all([indexUpdate, cancellation, cancelled]);
  }
  assert.deepEqual((await f.library.list()).items.map(entry => [entry.id, entry.durationMs]), [[f.id, 5500]]);
  assert.deepEqual((await fs.readdir(f.root)).sort(), [basename(f.path), 'recording-library.json'].sort());
  assert.equal(await fs.readFile(f.path, 'utf8'), 'source');
});

test('等待文件身份检查时取消，迟到的读取失败不覆盖取消结果', { timeout: 5000 }, async context => {
  const checking = Promise.withResolvers();
  const fileCheck = Promise.withResolvers();
  const f = await fixture(context);
  const editor = createRecordingEditor({ executablePath: 'isolated.exe', onProgress() {},
    library: { ...f.library, filePath() { checking.resolve(); return fileCheck.promise; } },
    spawnProcess() { assert.fail('取消后不能启动剪辑进程'); } });
  const requestId = randomUUID();
  const cancelled = assert.rejects(editor.exportClip(requestId, f.id, 100, 600), /已取消/);
  let cancellationFinished = false;
  await checking.promise;
  const cancellation = editor.cancel(requestId).then(() => { cancellationFinished = true; });
  try {
    await new Promise(resolveImmediate => setImmediate(resolveImmediate));
    assert.equal(cancellationFinished, true, '取消应在文件身份检查放行前完成');
  } finally {
    fileCheck.reject(new Error('recordingFileUnavailable'));
    await Promise.all([cancellation, cancelled]);
  }
  assert.deepEqual((await fs.readdir(f.root)).sort(), [basename(f.path), 'recording-library.json'].sort());
});

test('独占预留失败不删除已有半成品或目标文件，也不启动剪辑进程', async context => {
  const f = await fixture(context);
  const originalOpen = fs.open;
  let temporary, destination;
  context.mock.method(fs, 'open', async (path, flags) => {
    temporary = path; destination = path.slice(0, -'.partial'.length);
    await fs.writeFile(temporary, 'existing partial');
    await fs.writeFile(destination, 'existing destination');
    return originalOpen(path, flags);
  });
  let spawned = false;
  const editor = createRecordingEditor({ library: f.library, executablePath: 'isolated.exe', onProgress() {},
    spawnProcess() { spawned = true; throw new Error('must not spawn'); } });
  await assert.rejects(editor.exportClip(randomUUID(), f.id, 100, 2000), { code: 'EEXIST' });
  assert.equal(spawned, false);
  assert.equal(await fs.readFile(temporary, 'utf8'), 'existing partial');
  assert.equal(await fs.readFile(destination, 'utf8'), 'existing destination');
  assert.equal(await fs.readFile(f.path, 'utf8'), 'source');
});

test('登记成品后不能取消，退出清理等到索引写完', { timeout: 5000 }, async context => {
  const f = await fixture(context);
  const registering = Promise.withResolvers();
  const releaseIndex = Promise.withResolvers();
  const progress = [];
  const library = createRecordingLibrary({ dataDirectory: f.root, isActive: () => false, io: { ...fs,
    async rename(from, to) {
      registering.resolve();
      await releaseIndex.promise;
      return fs.rename(from, to);
    },
  } });
  const editor = createRecordingEditor({ library, executablePath: 'isolated.exe', onProgress: event => progress.push(event),
    spawnProcess(_exe, args) {
      const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      void fs.writeFile(args[1], 'completed video').then(() => { child.stdout.write('100\n'); child.emit('close', 0); });
      return child;
    },
  });
  const requestId = randomUUID();
  const exporting = editor.exportClip(requestId, f.id, 100, 2000);
  await registering.promise;
  let cancelReturned = false;
  let shutdownFinished = false;
  const cancel = editor.cancel(requestId).then(() => { cancelReturned = true; });
  const shutdown = editor.cancel().then(() => { shutdownFinished = true; });
  try {
    assert.deepEqual(progress, [{ requestId, percent: 100 }, { requestId, percent: 100, registering: true }]);
    await new Promise(resolveImmediate => setImmediate(resolveImmediate));
    assert.equal(cancelReturned, true);
    assert.equal(shutdownFinished, false);
  } finally {
    releaseIndex.resolve();
    await Promise.all([exporting, cancel, shutdown]);
  }
  const clip = await exporting;
  assert.equal((await library.list(0, 'clip')).items[0].id, clip.id);
  assert.equal(await fs.readFile(f.path, 'utf8'), 'source');
});

test('进度到 100 后登记成品失败，重开列表仍只有原片且无残留视频', async context => {
  const f = await fixture(context);
  const library = createRecordingLibrary({ dataDirectory: f.root, isActive: () => false, io: { ...fs,
    async rename(from, to) {
      const pending = JSON.parse(await fs.readFile(from, 'utf8'));
      if (pending.entries.some(entry => entry.kind === 'clip' && entry.state === 'saved')) throw new Error('index write failed');
      return fs.rename(from, to);
    },
  } });
  const progress = [];
  const editor = createRecordingEditor({ library, executablePath: 'isolated.exe', onProgress: ({ percent, registering }) => progress.push(registering ? 'registering' : percent),
    spawnProcess(_exe, args) {
      const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      void fs.writeFile(args[1], 'completed video').then(() => { child.stdout.write('100\n'); child.emit('close', 0); });
      return child;
    } });
  await assert.rejects(editor.exportClip(randomUUID(), f.id, 100, 2000), /录像列表未能保存/);
  assert.deepEqual(progress, [100, 'registering']);
  const reopened = createRecordingLibrary({ dataDirectory: f.root, isActive: () => false });
  assert.deepEqual((await reopened.list()).items.map(entry => entry.id), [f.id]);
  assert.deepEqual((await fs.readdir(f.root)).filter(name => name.endsWith('.partial') || name.endsWith('.mp4')), []);
  assert.equal(await fs.readFile(f.path, 'utf8'), 'source');
});
test('磁盘空间不足时报告写入原因并清理临时片段', async context => {
  const f = await fixture(context);
  context.mock.method(fs, 'rename', async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); });
  const editor = createRecordingEditor({ library: f.library, executablePath: 'isolated.exe', onProgress() {}, spawnProcess() {
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    setImmediate(() => child.emit('close', 0)); return child;
  } });
  await assert.rejects(editor.exportClip(randomUUID(), f.id, 100, 1000), /空间与写入权限/);
  assert.deepEqual((await fs.readdir(f.root)).sort(), [basename(f.path), 'recording-library.json'].sort());
});

test('同一原片的三个并发帧率请求只启动一次探测', { timeout: 5000 }, async context => {
  const allValidated = Promise.withResolvers();
  const result = Promise.withResolvers();
  let validating = false;
  let validations = 0;
  const f = await fixture(context, { ...fs, async lstat(path, options) {
    const info = await fs.lstat(path, options);
    if (validating && ++validations === 3) allValidated.resolve();
    return info;
  } });
  const calls = [];
  const editor = createRecordingEditor({ library: f.library, executablePath: 'isolated.exe',
    execProcess: (_path, args) => { calls.push(args); return result.promise; } });
  validating = true;
  const queries = Array.from({ length: 3 }, () => editor.frameRate(f.id));
  try {
    await allValidated.promise;
    await new Promise(resolveImmediate => setImmediate(resolveImmediate));
    assert.deepEqual(calls, [['--frame-rate', f.path]]);
  } finally {
    result.resolve({ stdout: '24 1' });
    assert.deepEqual(await Promise.all(queries), [24, 24, 24]);
  }
  assert.equal(await editor.frameRate(f.id), 24);
  assert.equal(calls.length, 2);
});

test('替换原片必须重新关联，关联后与旧探测分开且失败可重试', { timeout: 5000 }, async context => {
  const f = await fixture(context);
  const started = Promise.withResolvers();
  const oldResult = Promise.withResolvers();
  let calls = 0;
  const editor = createRecordingEditor({ library: f.library, executablePath: 'isolated.exe',
    execProcess: async () => {
      calls++;
      if (calls === 1) { started.resolve(); return oldResult.promise; }
      if (calls === 2) throw new Error('probe failed');
      return { stdout: '60 1' };
    } });
  const oldQuery = editor.frameRate(f.id);
  try {
    await started.promise;
    await fs.rename(f.path, f.path + '.old');
    await fs.writeFile(f.path, 'replacement source');
    await assert.rejects(editor.frameRate(f.id), /recordingFileUnavailable/);
    assert.equal(calls, 1);

    await f.library.relink(f.id);
    await assert.rejects(editor.frameRate(f.id), /probe failed/);
    assert.equal(await editor.frameRate(f.id), 60);
    assert.equal(calls, 3);
  } finally {
    oldResult.resolve({ stdout: '24 1' });
    assert.equal(await oldQuery, 24);
  }
});

test('原生 FFmpeg 截取合成画面和 AAC，保存新 MP4 并可再次剪辑', { skip: !process.env.LYCANSYNC_TEST_CLIP }, async context => {
  const f = await fixture(context);
  const ffmpeg = process.env.LYCANSYNC_TEST_FFMPEG;
  const generated = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=5',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=5', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-y', f.path], { windowsHide: true });
  assert.equal(generated.status, 0, generated.stderr?.toString());
  const hash = async () => createHash('sha256').update(await fs.readFile(f.path)).digest('hex');
  const original = await hash();
  const progress = [];
  const editor = createRecordingEditor({ library: f.library, executablePath: process.env.LYCANSYNC_TEST_CLIP, onProgress: event => progress.push(event.percent) });
  const clip = await editor.exportClip(randomUUID(), f.id, 1230, 3620);
  assert.equal(clip.kind, 'clip'); assert.equal(clip.applicationName, 'Krita');
  assert.equal(clip.durationMs, 2390); assert.ok(clip.bytes > 1000);
  assert.match(clip.fileName, /Krita · 剪辑/); assert.equal(progress.at(-1), 100);
  const output = await f.library.filePath(clip.id);
  const decode = spawnSync(ffmpeg, ['-hide_banner', '-i', output, '-map', '0', '-f', 'null', '-'], { windowsHide: true, encoding: 'utf8' });
  assert.equal(decode.status, 0, decode.stderr);
  assert.match(decode.stderr, /Video: h264/); assert.match(decode.stderr, /Audio: aac/);
  assert.match(decode.stderr, /frame=\s*72/);
  assert.equal(await hash(), original);
  const second = await editor.exportClip(randomUUID(), clip.id, 200, 1200);
  assert.equal(second.kind, 'clip'); assert.equal(second.durationMs, 1000);
  assert.equal((await f.library.list(0, 'clip')).items.length, 2);
  assert.equal(basename(output), clip.fileName);
});

test('无声音的竖屏高帧率录像可从非关键帧截取，保持比例与帧率', { skip: !process.env.LYCANSYNC_TEST_CLIP }, async context => {
  const f = await fixture(context);
  const ffmpeg = process.env.LYCANSYNC_TEST_FFMPEG;
  const generated = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=360x640:rate=60:duration=4',
    '-c:v', 'libx264', '-preset', 'veryfast', '-g', '180', '-y', f.path], { windowsHide: true });
  assert.equal(generated.status, 0, generated.stderr?.toString());
  await f.library.finish({ id: f.id, saved: true, durationMs: 4000, width: 360, height: 640 });
  const editor = createRecordingEditor({ library: f.library, executablePath: process.env.LYCANSYNC_TEST_CLIP, onProgress() {} });
  assert.equal(await editor.frameRate(f.id), 60);
  const clip = await editor.exportClip(randomUUID(), f.id, 500, 2000);
  const decode = spawnSync(ffmpeg, ['-hide_banner', '-i', await f.library.filePath(clip.id), '-map', '0', '-f', 'null', '-'], { windowsHide: true, encoding: 'utf8' });
  assert.equal(decode.status, 0, decode.stderr);
  assert.match(decode.stderr, /360x640/); assert.match(decode.stderr, /60 fps/); assert.match(decode.stderr, /frame=\s*90/);
  assert.doesNotMatch(decode.stderr, /Audio:/);
});
