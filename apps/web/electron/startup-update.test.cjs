const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { existsSync, readFileSync } = require('node:fs');
const { mkdir, mkdtemp, readFile, rename, rm, symlink, unlink, writeFile } = require('node:fs/promises');
const { dirname, join, resolve } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const { DownloadedUpdateHelper } = require('electron-updater/out/DownloadedUpdateHelper');
const { formatAccessLink } = require('./access-links.cjs');
const { createStartupUpdate, updateFeedUrl, parseInstallTiming, removeInstalledUpdateDownload } = require('./startup-update.cjs');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

function fixture(options = {}) {
  const updater = new EventEmitter();
  const checks = deferred();
  const downloads = deferred();
  const installs = [];
  const states = [];
  let checkCount = 0;
  let downloadCount = 0;
  let cancelled = 0;
  let prepared = 0;
  let restored = 0;
  const token = { cancel: () => { cancelled += 1; } };
  updater.checkForUpdates = () => { checkCount += 1; return checks.promise; };
  updater.downloadUpdate = (receivedToken) => {
    assert.equal(receivedToken, token);
    downloadCount += 1;
    return downloads.promise;
  };
  updater.quitAndInstall = (...args) => { installs.push(args); };
  const startup = createStartupUpdate({
    enabled: true, version: '0.0.3', createUpdater: () => updater,
    onChange: (state) => states.push(state),
    beforeInstall: async () => { prepared += 1; },
    onInstallFailure: () => { restored += 1; },
    ...options,
  });
  const available = releaseNotes => checks.resolve({ isUpdateAvailable: true,
    updateInfo: { version: '0.0.4', releaseNotes }, cancellationToken: token });
  return { startup, updater, checks, downloads, installs, states, available,
    counts: () => ({ checkCount, downloadCount, cancelled, prepared, restored }) };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test('自动更新默认开启，关闭后下次启动不访问更新源，手动检查仍然可用', async t => {
  const parent = resolve(__dirname, '../../../release/test-cache/updater');
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, 'settings-'));
  t.after(async () => {
    assert.equal(dirname(directory), parent);
    await rm(directory, { recursive: true, force: true });
  });
  const settingsPath = join(directory, 'update-settings.json');
  const first = fixture({ settingsPath });
  assert.equal(first.startup.getState().autoUpdate, true);
  await first.startup.setAutoUpdate(false);

  const reopened = fixture({ settingsPath });
  const state = await reopened.startup.start();
  assert.equal(state.autoUpdate, false);
  assert.equal(state.phase, 'ready');
  assert.equal(reopened.counts().checkCount, 0);
  reopened.available();
  assert.equal((await reopened.startup.checkOnly()).nextVersion, '0.0.4');
  assert.equal(reopened.counts().downloadCount, 0);
  await reopened.startup.setAutoUpdate(true);
  assert.equal(fixture({ settingsPath }).startup.getState().autoUpdate, true);
});

async function installedUpdateFixture(t) {
  const parent = resolve(__dirname, '../../../release/test-cache/updater');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'installed-'));
  t.after(async () => {
    assert.equal(dirname(root), parent);
    await rm(root, { recursive: true, force: true });
  });
  const helper = new DownloadedUpdateHelper(join(root, 'package-updater'));
  const pending = helper.cacheDirForPendingUpdate;
  await mkdir(pending, { recursive: true });
  const version = '0.0.3';
  const fileName = `LycanSync-${version}-windows-x64-setup.exe`;
  const baseline = join(helper.cacheDir, 'installer.exe');
  const downloaded = join(pending, fileName);
  const contents = Buffer.from('verified installer');
  const fileInfo = { info: { sha512: createHash('sha512').update(contents).digest('base64') } };
  await writeFile(baseline, contents);
  await writeFile(downloaded, contents);
  await helper.setDownloadedFile(downloaded, null, { version }, fileInfo, fileName, true);
  return { root, helper, pending, version, baseline, downloaded, contents, fileInfo };
}

test('诊断写入挂起时无更新仍立即可用，安装继续等待必要的收尾', async () => {
  const log = deferred();
  const prepare = deferred();
  try {
    const noUpdate = fixture({ onTiming: () => log.promise });
    const checking = noUpdate.startup.start();
    noUpdate.checks.resolve({ isUpdateAvailable: false });
    await flush();
    assert.equal(noUpdate.startup.getState().phase, 'ready');
    await checking;

    const update = fixture({ onTiming: () => log.promise, beforeInstall: () => prepare.promise });
    void update.startup.start();
    update.available();
    await flush();
    update.downloads.resolve(['verified-installer']);
    await flush();
    assert.equal(update.startup.getState().phase, 'preparing');
    assert.equal(update.installs.length, 0);
    prepare.resolve();
    await flush();
    assert.equal(update.installs.length, 1);
    assert.equal(update.startup.getState().phase, 'installing');
  } finally { log.resolve(); prepare.resolve(); }
});

