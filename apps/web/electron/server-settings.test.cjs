const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');
const { serverUrl, loadServerSettings, saveServerSettings } = require('./server-settings.cjs');
const { parseAccessLink, parseManualAccessLink, accessLinkFromArguments, formatAccessLink } = require('./access-links.cjs');

test('设置无法替换时仅清理本次写入，保留同名旧临时文件', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'lycan-settings-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const old = join(directory, 'server-config.json.tmp');
  writeFileSync(old, 'keep');
  mkdirSync(join(directory, 'server-config.json'));
  await assert.rejects(saveServerSettings(directory, 'https://example.com'));
  assert.equal(readFileSync(old, 'utf8'), 'keep');
  assert.deepEqual(readdirSync(directory).sort(), ['server-config.json', 'server-config.json.tmp']);
});

test('私有开发默认地址不会进入安装版，并且不覆盖用户已选地址', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lycan-private-server-'));
  try {
    const userDirectory = join(directory, 'data');
    writeFileSync(join(directory, 'server-config.json'), JSON.stringify({ apiUrl: 'https://default.example' }));
    writeFileSync(join(directory, 'server-config.local.json'), JSON.stringify({ apiUrl: 'https://private.example' }));
    const options = { userDirectory, resourcesDirectory: directory, packaged: false };
    assert.equal(loadServerSettings(options), 'https://private.example');
    assert.equal(loadServerSettings({ ...options, packaged: true }), 'https://default.example');
    await saveServerSettings(userDirectory, 'https://selected.example');
    assert.equal(loadServerSettings(options), 'https://selected.example');
    assert.equal(loadServerSettings({ ...options, developmentUrl: 'https://explicit.example' }), 'https://explicit.example');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('服务器地址拒绝外部 HTTP、凭据、路径和非法输入', () => {
  for (const url of ['http://192.0.2.10', 'https://user:pass@example.com', 'https://example.com/api', 'https://example.com/?key=1', '', null]) {
    assert.throws(() => serverUrl(url));
  }
  assert.equal(serverUrl(' https://example.com/ '), 'https://example.com');
  assert.equal(serverUrl('http://127.0.0.1:18080'), 'http://127.0.0.1:18080');
});

test('用户服务器地址在安装版和开发版一致保留，显式测试地址可覆盖', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lycansync-server-'));
  const userDirectory = join(directory, 'user');
  try {
    writeFileSync(join(directory, 'server-config.json'), JSON.stringify({ apiUrl: 'https://default.example' }));
    const options = { packaged: true, userDirectory, resourcesDirectory: directory };
    assert.equal(loadServerSettings(options), 'https://default.example');
    await saveServerSettings(userDirectory, 'https://192.0.2.10/');
    writeFileSync(join(directory, 'server-config.json'), JSON.stringify({ apiUrl: 'https://updated.example' }));
    assert.equal(loadServerSettings(options), 'https://192.0.2.10');
    assert.equal(loadServerSettings({ ...options, packaged: false }), 'https://192.0.2.10');
    assert.equal(loadServerSettings({ ...options, packaged: false, developmentUrl: 'http://127.0.0.1:18080' }), 'http://127.0.0.1:18080');
    await assert.rejects(saveServerSettings(userDirectory, 'http://external.example'));
    assert.equal(loadServerSettings(options), 'https://192.0.2.10');
    writeFileSync(join(userDirectory, 'server-config.json'), '{broken');
    assert.throws(() => loadServerSettings(options));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('显式开发地址不读取损坏或缺失的配置，安装版仍拒绝损坏配置', () => {
  const directory = mkdtempSync(join(tmpdir(), 'lycansync-server-'));
  try {
    const options = { packaged: false, userDirectory: directory, resourcesDirectory: directory,
      developmentUrl: 'http://127.0.0.1:18080' };
    assert.equal(loadServerSettings(options), 'http://127.0.0.1:18080');
    writeFileSync(join(directory, 'server-config.json'), '{broken');
    assert.equal(loadServerSettings(options), 'http://127.0.0.1:18080');
    assert.throws(() => loadServerSettings({ ...options, packaged: true }));
    assert.throws(() => loadServerSettings({ ...options, developmentUrl: 'http://external.example' }), /HTTPS/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

function desktopSettingsFixture() {
  const handlers = new Map();
  const calls = [];
  const context = {
    closing: false, trusted: true,
    ipcMain: { handle: (name, callback) => handlers.set(name, callback) },
    trustedSender: () => context.trusted,
    loadSession: async () => undefined,
    saveServerSettings: async () => { calls.push('save'); },
    parseAccessLink, parseManualAccessLink, formatAccessLink,
    safeStorage: { isEncryptionAvailable: () => true, encryptString: (value) => Buffer.from(value) },
    mkdir: async () => {}, writeFile: async () => {}, rename: async () => {}, unlink: async () => {},
    accessLinkFile: 'pending-access.bin', randomUUID: () => 'fixture',
    app: { getPath: () => 'test-profile', relaunch: () => calls.push('relaunch'), quit: () => calls.push('quit') },
  };
  const main = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const start = main.indexOf("ipcMain.handle('auth:clear'");
  assert.ok(start > 0);
  // 执行主进程正式设置回调；替代文件写入和退出，不启动 Electron 或访问真实用户目录。
  runInNewContext(main.slice(start), context);
  return { handlers, context, calls };
}

const offer = { server: 'https://example.test', token: 'a'.repeat(43) };
const settingsInputs = new Map([
  ['settings:server:set', offer.server],
  ['auth:access:prepare', offer],
]);

for (const [name, input] of settingsInputs) {
  test(`${name}：正常保存后才安排重启`, async () => {
    const { handlers, calls } = desktopSettingsFixture();
    await handlers.get(name)({}, input);
    assert.deepEqual(calls, ['save', 'relaunch', 'quit']);
  });

  test(`${name}：保存期间关窗或失去来源时不再重启`, async () => {
    for (const change of ['closing', 'sender']) {
      const { handlers, context, calls } = desktopSettingsFixture();
      let complete;
      let started;
      const entered = new Promise((resolve) => { started = resolve; });
      context.saveServerSettings = async () => {
        calls.push('save'); started();
        await new Promise((resolve) => { complete = resolve; });
      };
      const saving = handlers.get(name)({}, input);
      await entered;
      if (change === 'closing') context.closing = true;
      else context.trusted = false;
      complete();
      await saving;
      assert.deepEqual(calls, ['save']);
    }
  });

  test(`${name}：保存失败保留错误且不重启`, async () => {
    const { handlers, context, calls } = desktopSettingsFixture();
    context.saveServerSettings = async () => { throw new Error('write failed'); };
    await assert.rejects(handlers.get(name)({}, input), /write failed/);
    assert.deepEqual(calls, []);
  });
}

for (const [name, input] of [...settingsInputs,
  ['auth:access:parse', `https://example.test/join#token=${offer.token}`]]) {
  test(`${name}：等待读取凭据后再次校验窗口归属`, async () => {
    const { handlers, context, calls } = desktopSettingsFixture();
    let complete;
    context.loadSession = () => new Promise((resolve) => { complete = resolve; });
    const pending = handlers.get(name)({}, input);
    context.closing = true;
    complete();
    await assert.rejects(pending, /当前不能/);
    assert.deepEqual(calls, []);
  });
}

test('旧邀请恢复错误只提示一次，新群邀请优先领取', () => {
  const main = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const handlers = new Map();
  const events = new Map();
  const pushed = [];
  const state = {
    pendingAccessLink: null, pendingAccessError: false, trustedSender: () => true,
    accessLinkFile: 'synthetic', existsSync: () => true, require: () => ({ readFileSync: () => Buffer.from('broken') }),
    safeStorage: { decryptString() { throw new Error('staged file cannot be read'); } },
    console: { error() {} }, parseAccessLink, accessLinkFromArguments, qqLoginFromArguments: () => null,
    mainWindow: { webContents: { send: (...args) => pushed.push(args) } }, desktopTray: { show() {} },
    app: { on: (event, callback) => events.set(event, callback) },
    ipcMain: { handle: (name, callback) => handlers.set(name, callback) },
  };
  const getStart = main.indexOf("ipcMain.handle('auth:access:get'");
  runInNewContext(main.slice(getStart, main.indexOf("ipcMain.handle('auth:access:parse'", getStart)), state);
  const restore = main.indexOf('    if (existsSync(accessLinkFile))');
  runInNewContext(main.slice(restore, main.indexOf("    protocol.handle('lycan'", restore)), state);
  const second = main.indexOf("  app.on('second-instance'");
  runInNewContext(main.slice(second, main.indexOf('  app.whenReady()', second)), state);
  assert.equal(state.pendingAccessError, true);
  const take = handlers.get('auth:access:get');
  assert.throws(() => take({}), /无法读取邀请链接/);
  assert.equal(take({}), null);
  state.pendingAccessError = true;
  const group = { server: offer.server, groupCode: 'g'.repeat(43) };
  events.get('second-instance')({}, ['synthetic.exe', formatAccessLink(group)]);
  assert.deepEqual(pushed, [['auth:access:offer', group]]);
  assert.deepEqual(take({}), group);
  assert.equal(take({}), null);
});

test('换服失败不写待办，也不覆盖更新程序保存的邀请', async () => {
  const { handlers, context, calls } = desktopSettingsFixture();
  context.writeFile = async () => calls.push('write');
  context.saveServerSettings = async () => { throw new Error('write failed'); };
  await assert.rejects(handlers.get('auth:access:prepare')({}, offer), /write failed/);
  assert.deepEqual(calls, []);
});

test('新地址保存后邀请落盘失败，只清理本次临时文件并提示重新打开', async () => {
  const { handlers, context, calls } = desktopSettingsFixture();
  const files = new Map([[context.accessLinkFile, 'update']]);
  context.writeFile = async (path, bytes) => files.set(path, bytes);
  context.rename = async () => { throw new Error('denied'); };
  context.unlink = async path => files.delete(path);
  await assert.rejects(handlers.get('auth:access:prepare')({}, offer), /服务器地址已保存.*重启应用.*重新打开邀请/);
  assert.deepEqual(calls, ['save']);
  assert.deepEqual([...files], [[context.accessLinkFile, 'update']]);
});
