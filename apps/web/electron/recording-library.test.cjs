const assert = require('node:assert/strict');
const { test } = require('node:test');
const { join, resolve } = require('node:path');
const { createRecordingLibrary } = require('./recording-library.cjs');

function fixture(count, overrides = {}, isActive = () => false) {
  const dataDirectory = resolve('fixture-recordings');
  const entries = Array.from({ length: count }, (_, index) => {
    const id = '12345678-1234-1234-1234-' + String(index).padStart(12, '0');
    return { id, sessionId: id, path: join(dataDirectory, `Fixture-${id}.mkv`), fileIdentity: 'v2:1:2',
      createdAt: index + 1, durationMs: null, width: 1920, height: 1080, state: 'saved' };
  });
  const files = new Set(entries.map(entry => entry.path));
  const writes = [], reads = [], temporaryFiles = [];
  const io = {
    readFile: async () => JSON.stringify({ schemaVersion: 1, entries }),
    mkdir: async () => {},
    opendir: async () => ({ close: async () => {} }),
    open: async (path, flags) => {
      assert.match(path, /\.settings-[\da-f-]+\.tmp$/);
      assert.equal(flags, 'wx');
      temporaryFiles.push(path);
      return { writeFile: async value => writes.push(JSON.parse(value).entries), close: async () => {} };
    },
    unlink: async path => { assert.ok(temporaryFiles.includes(path)); },
    rename: async () => {},
    lstat: async path => {
      reads.push(path);
      if (!files.has(path)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return { dev: 1n, ino: 2n, size: 1024n, isFile: () => true };
    },
    ...overrides,
  };
  const library = createRecordingLibrary({ dataDirectory, io, isActive });
  return { library, entries, files, writes, reads, temporaryFiles };
}

test('并发补齐 30 条时长只写一次，重复补录保留首次时长且不写盘', async () => {
  const { library, entries, writes } = fixture(1000);
  const updates = entries.slice(0, 30).map(entry => library.updateDuration(entry.id, 120000));
  await Promise.all([...updates, library.updateDuration(entries[0].id, 1)]);
  await library.updateDuration(entries[0].id, 2);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].length, 1000);
  assert.equal(writes[0].filter(entry => entry.durationMs === 120000).length, 30);
});

test('同批失效文件不阻塞有效时长，移除后补录不能复活旧记录', async () => {
  const { library, entries: [a, b], writes, files } = fixture(2);
  files.delete(b.path);
  await Promise.all([
    library.updateDuration(a.id, 200),
    assert.rejects(library.updateDuration(b.id, 201), /recordingFileUnavailable/),
    library.remove(a.id, { deleteFile: false }),
    assert.rejects(library.updateDuration(a.id, 202), /recordingEntryMissing/),
  ]);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1].map(entry => entry.id), [b.id]);
});

test('批次保存失败时不提交内存结果，随后可重新补录', async () => {
  let attempts = 0;
  const { library, entries: [a] } = fixture(1, { rename: async () => {
    if (++attempts === 1) throw new Error('write failed');
  } });
  await assert.rejects(library.updateDuration(a.id, 200), /recordingLibraryUnavailable/);
  assert.equal((await library.entry(a.id)).durationMs, null);
  await library.updateDuration(a.id, 202);
  assert.equal((await library.entry(a.id)).durationMs, 202);
});

test('菜单只核对最近一条可用录像，失效后继续核对更早的记录', async () => {
  const { library, entries, files, reads, writes } = fixture(1000);
  assert.equal(await library.hasAvailable(), true);
  assert.deepEqual(reads, [entries.at(-1).path]);
  files.clear();
  files.add(entries[0].path);
  assert.equal(await library.hasAvailable(), true);
  files.clear();
  assert.equal(await library.hasAvailable(), false);
  assert.equal(writes.length, 0);
});

test('空库、正在录制、空文件、文件身份变化都不显示录像入口', async () => {
  assert.equal(await fixture(0).library.hasAvailable(), false);
  assert.equal(await fixture(1, {}, () => true).library.hasAvailable(), false);
  for (const [ino, size] of [[2n, 0n], [3n, 10n]]) {
    const f = fixture(1, { lstat: async () => ({ dev: 1n, ino, size, isFile: () => true }) });
    assert.equal(await f.library.hasAvailable(), false);
  }
});

for (const persistent of [false, true]) {
  test(`原片只删除一次，索引失败只补存一次，持续失败=${persistent}`, async () => {
    const deleted = [];
    let attempts = 0;
    const { library, entries: [a], temporaryFiles } = fixture(1, {
      unlink: async path => { deleted.push(path); },
      rename: async () => {
        if (++attempts === 1 || persistent) throw new Error('access denied');
      },
    });
    const result = library.remove(a.id);
    if (persistent) await assert.rejects(result, /recordingDeletedIndexUnavailable/);
    else await result;
    assert.deepEqual(deleted, [a.path, ...temporaryFiles.slice(0, persistent ? 2 : 1)]);
    assert.equal(attempts, 2);
    assert.deepEqual((await library.list()).items, []);
  });
}

test('整批缺失只清理一次，后续可用记录不漏不重', async () => {
  const { library, entries, files, writes } = fixture(101);
  for (const entry of entries.slice(51)) files.delete(entry.path);
  const first = await library.list();
  assert.equal(first.items.length, 50);
  assert.equal(first.hasMore, true);
  const last = await library.list(first.items.length);
  assert.deepEqual(last.items.map(row => row.id), [entries[0].id]);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].length, 51);
});

test('目录不可读时清理和过期的删除操作都保留记录，重新接入可见', async () => {
  const { library, entries: [a], files, writes } = fixture(1, { opendir: async () => { throw new Error('offline'); } });
  files.clear();
  assert.equal((await library.list()).items[0].availability, 'missing');
  await library.clearUnavailable();
  await assert.rejects(library.remove(a.id), /recordingFileUnavailable/);
  assert.equal(writes.length, 0);
  files.add(a.path);
  assert.equal(await library.filePath(a.id), a.path);
});

test('复核时文件已返回、正在录制或无权限都保留索引', async () => {
  const f = fixture(1, { opendir: async () => {
    f.files.add(f.entries[0].path);
    return { close: async () => {} };
  } });
  f.files.clear();
  await f.library.list();
  assert.equal(f.writes.length, 0);
  const active = fixture(1, {}, () => true);
  active.files.clear();
  assert.equal((await active.library.list()).items[0].state, 'recording');
  const denied = fixture(1, { lstat: async () => { throw Object.assign(new Error(), { code: 'EACCES' }); } });
  assert.equal((await denied.library.list()).items[0].availability, 'unavailable');
  assert.equal(denied.writes.length, 0);
});

test('自动清理写入失败仍能浏览可用原片，保留旧索引位置', async () => {
  const f = fixture(2, { rename: async () => { throw new Error('denied'); } });
  f.files.delete(f.entries[0].path);
  const result = await f.library.list();
  assert.equal(result.cleanupFailed, true);
  assert.deepEqual(result.items.map(row => row.availability), ['available', 'missing']);
  assert.equal(f.writes.length, 1);
});