test('启动立即放行，后台只回收已安装版本的副本并保留差分基准和块表', async t => {
  const disk = await installedUpdateFixture(t);
  const f = fixture({ updaterCachePath: disk.root });
  const helperReady = deferred();
  f.updater.getOrCreateDownloadHelper = () => helperReady.promise;
  const blockmap = join(disk.pending, 'current.blockmap');
  await writeFile(blockmap, 'blockmap');
  let reads = 0;
  f.updater.app = {};
  Object.defineProperty(f.updater.app, 'baseCachePath', {
    configurable: true,
    get: () => { reads += 1; return join('C:', 'Users', 'someone', 'AppData', 'Local'); },
  });
  const started = f.startup.start();
  f.checks.resolve({ isUpdateAvailable: false });
  assert.equal((await started).phase, 'ready');
  assert.equal(f.updater.app.baseCachePath, disk.root);
  assert.equal(reads, 0);
  assert.ok(existsSync(disk.downloaded));
  helperReady.resolve(disk.helper);
  await t.waitFor(() => assert.equal(existsSync(disk.downloaded), false));
  assert.deepEqual(await readFile(disk.baseline), disk.contents);
  assert.equal(await readFile(blockmap, 'utf8'), 'blockmap');
  await removeInstalledUpdateDownload(disk.root, disk.helper.cacheDir, disk.version);
});

test('关闭自动更新后，启动仍能回收重复安装包且不联网', async t => {
  const disk = await installedUpdateFixture(t);
  const settingsPath = join(disk.root, 'update-settings.json');
  await writeFile(settingsPath, JSON.stringify({ autoUpdate: false }));
  const f = fixture({ updaterCachePath: disk.root, settingsPath });
  f.updater.getOrCreateDownloadHelper = async () => disk.helper;
  assert.equal((await f.startup.start()).autoUpdate, false);
  await t.waitFor(() => assert.equal(existsSync(disk.downloaded), false));
  assert.deepEqual(await readFile(disk.baseline), disk.contents);
  assert.equal(f.counts().checkCount, 0);
  assert.equal(f.counts().downloadCount, 0);
});

test('安装失败仍运行旧版时，SDK 下次仍可复用已校验的新包', async t => {
  const disk = await installedUpdateFixture(t);
  await removeInstalledUpdateDownload(disk.root, disk.helper.cacheDir, '0.0.2');
  const restarted = new DownloadedUpdateHelper(disk.helper.cacheDir);
  assert.equal(await restarted.getValidCachedUpdateFile(disk.fileInfo, { info() {} }), disk.downloaded);
});

test('基准包缺失、同大小内容不一致或下载记录属于另一版本时均保留副本', async t => {
  const disk = await installedUpdateFixture(t);
  const cleanup = () => removeInstalledUpdateDownload(disk.root, disk.helper.cacheDir, disk.version);
  const damaged = Buffer.alloc(disk.contents.length, 1);
  await unlink(disk.baseline);
  await cleanup();
  await writeFile(disk.baseline, damaged);
  await cleanup();
  assert.deepEqual(await readFile(disk.downloaded), disk.contents);
  await writeFile(disk.baseline, disk.contents);
  await writeFile(disk.downloaded, damaged);
  await cleanup();
  assert.deepEqual(await readFile(disk.downloaded), damaged);
  await writeFile(disk.downloaded, disk.contents);
  await writeFile(disk.helper.getUpdateInfoFile(), JSON.stringify({ fileName: 'future.exe', ...disk.fileInfo.info }));
  await cleanup();
  assert.deepEqual(await readFile(disk.downloaded), disk.contents);
});

test('下载目录被重定向或 SDK 缓存位于运行目录之外时跳过回收', async t => {
  const disk = await installedUpdateFixture(t);
  await removeInstalledUpdateDownload(join(disk.root, 'other'), disk.helper.cacheDir, disk.version);
  assert.ok(existsSync(disk.downloaded));
  const foreign = join(disk.root, 'foreign');
  await rename(disk.pending, foreign);
  await symlink(foreign, disk.pending, process.platform === 'win32' ? 'junction' : 'dir');
  await removeInstalledUpdateDownload(disk.root, disk.helper.cacheDir, disk.version);
  assert.deepEqual(await readFile(disk.downloaded), disk.contents);
});

