const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdir, mkdtemp, readFile, rm, stat, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createRecording } = require('./recording.cjs');
const { createSaveDirectories } = require('./save-directories.cjs');

test('两种保存位置分别持久化，打开所选文件夹，恢复默认后保留旧文件', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lycan-directory-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const restart = () => createSaveDirectories(root, createRecording({ dataDirectory: root }));
  const directories = restart();
  const chosen = kind => join(root, 'custom', kind);
  for (const kind of ['recording', 'diagnostics']) {
    const initial = await directories.operate(kind, 'read', { allowed: () => true });
    assert.equal(initial.path, join(root, kind === 'recording' ? 'recordings' : 'exports'));
    const actions = { allowed: () => true, choose: async path => {
      assert.equal(path, initial.path);
      return chosen(kind);
    }, open: async path => { assert.equal(path, chosen(kind)); return ''; } };
    assert.equal((await directories.operate(kind, 'choose', actions)).isDefault, false);
    await directories.operate(kind, 'open', actions);
    await writeFile(join(chosen(kind), 'existing.txt'), 'existing');
  }
  const reopened = restart();
  assert.equal(await reopened.exportDirectory(), chosen('diagnostics'));
  for (const kind of ['recording', 'diagnostics']) {
    const allowed = () => true;
    assert.equal((await reopened.operate(kind, 'choose', { allowed, choose: async () => null })).path, chosen(kind));
    const restored = await reopened.operate(kind, 'reset', { allowed });
    assert.equal(restored.isDefault, true);
    assert.equal((await restart().operate(kind, 'read', { allowed })).path, restored.defaultPath);
    assert.equal(await readFile(join(chosen(kind), 'existing.txt'), 'utf8'), 'existing');
  }
});

test('日志保存位置损坏时自动恢复默认目录，读取设置不创建导出文件夹，重新选择后清除提示', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lycan-directory-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'diagnostic-export-directory.json');
  const defaults = join(root, 'exports');
  const options = { allowed: () => true, choose: async () => join(root, 'custom') };
  for (const broken of ['{', 'null', '{}', '{"directory":"relative"}', JSON.stringify({ directory: defaults + '\0' })]) {
    await writeFile(config, broken);
    const dirs = createSaveDirectories(root);
    assert.equal(await dirs.exportDirectory(), defaults);
    const current = await dirs.operate('diagnostics', 'read', options);
    assert.equal(current.path, defaults);
    assert.equal(current.isDefault, true);
    assert.equal(current.restored, true);
    await assert.rejects(readFile(config), { code: 'ENOENT' });
    await assert.rejects(readFile(defaults), { code: 'ENOENT' });
    await dirs.operate('diagnostics', 'choose', options);
    assert.equal(await dirs.exportDirectory(), join(root, 'custom'));
    assert.ok(!(await dirs.operate('diagnostics', 'read', options)).restored);
  }
});

test('读不到目录配置时不误判损坏，也不删除原位置', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lycan-directory-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'diagnostic-export-directory.json');
  const dirs = createSaveDirectories(root);
  assert.ok(!(await dirs.operate('diagnostics', 'read', { allowed: () => true })).restored);
  await mkdir(config);
  await assert.rejects(dirs.exportDirectory(), { code: 'EISDIR' });
  assert.ok((await stat(config)).isDirectory());
});

test('失去授权的迟到选址不会写入', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lycan-directory-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directories = createSaveDirectories(root, createRecording({ dataDirectory: root }));
  let active = true;
  await assert.rejects(directories.operate('diagnostics', 'choose', { allowed: () => active,
    choose: async () => { active = false; return join(root, 'custom'); } }), /已结束/);
  assert.equal(await directories.exportDirectory(), join(root, 'exports'));
});