test('更新源只接受无凭据的 HTTPS 目录，不接受业务服务器输入的 HTTP 地址', () => {
  assert.equal(updateFeedUrl('https://updates.example.test/downloads'), 'https://updates.example.test/downloads/');
  for (const url of ['', 'http://127.0.0.1/', 'file:///test', 'https://user:password@example.test/',
    'https://example.test/?token=secret', 'https://example.test/#token']) assert.throws(() => updateFeedUrl(url));
});

test('启动检查只运行一次，没有新版不下载或安装', async () => {
  const f = fixture();
  const first = f.startup.start();
  assert.equal(f.startup.start(), first);
  assert.equal(f.updater.autoDownload, false);
  assert.equal(f.updater.autoInstallOnAppQuit, false);
  assert.equal(f.updater.allowDowngrade, false);
  assert.equal(f.updater.disableWebInstaller, true);
  f.checks.resolve({ isUpdateAvailable: false });
  assert.equal((await first).phase, 'ready');
  await f.startup.start();
  assert.deepEqual(f.counts(), { checkCount: 1, downloadCount: 0, cancelled: 0, prepared: 0, restored: 0 });
});

test('开发模式不加载更新库或连接更新源', async () => {
  const f = fixture({ enabled: false });
  assert.equal((await f.startup.start()).supported, false);
  assert.equal(f.counts().checkCount, 0);
  assert.equal((await f.startup.checkOnly()).supported, false);
  assert.equal(f.counts().checkCount, 0);
});

test('启动尚未结束时禁止设置页检查；手动检查不会重跑启动任务', async () => {
  const f = fixture();
  await assert.rejects(f.startup.checkOnly(), /更新尚未结束/);
  const started = f.startup.start();
  f.checks.resolve({ isUpdateAvailable: false });
  const initial = await started;
  const checked = await f.startup.checkOnly();
  assert.equal(checked.message, '当前已是最新版本');
  assert.equal(await f.startup.start(), initial);
  assert.deepEqual(f.counts(), { checkCount: 2, downloadCount: 0, cancelled: 0, prepared: 0, restored: 0 });
});

test('跳过启动后手动发现新版只报告版本，不下载、安装或准备退出', async () => {
  const f = fixture();
  f.startup.cancel();
  f.available();
  const state = await f.startup.checkOnly();
  assert.equal(state.phase, 'ready');
  assert.equal(state.nextVersion, '0.0.4');
  assert.equal(state.message, '发现新版本 0.0.4，可立即更新。');
  assert.equal(f.updater.autoDownload, false);
  assert.equal(f.updater.autoInstallOnAppQuit, false);
  assert.deepEqual(f.counts(), { checkCount: 1, downloadCount: 0, cancelled: 0, prepared: 0, restored: 0 });
  assert.equal(f.installs.length, 0);
});

test('手动查询只转发新版纯文本日志，再次检查清除旧版本、日志和安装意图', async () => {
  const f = fixture();
  f.startup.cancel();
  f.updater.checkForUpdates = async () => ({ isUpdateAvailable: true,
    updateInfo: { version: '0.0.4', releaseNotes: '新功能\n修复问题' } });
  assert.equal((await f.startup.checkOnly()).releaseNotes, '新功能\n修复问题');
  const install = f.startup.install();
  f.startup.cancel();
  await install;
  f.updater.checkForUpdates = async () => ({ isUpdateAvailable: false });
  const current = await f.startup.checkOnly();
  assert.equal(current.intent, undefined);
  assert.equal(current.releaseNotes, undefined);
  assert.equal(current.nextVersion, undefined);
  f.updater.checkForUpdates = async () => ({ isUpdateAvailable: true,
    updateInfo: { version: '0.0.5', releaseNotes: [{ note: '不支持的格式' }] } });
  assert.equal((await f.startup.checkOnly()).releaseNotes, undefined);
});

test('手动检查并发共用任务，结束后可以再次检查', async () => {
  const f = fixture();
  f.startup.cancel();
  const first = f.startup.checkOnly();
  assert.equal(f.startup.checkOnly(), first);
  f.checks.resolve({ isUpdateAvailable: false });
  await first;
  await f.startup.checkOnly();
  assert.equal(f.counts().checkCount, 2);
  assert.equal(f.counts().downloadCount, 0);
});

test('手动检查超时后 SDK 迟到的新版不覆盖提示、不下载或安装', async () => {
  const f = fixture({ checkTimeoutMs: 10 });
  f.startup.cancel();
  const state = await f.startup.checkOnly();
  assert.equal(state.error, true);
  f.available();
  await flush();
  assert.deepEqual(f.startup.getState(), state);
  assert.equal(f.counts().downloadCount, 0);
  assert.equal(f.installs.length, 0);
});

test('手动检查失败可重试，SDK error 事件不会重新进入启动安装链路', async () => {
  const f = fixture();
  f.startup.cancel();
  const first = f.startup.checkOnly();
  f.updater.emit('error', new Error('certificate invalid'));
  f.checks.reject(new Error('certificate invalid'));
  assert.equal((await first).error, true);
  f.updater.checkForUpdates = async () => ({ isUpdateAvailable: false });
  const retried = await f.startup.checkOnly();
  assert.equal(retried.error, false);
  assert.equal(retried.message, '当前已是最新版本');
  assert.equal(f.counts().downloadCount, 0);
  assert.equal(f.installs.length, 0);
});

test('主进程手动检查仅接受启动完成后的可信页面，不启动 helper 或退出客户端', async () => {
  const main = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const start = main.indexOf("ipcMain.handle('update:check'");
  const end = main.indexOf("ipcMain.handle('update:restart'", start);
  assert.ok(start >= 0 && end > start);
  let handler;
  let checks = 0;
  const context = { ipcMain: { handle: (_, value) => { handler = value; } },
    trustedSender: event => event.trusted, closing: false, startupReady: false,
    startupUpdate: { checkOnly: () => { checks++; return Promise.resolve({ phase: 'ready' }); } } };
  runInNewContext(main.slice(start, end), context);
  assert.throws(() => handler({ trusted: true }), /当前不能检查/);
  context.startupReady = true;
  assert.throws(() => handler({ trusted: false }), /当前不能检查/);
  await handler({ trusted: true });
  assert.equal(checks, 1);
  context.closing = true;
  assert.throws(() => handler({ trusted: true }), /当前不能检查/);
});

test('确认更新只接受已发现新版的可信页面，同一进程完成下载准备', async () => {
  const main = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const start = main.indexOf("ipcMain.handle('update:restart'");
  const end = main.indexOf("ipcMain.on('app:startup-timing'", start);
  assert.ok(start >= 0 && end > start);
  let handler;
  const calls = [];
  let state = { supported: true, phase: 'ready', error: false, nextVersion: '0.0.10' };
  const context = {
    ipcMain: { handle: (_, value) => { handler = value; } },
    trustedSender: event => event.trusted, closing: false, startupReady: true,
    startupUpdate: { getState: () => state, install: async () => { calls.push('install'); return { error: false }; } },
  };
  runInNewContext(main.slice(start, end), context);
  await assert.rejects(handler({ trusted: false }), /当前不能重启/);
  context.startupReady = false;
  await assert.rejects(handler({ trusted: true }), /当前不能重启/);
  context.startupReady = true;
  const available = { ...state };
  for (const changes of [{ supported: false }, { phase: 'checking' }, { error: true }, { nextVersion: undefined }]) {
    state = { ...available, ...changes };
    await assert.rejects(handler({ trusted: true }), /请先检查/);
  }
  assert.deepEqual(calls, []);
  state = available;
  await handler({ trusted: true });
  assert.deepEqual(calls, ['install']);
  context.closing = true;
  await assert.rejects(handler({ trusted: true }), /当前不能重启/);
});

test('设置重启更新桥接是无参数固定 IPC，不接受下载源或安装路径', () => {
  const preload = readFileSync(join(__dirname, 'preload.cjs'), 'utf8');
  assert.match(preload, /restartForUpdate: \(\) => ipcRenderer\.invoke\('update:restart'\)/);
});

test('手动确认后版本变化，直接下载并在进度更新时保留实际版本提示', async () => {
  const f = fixture();
  f.startup.cancel();
  f.available('旧版本的日志');
  assert.equal((await f.startup.checkOnly()).nextVersion, '0.0.4');
  f.updater.checkForUpdates = async () => ({ ...await f.checks.promise, updateInfo: { version: '0.0.5' } });
  const installing = f.startup.install();
  await flush();
  assert.equal(f.counts().downloadCount, 1);
  f.updater.emit('download-progress', { percent: 42 });
  const state = f.startup.getState();
  assert.equal(state.percent, 42);
  assert.equal(state.nextVersion, '0.0.5');
  assert.equal(state.releaseNotes, undefined);
  assert.equal(state.message, '已发现更新版本，正在下载 0.0.5…');
  f.startup.cancel();
  await installing;
});

test('手动更新复用下载链路，重复确认共用任务，准备期间不显示虚假的完成百分比', async () => {
  const prepared = deferred();
  const timings = [];
  const f = fixture({ beforeInstall: intent => { assert.equal(intent, 'manual'); return prepared.promise; },
    onTiming: (stage, duration) => { assert.ok(duration >= 0); timings.push(stage); } });
  f.startup.cancel();
  f.available();
  await f.startup.checkOnly();
  const installing = f.startup.install();
  assert.equal(f.startup.install(), installing);
  await flush();
  assert.equal(f.startup.getState().intent, 'manual');
  assert.equal(f.startup.getState().phase, 'downloading');
  assert.equal(f.startup.getState().message, '正在下载新版…');
  await assert.rejects(f.startup.checkOnly(), /更新尚未结束/);
  f.downloads.resolve(['verified-installer.exe']);
  await flush();
  assert.equal(f.startup.getState().phase, 'preparing');
  assert.equal(f.startup.getState().percent, undefined);
  assert.equal(f.installs.length, 0);
  prepared.resolve();
  await flush();
  assert.deepEqual(f.installs, [[true, true]]);
  assert.deepEqual(timings, ['updateCheck', 'updateDownloadAndVerify', 'updatePrepare']);
});

test('手动下载取消后留在当前界面，迟到结果不进入媒体收尾', async () => {
  const f = fixture();
  f.startup.cancel();
  f.available();
  await f.startup.checkOnly();
  const installing = f.startup.install();
  await flush();
  f.startup.cancel();
  assert.equal((await installing).error, false);
  f.downloads.resolve(['verified-installer.exe']);
  await flush();
  assert.equal(f.counts().prepared, 0);
  assert.equal(f.installs.length, 0);
});

test('安装计时只接受当前版本及有界数字，不带入其他安装字段', () => {
  assert.deepEqual(parseInstallTiming('[update]\r\nversion=0.3.7\r\ndurationMs=12345\r\n', '0.3.7'),
    { stage: 'updateInstall', durationMs: 12345 });
  for (const text of ['version=0.3.6\ndurationMs=10', 'version=0.3.7\ndurationMs=-1',
    'version=0.3.7\ndurationMs=1800001', 'version=0.3.7\ndurationMs=NaN', 'x'.repeat(1025)]) {
    assert.equal(parseInstallTiming(text, '0.3.7'), null);
  }
});

test('登录计时只接受可信页面的已知字段，连接重试与首次读取分开记录', () => {
  const main = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const start = main.indexOf("ipcMain.on('app:startup-timing'");
  const end = main.indexOf("ipcMain.handle('update:skip'", start);
  let timing;
  const entries = [];
  runInNewContext(main.slice(start, end), {
    ipcMain: { on: (_, callback) => { timing = callback; } }, trustedSender: event => event.trusted,
    startupUiTimings: new Set(), writeMediaDiagnostic: entry => entries.push(JSON.stringify(entry)),
    process: { uptime: () => 1.2345 },
  });
  timing({ trusted: false }, 'loginReady', 1000);
  for (const duration of [-1, Infinity, NaN, 300001, '1000']) timing({ trusted: true }, 'loginReady', duration);
  timing({ trusted: true }, 'user-provided-text', 1000);
  assert.equal(entries.length, 0);
  timing({ trusted: true }, 'loginDataReady', 150.4);
  timing({ trusted: true }, 'loginReady', 1000);
  timing({ trusted: true }, 'loginReady', 1001);
  timing({ trusted: false }, 'loginOptions', 100, { trigger: 'startup', outcome: 'timeout' });
  timing({ trusted: true }, 'loginOptions', 100, { trigger: 'startup', outcome: 'private' });
  timing({ trusted: true }, 'loginOptions', 100, { trigger: 'private', outcome: 'timeout' });
  timing({ trusted: true }, 'loginOptions', 15000, { trigger: 'startup', outcome: 'timeout', httpStatus: 504, message: 'private' });
  timing({ trusted: true }, 'loginOptions', 15001, { trigger: 'startup', outcome: 'timeout' });
  timing({ trusted: true }, 'loginOptions', 84.6, { trigger: 'retry', outcome: 'success', httpStatus: 'private' });
  timing({ trusted: true }, 'loginSession', 32, { trigger: 'manual', outcome: 'noSession' });
  assert.deepEqual(entries.map(entry => JSON.parse(entry)), [
    { stage: 'loginDataReady', durationMs: 150, processUptimeMs: 1235 },
    { stage: 'loginReady', durationMs: 1000, processUptimeMs: 1235 },
    { stage: 'loginOptions', durationMs: 15000, trigger: 'startup', outcome: 'timeout', httpStatus: 504 },
    { stage: 'loginOptions', durationMs: 85, trigger: 'retry', outcome: 'success' },
    { stage: 'loginSession', durationMs: 32, trigger: 'manual', outcome: 'noSession' },
  ]);
});

test('下载完成并通过 SDK 校验后才准备退出，静默安装并重新打开', async () => {
  const f = fixture();
  void f.startup.start();
  f.available('第一条\n第二条');
  await flush();
  assert.equal(f.startup.getState().phase, 'downloading');
  assert.equal(f.startup.getState().releaseNotes, '第一条\n第二条');
  f.updater.emit('download-progress', { percent: 42.9 });
  assert.equal(f.startup.getState().releaseNotes, '第一条\n第二条');
  assert.equal(f.counts().checkCount, 1);
  assert.equal(f.startup.getState().message, '正在下载新版…');
  assert.equal(f.startup.getState().percent, 42);
  assert.equal(f.counts().prepared, 0);
  assert.equal(f.installs.length, 0);
  f.downloads.resolve(['verified-installer.exe']);
  await flush();
  assert.equal(f.startup.getState().phase, 'installing');
  assert.equal(f.startup.getState().message, '正在安装更新，完成后将自动打开 LycanSync…');
  assert.equal(f.counts().prepared, 1);
  assert.deepEqual(f.installs, [[true, true]]);
  assert.equal(f.updater.autoRunAppAfterInstall, true);
});

test('检查超时允许使用旧版，迟到的新版结果不下载或安装', async () => {
  const timings = [];
  const f = fixture({ checkTimeoutMs: 10, onTiming: (stage, durationMs, details) => timings.push({ stage, durationMs, ...details }) });
  const state = await f.startup.start();
  assert.equal(state.error, true);
  assert.match(state.message, /超时/);
  f.available();
  await flush();
  assert.equal(timings.length, 1);
  assert.equal(timings[0].stage, 'updateCheck');
  assert.equal(timings[0].outcome, 'timeout');
  assert.ok(timings[0].durationMs >= 0);
  assert.equal(f.counts().downloadCount, 0);
  assert.equal(f.installs.length, 0);
});

test('更新检查只记录耗时和传输结果，不写地址或异常正文', async () => {
  for (const [error, expected] of [
    [null, { outcome: 'success' }],
    [new Error('net::ERR_NAME_NOT_RESOLVED https://private.test'), { outcome: 'networkError', networkError: 'net::ERR_NAME_NOT_RESOLVED' }],
    [{ statusCode: 503, message: 'private body' }, { outcome: 'httpError', httpStatus: 503 }],
    [new Error('private'), { outcome: 'failed' }],
  ]) {
    const timings = [];
    const f = fixture({ onTiming: (stage, durationMs, details) => timings.push({ stage, durationMs, ...details }) });
    const started = f.startup.start();
    if (error) f.checks.reject(error);
    else f.checks.resolve({ isUpdateAvailable: false });
    await started;
    await flush();
    assert.ok(timings[0].durationMs >= 0);
    assert.deepEqual(timings, [{ stage: 'updateCheck', durationMs: timings[0].durationMs, ...expected }]);
  }
});

test('检查或下载失败明确报告，不安装；迟到的错误不会覆写已结束状态', async () => {
  for (const download of [false, true]) {
    const f = fixture();
    const started = f.startup.start();
    if (download) {
      f.available();
      await flush();
      f.downloads.reject(Object.assign(new Error('checksum mismatch'), { code: 'ERR_UPDATER_CHECKSUM_MISMATCH' }));
    } else f.checks.reject(new Error('certificate invalid'));
    const state = await started;
    assert.equal(state.error, true);
    assert.equal(f.counts().prepared, 0);
    assert.equal(f.installs.length, 0);
    f.updater.emit('error', new Error('late failure'));
    assert.deepEqual(f.startup.getState(), state);
  }
});

test('跳过或关闭取消下载，迟到下载成功不打断业务界面', async () => {
  const f = fixture();
  const started = f.startup.start();
  f.available();
  await flush();
  f.startup.cancel();
  assert.equal((await started).error, false);
  assert.equal(f.counts().cancelled, 1);
  f.downloads.resolve(['verified-installer.exe']);
  f.updater.emit('download-progress', { percent: 99 });
  await flush();
  assert.equal(f.startup.getState().phase, 'ready');
  assert.equal(f.installs.length, 0);
  assert.equal(f.updater.listenerCount('download-progress'), 0);
});

test('启动前取消也会结束等待，不重新检查', async () => {
  const f = fixture();
  f.startup.cancel();
  assert.equal((await f.startup.start()).phase, 'ready');
  assert.equal(f.counts().checkCount, 0);
});

test('保存邀请期间关闭不会安装，退出授权恢复', async () => {
  const prepared = deferred();
  const f = fixture({ beforeInstall: () => prepared.promise });
  const started = f.startup.start();
  f.available();
  await flush();
  f.downloads.resolve(['verified-installer.exe']);
  await flush();
  f.startup.cancel();
  await started;
  prepared.resolve();
  await flush();
  assert.equal(f.installs.length, 0);
  assert.equal(f.counts().restored, 1);
});

test('邀请保存或安装调用失败，报告失败并恢复普通退出流程', async () => {
  for (const prepareFailure of [false, true]) {
    const f = fixture(prepareFailure ? { beforeInstall: async () => { throw new Error('credential store unavailable'); } } : {});
    if (!prepareFailure) f.updater.quitAndInstall = () => { f.updater.emit('error', new Error('installer unavailable')); };
    const started = f.startup.start();
    f.available();
    await flush();
    f.downloads.resolve(['verified-installer.exe']);
    assert.equal((await started).error, true);
    assert.equal(f.counts().restored, 1);
  }
});

test('真实主进程更新入口等检查结束才开放账号页，不提前启动活动检测', async () => {
  const main = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const start = main.indexOf("ipcMain.handle('update:startup'");
  const end = main.indexOf("ipcMain.on('window:minimize'", start);
  assert.ok(start >= 0 && end > start);
  const completion = deferred();
  const handlers = new Map();
  let activityStarts = 0;
  const context = {
    ipcMain: { handle: (name, handler) => handlers.set(name, handler), on: () => {} },
    trustedSender: (event) => event.trusted,
    closing: false, startupReady: false,
    startupUpdate: { start: () => completion.promise, getState: () => ({ phase: 'checking' }), cancel: () => {} },
    startActivityHelper: () => { activityStarts += 1; },
  };
  runInNewContext(main.slice(start, end), context);
  const handler = handlers.get('update:startup');
  await assert.rejects(handler({ trusted: false }), /当前不能检查/);
  const first = handler({ trusted: true });
  const second = handler({ trusted: true });
  assert.equal(activityStarts, 0);
  assert.equal(context.startupReady, false);
  completion.resolve({ phase: 'ready' });
  await Promise.all([first, second]);
  assert.equal(context.startupReady, true);
  assert.equal(activityStarts, 0);
  context.closing = true;
  await assert.rejects(handler({ trusted: true }), /当前不能检查/);
});

test('真实主进程安装前加密保留邀请并允许直接退出，不传给安装器或日志', async () => {
  const main = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const start = main.indexOf('const startupUpdate = createStartupUpdate(');
  const end = main.indexOf('function recordSourceTiming(', start);
  assert.ok(start >= 0 && end > start);
  const f = fixture();
  const order = [];
  const context = {
    app: { isPackaged: true, getVersion: () => '0.0.3', getPath: () => 'test-user-directory' },
    process: { platform: 'win32' }, createStartupUpdate, formatAccessLink, resolve, writeMediaDiagnostic: async () => {},
    require: (name) => { assert.equal(name, 'electron-updater'); return { autoUpdater: f.updater }; },
    mainWindow: undefined, closing: false, startupReady: false, canClose: false, allowQuitAfterMediaHelper: false,
    pendingAccessLink: { server: 'https://example.test', token: 'test-invitation' }, accessLinkFile: 'pending-access.bin',
    runtimeLayout: { updaterCachePath: join('D:', 'LycanSync', 'data', 'updater') },
    safeStorage: { isEncryptionAvailable: () => true, encryptString: (link) => {
      assert.equal(link, 'lycansync://access?server=https%3A%2F%2Fexample.test#token=test-invitation');
      order.push('encrypt');
      return Buffer.from('encrypted-test-offer');
    } },
    mkdir: async () => { order.push('mkdir'); },
    writeFile: async (file, contents) => {
      assert.equal(file, 'pending-access.bin');
      assert.equal(contents.toString(), 'encrypted-test-offer');
      order.push('write');
    },
  };
  const startup = runInNewContext(`${main.slice(start, end)}; startupUpdate`, context);
  f.updater.quitAndInstall = (...args) => { assert.deepEqual(args, [true, true]); order.push('install'); };
  void startup.start();
  f.available();
  await flush();
  f.downloads.resolve(['verified-installer.exe']);
  await flush();
  assert.deepEqual(order, ['mkdir', 'encrypt', 'write', 'install']);
  assert.equal(context.canClose, true);
  assert.equal(context.allowQuitAfterMediaHelper, true);
});

function shutdownFixture(updatePreparing) {
  const main = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const start = main.indexOf('function shutdownMediaResources()');
  const end = main.indexOf("app.on('before-quit'", start);
  const order = [];
  const recording = deferred(), report = deferred(), log = deferred();
  const context = {
    mediaHelperShutdownPromise: undefined, updatePreparing, diagnosticClearPending: undefined, diagnosticExportWrite: undefined,
    audioShortcuts: { clear() {} }, voiceOverlay: { clear() {} }, stopActivityHelper() {},
    recordingEditor: { cancel() { order.push('editor'); } },
    recording: { stopAll() { order.push('recording'); return recording.promise; } },
    nativeScreenAudio: {}, nativeMicrophone: {}, nativeVideo: {}, applicationAudio: {},
    applicationHost: { dispose() {} }, obsCaptureHost: { dispose() {} }, obsAudioHost: { dispose() {} },
    mediaHelper: { shutdown() { order.push('helper'); } },
    savedDiagnosticReports: { flush() { order.push('report'); return report.promise; } },
    writeMediaDiagnostic: { flush() { order.push('log'); return log.promise; } },
    setTimeout(callback, ms) { context.timeout = callback; context.delay = ms; return 1; },
    clearTimeout() { context.timeout = undefined; },
    console: { warn() { order.push('timeout'); }, error() { order.push('error'); } },
  };
  runInNewContext(main.slice(start, end), context);
  return { context, order, recording, report, log };
}

test('手动更新先等录像、设备和用户文件操作，两个后台诊断共享五秒上限', async () => {
  const { context, order, recording } = shutdownFixture(true);
  const clear = deferred(), exporting = deferred();
  context.diagnosticClearPending = clear.promise;
  context.diagnosticExportWrite = exporting.promise;
  const done = context.shutdownMediaResources();
  assert.equal(context.shutdownMediaResources(), done);
  await flush();
  assert.deepEqual(order, ['editor', 'recording']);
  assert.equal(context.timeout, undefined);
  recording.resolve();
  await flush();
  assert.deepEqual(order, ['editor', 'recording', 'helper']);
  assert.equal(context.timeout, undefined);
  clear.resolve();
  await flush();
  assert.equal(context.timeout, undefined);
  exporting.resolve();
  await flush();
  assert.deepEqual(order.slice(-2), ['report', 'log']);
  assert.equal(context.delay, 5000);
  context.timeout();
  await done;
  assert.equal(order.at(-1), 'timeout');
  assert.equal(context.timeout, undefined);
});

test('剪辑取消失败时仍收尾录像并释放设备', async () => {
  const { context, order, recording, report, log } = shutdownFixture(true);
  context.recordingEditor.cancel = async () => { throw new Error('cancel failed'); };
  recording.resolve();
  report.resolve();
  log.resolve();
  await context.shutdownMediaResources();
  assert.deepEqual(order, ['error', 'recording', 'helper', 'report', 'log']);
});

test('诊断完成即清除更新计时器，普通退出不设更新上限', async () => {
  for (const updating of [true, false]) {
    const { context, order, recording, report, log } = shutdownFixture(updating);
    recording.resolve();
    report.resolve();
    let finished = false;
    const done = context.shutdownMediaResources().then(() => { finished = true; });
    await flush();
    assert.equal(finished, false);
    assert.equal(Boolean(context.timeout), updating);
    log.resolve();
    await done;
    assert.equal(context.timeout, undefined);
    assert.equal(order.includes('timeout'), false);
  }
});

test('真实手动更新先通知页面并等待媒体收尾，保留窗口直到安装器启动', async () => {
  const main = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const start = main.indexOf('const startupUpdate = createStartupUpdate(');
  const end = main.indexOf('function recordSourceTiming(', start);
  const prepared = deferred();
  const order = [];
  let options;
  const context = {
    app: { isPackaged: true, getVersion: () => '0.3.7', getPath: () => 'test-user-directory', quit: () => { order.push('quit'); } },
    process: { platform: 'win32' }, resolve,
    createStartupUpdate: value => { options = value; return {}; },
    runtimeLayout: { updaterCachePath: 'test-updater' }, pendingAccessLink: null,
    closing: false, startupReady: true, updatePreparing: false, resolveUpdateRelease: undefined,
    canClose: false, allowQuitAfterMediaHelper: false, setTimeout, clearTimeout,
    mainWindow: { webContents: { send: event => {
      assert.equal(event, 'window:release-media'); order.push('release'); context.resolveUpdateRelease();
    } } },
    mediaHelperShutdownPromise: undefined,
    shutdownMediaResources: () => { order.push('stop'); context.mediaHelperShutdownPromise = prepared.promise; return prepared.promise; },
  };
  runInNewContext(main.slice(start, end), context);
  const completing = options.beforeInstall('manual');
  await flush();
  assert.deepEqual(order, ['release', 'stop']);
  assert.equal(context.canClose, false);
  prepared.resolve(); await completing;
  assert.equal(context.canClose, true);
  assert.equal(context.allowQuitAfterMediaHelper, true);
  options.onInstallFailure();
  assert.equal(context.closing, true);
  assert.equal(order.at(-1), 'quit');

  // 尚未开始永久清理时的准备失败，可以继续使用本进程。
  order.length = 0;
  context.mediaHelperShutdownPromise = undefined;
  context.updatePreparing = true;
  context.closing = true;
  options.onInstallFailure();
  assert.equal(context.closing, false);
  assert.equal(context.canClose, false);
  assert.deepEqual(order, []);
});
