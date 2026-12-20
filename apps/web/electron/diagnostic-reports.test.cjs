const assert = require('node:assert/strict');
const { mkdir, mkdtemp, readFile, rename, rm, writeFile } = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { diagnosticScope, withoutMemberDetails, compactSavedSamples, createDiagnosticReportStore, parseDiagnosticReport, prepareCheckpoint, validateReportText,
  hasScreenActivity, receivedReportPath } = require('./diagnostic-reports.cjs');
const { createDiagnosticCopies } = require('./diagnostic-copies.cjs');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');

async function fixture(context) {
  const base = resolve(__dirname, '../../../release/test-cache/diagnostics');
  await mkdir(base, { recursive: true });
  const directory = await mkdtemp(join(base, 'saved-report-'));
  context.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 }));
  return { directory, store: createDiagnosticReportStore(directory) };
}

function savedReport(version) {
  return { kind: 'lycansync-diagnostics', schemaVersion: 9,
    startedAt: '2026-10-26T00:00:00Z', endedAt: '2026-10-26T00:01:00Z',
    runtime: { clientVersion: version }, samples: [{ streams: [] }], notes: '',
    events: [{ stage: 'screenVideoPublished' }] };
}

function report(version, schemaVersion = 9) { return JSON.stringify({ ...savedReport(version), schemaVersion }); }

test('新回放报告使用 schema 10，已有 schema 9 报告仍能保留并导出', async context => {
  const f = await fixture(context);
  await writeFile(join(f.directory, 'current.json'), report('previous'));
  const current = report('current').replace('"schemaVersion":9', '"schemaVersion":10');
  await f.store.save(JSON.parse(current));
  const { previous } = (await f.store.all()).reports;
  assert.equal(previous.schemaVersion, 9);
  assert.equal(previous.runtime.clientVersion, 'previous');
  assert.equal(parseDiagnosticReport(current).schemaVersion, 10);
});

function screenReport(version, lastActiveAt, ended = false) {
  const sample = { time: lastActiveAt, streams: [{ member: 'member-1', direction: '发送', sourceFps: 60 }] };
  return { ...savedReport(version), endedAt: '2026-10-26T00:10:00Z',
    samples: ended ? [sample, { time: '2026-10-26T00:10:00Z', streams: [] }] : [sample] };
}

test('重启后优先显示带有较新问题标记的报告，不能总被旧共享报告遮住', async context => {
  const f = await fixture(context);
  await f.store.save(screenReport('old-screen', '2026-10-26T00:05:00Z', true));
  const marked = { ...JSON.parse(report('marked-voice')), schemaVersion: 12, endedAt: '2026-10-26T00:15:00Z',
    problemMarkers: [{ time: '2026-10-26T00:14:00Z', category: 'no-audio', recording: true }] };
  await f.store.save(marked);
  const restarted = createDiagnosticReportStore(f.directory);
  const { current: previous } = (await restarted.all()).reports;
  assert.equal((await restarted.info()).clientVersion, 'marked-voice');
  assert.equal(previous.runtime.clientVersion, 'marked-voice');
  assert.deepEqual(previous.problemMarkers, marked.problemMarkers);
  assert.throws(() => parseDiagnosticReport(JSON.stringify({ ...marked, problemMarkers: 'invalid' })), /标记无效/);
  assert.throws(() => parseDiagnosticReport(JSON.stringify({ ...marked, problemMarkers: Array(101).fill(marked.problemMarkers[0]) })), /标记无效/);
});

test('共享结束固定完整窗口，随后闲置、裁剪窗口及重启不会冲掉性能证据', async context => {
  const { directory, store } = await fixture(context);
  await store.save(screenReport('screen-session', '2026-10-26T00:01:00Z'));
  await store.save(screenReport('screen-session', '2026-10-26T00:02:00Z', true));
  const path = join(directory, 'last-screen-usage.json');
  const retained = await readFile(path, 'utf8');
  assert.equal((await store.info()).kind, 'screen-media');
  await store.save(screenReport('trimmed-window', '2026-10-26T00:02:00Z', true));
  await store.save(savedReport('idle-no-screen'));
  assert.equal(await readFile(path, 'utf8'), retained);
  const reopened = createDiagnosticReportStore(directory);
  assert.equal((await reopened.info()).clientVersion, 'screen-session');
  assert.equal((await reopened.all()).reports.lastScreenUsage.samples[0].streams[0].sourceFps, 60);
  assert.equal((await reopened.info()).bytes, Buffer.byteLength(retained));
});

test('后续画面使用结束替换固定窗口，清理不留下副本或删除手动导出', async context => {
  const { directory, store } = await fixture(context);
  await store.save(screenReport('first', '2026-10-26T00:01:00Z', true));
  await store.save(screenReport('second', '2026-10-26T00:03:00Z'));
  assert.equal((await store.info()).clientVersion, 'first');
  await store.save(screenReport('second', '2026-10-26T00:04:00Z', true));
  assert.equal((await store.info()).clientVersion, 'second');
  await writeFile(join(directory, 'manual-export.json'), 'keep');
  await store.clear();
  assert.equal(await createDiagnosticReportStore(directory).info(), null);
  await assert.rejects(readFile(join(directory, 'last-screen-usage.json')), { code: 'ENOENT' });
  assert.equal(await readFile(join(directory, 'manual-export.json'), 'utf8'), 'keep');
});

test('画面尚在运行时异常退出，下一启动的空闲快照先保留旧使用证据', async context => {
  const { directory, store } = await fixture(context);
  await store.save(screenReport('interrupted', '2026-10-26T00:05:00Z'));
  const reopened = createDiagnosticReportStore(directory);
  await reopened.save(savedReport('new-idle-run'));
  await reopened.save(savedReport('new-idle-run-later'));
  const afterAnotherExit = createDiagnosticReportStore(directory);
  assert.equal((await afterAnotherExit.info()).clientVersion, 'interrupted');
  assert.equal((await afterAnotherExit.info()).kind, 'screen-media');
});

test('重新打开只读设置不覆盖上次使用，本次连续快照只轮转一次', async (context) => {
  const { directory, store } = await fixture(context);
  const first = { ...savedReport('first'), notes: '测试字节大小' };
  assert.equal(await store.save(first), Buffer.byteLength(JSON.stringify(first)));
  const reopened = createDiagnosticReportStore(directory);
  assert.equal((await reopened.info()).clientVersion, 'first');
  assert.equal((await reopened.info()).bytes, Buffer.byteLength(JSON.stringify(first)));
  assert.equal((await createDiagnosticReportStore(directory).info()).clientVersion, 'first');
  await reopened.save(savedReport('second'));
  await reopened.save(savedReport('second-latest'));
  assert.equal((await reopened.info()).clientVersion, 'first');
  const afterExit = createDiagnosticReportStore(directory);
  assert.equal((await afterExit.info()).clientVersion, 'second-latest');
  assert.deepEqual((await afterExit.all()).reports.current.events, [{ stage: 'screenVideoPublished' }]);
});

test('中断写入不读取半份文件，主文件缺失时仍保留上一份有效报告', async (context) => {
  const { directory, store } = await fixture(context);
  await store.save(savedReport('retained'));
  await rename(join(directory, 'current.json'), join(directory, 'previous.json'));
  await writeFile(join(directory, 'current.pending'), '{incomplete');
  const reopened = createDiagnosticReportStore(directory);
  assert.equal((await reopened.info()).clientVersion, 'retained');
  await reopened.save(savedReport('new'));
  assert.equal((await reopened.info()).clientVersion, 'retained');
});

test('无效或过大报告不覆盖文件，损坏旧文件明确失败而不覆盖有效历史', async (context) => {
  const { directory, store } = await fixture(context);
  await store.save(savedReport('retained'));
  assert.throws(() => store.save({}), /无效/);
  assert.throws(() => store.save({ ...savedReport('large'), events: ['测'.repeat(3 * 1024 * 1024)] }), /过大/);
  assert.throws(() => store.save({ ...savedReport('bad'), schemaVersion: 8 }), /无效/);
  const reopened = createDiagnosticReportStore(directory);
  await reopened.save(savedReport('current'));
  await writeFile(join(directory, 'current.json'), '{broken');
  const afterCorruption = createDiagnosticReportStore(directory);
  await assert.rejects(afterCorruption.info(), /无法读取/);
  await assert.rejects(afterCorruption.save(savedReport('replacement')), /无法读取/);
  assert.equal(JSON.parse(await readFile(join(directory, 'previous.json'), 'utf8')).runtime.clientVersion, 'retained');
});

test('清除排在在途保存之后，不会被旧写入恢复，清除后可重新记录', async (context) => {
  const { directory, store } = await fixture(context);
  await writeFile(join(directory, 'user-export.json'), 'manual report');
  const saving = store.save(savedReport('old'));
  const clearing = store.clear();
  await Promise.all([saving, clearing]);
  assert.equal(await createDiagnosticReportStore(directory).info(), null);
  assert.equal(await readFile(join(directory, 'user-export.json'), 'utf8'), 'manual report');
  await store.save(savedReport('fresh'));
  assert.equal(await store.info(), null);
  assert.equal((await createDiagnosticReportStore(directory).info()).clientVersion, 'fresh');
});

test('大小快照交替保存时共用历史轮换、事件过滤和退出等待；清理排在工作线程之后', async t => {
  const { directory, store } = await fixture(t);
  await store.save(savedReport('previous-session'));
  const reopened = createDiagnosticReportStore(directory);
  const data = screenReport('large', '2026-10-26T00:05:00Z', true);
  data.samples[0].padding = 'x'.repeat(600 * 1024);
  data.notes = 'private feedback';
  const text = JSON.stringify(data);
  const context = { logPath: join(directory, 'events.log'), startedAt: Date.parse(data.startedAt),
    endedAt: Date.parse(data.endedAt), environment: { platform: 'win32' }, persistence: { savedAt: data.endedAt } };
  await writeFile(context.logPath, [
    JSON.stringify({ time: data.startedAt, stage: 'screenVideoPublished', message: 'private-path' }),
    JSON.stringify({ time: '2026-10-27T00:00:00Z', stage: 'outside' }),
  ].join('\n'));
  const saving = reopened.checkpoint(text, context);
  await reopened.flush();
  assert.equal(await saving, Buffer.byteLength(await readFile(join(directory, 'current.json'), 'utf8')));
  await reopened.checkpoint(report('small'), context);
  const { reports } = await reopened.all();
  assert.equal(reports.previous.runtime.clientVersion, 'previous-session');
  assert.equal(reports.current.runtime.clientVersion, 'small');
  assert.deepEqual(reports.lastScreenUsage.samples, data.samples);
  assert.equal(reports.lastScreenUsage.notes, '');
  assert.deepEqual(reports.lastScreenUsage.events.map(event => event.stage), ['screenVideoPublished']);
  assert.ok(!JSON.stringify(reports.lastScreenUsage.events).includes('private-path'));
  assert.deepEqual(reports.lastScreenUsage.environment, context.environment);
  await mkdir(join(directory, 'current.pending'));
  await assert.rejects(reopened.checkpoint(text, context), error => ['EISDIR', 'EPERM', 'EACCES'].includes(error.code));
  assert.equal((await reopened.all()).reports.current.runtime.clientVersion, 'small');
  await rm(join(directory, 'current.pending'), { recursive: true });
  await Promise.all([reopened.checkpoint(text, context), reopened.clear()]);
  assert.deepEqual((await reopened.all()).reports, {});
});

function ipcFixture() {
  const source = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const start = source.indexOf("ipcMain.handle('diagnostics:checkpoint'");
  const end = source.indexOf("ipcMain.handle('presence:system-idle-state'", start);
  const handlers = new Map();
  const saved = [], writes = [], exportDirectories = [], dialogOptions = [], failures = [];
  let cleared = 0;
  const state = { closing: false, allowQuitAfterMediaHelper: false, diagnosticExportPending: false,
    diagnosticReportsGeneration: 0, diagnosticStartedAt: Date.parse('2026-10-26T00:00:00Z'),
    saveDirectories: { exportDirectory: async () => resolve('/private', 'exports') },
    gzipReport: require('node:util').promisify(require('node:zlib').gzip),
    backend: { origin: 'https://one.test' }, diagnosticScope, withoutMemberDetails,
    trustedSender: event => event.trusted, parseDiagnosticReport, validateReportText, compactSavedSamples, hasScreenActivity,
    writeMediaDiagnostic: Object.assign(async entry => failures.push(entry), { flush: async () => {} }),
    measureMainSync: (_stage, read) => read(),
    Date, JSON, Error, resolve, mainWindow: {}, sessionRevision: 1, AbortController, diagnosticFileTask: undefined,
    diagnosticCopies: { async submit(json, check) { check(); const path = '/managed/report.json'; await state.writeFile(path, json); return path; } },
    process: { platform: 'win32', arch: 'x64', versions: { electron: 'current-electron' } }, osRelease: () => 'current-os',
    app: { getPath: () => '/private', getVersion: () => 'current-version', getGPUFeatureStatus: () => ({}) },
    readDiagnosticEvents: async () => [{ stage: 'current-start' }],
    savedDiagnosticReports: { async checkpoint(text, context) {
      const report = await prepareCheckpoint(text, { ...context, logPath: join(__dirname, 'nonexistent-fixture.log') });
      saved.push(report); return Buffer.byteLength(JSON.stringify(report));
    }, info: async () => null,
      all: async () => ({ reports: { previous: { ...JSON.parse(report('old-version')), environment: { appVersion: 'old-version' },
        events: [{ stage: 'old-start' }] } }, unavailable: [] }), clear: async () => { cleared++; } },
    mkdir: async directory => exportDirectories.push(directory),
    dialog: { showSaveDialog: async (_window, options) => {
      dialogOptions.push(options); return { canceled: false, filePath: '/selected/report.json' };
    } },
    writeFile: async (path, text) => writes.push({ path, report: JSON.parse(text) }),
    ipcMain: { on: (name, callback) => handlers.set(name, callback), handle: (name, callback) => handlers.set(name, callback) },
  };
  runInNewContext(source.slice(start, end), state);
  return { state, handlers, saved, writes, exportDirectories, dialogOptions, failures, cleared: () => cleared };
}

test('手动上传才附带成员，历史快照按服务器和账号隔离，本机副本和合并导出均移除身份', async () => {
  const f = ipcFixture();
  const recordedBy = '11111111-1111-1111-1111-111111111111';
  const userId = '22222222-2222-2222-2222-222222222222';
  const members = { 'member-1': { userId, nickname: '测试队友' } };
  const idle = { ...savedReport('now'), schemaVersion: 15, recordedBy, samples: [] };
  const active = { ...idle, members, samples: [{ audio: [{ member: 'member-1' }] }] };
  const run = (name, input) => f.handlers.get('diagnostics:' + name)({ trusted: true }, JSON.stringify(input));
  const upload = async input => JSON.parse(require('node:zlib').gunzipSync((await run('prepare-upload', input)).gzip));
  await run('checkpoint', active);
  assert.deepEqual(f.saved[0].members, members);
  assert.equal(f.saved[0].recordedBy, undefined);
  f.state.savedDiagnosticReports.all = async () => ({ reports: { previous: f.saved[0] }, unavailable: [] });
  for (const input of [active, idle]) {
    const body = await upload(input);
    assert.deepEqual(body.members, members);
    assert.equal(body.memberScope, undefined);
    assert.equal(body.recordedBy, undefined);
  }
  assert.deepEqual((await upload({ ...idle, recordedBy: userId })).samples, []);
  f.state.backend.origin = 'https://two.test';
  assert.deepEqual((await upload(idle)).samples, []);
  await run('export', active);
  assert.equal(f.writes.at(-1).report.savedReports.previous.samples.length, 1);
  assert.doesNotMatch(JSON.stringify(f.writes), /测试队友|22222222|11111111|memberScope|recordedBy|"members"/);
});

test('没有身份信息时主动上传与本机副本内容相同，无需选择位置', async () => {
  const f = ipcFixture();
  const result = await f.handlers.get('diagnostics:prepare-upload')({ trusted: true }, report('new-version', 15));
  const body = JSON.parse(require('node:zlib').gunzipSync(result.gzip));
  assert.equal(body.kind, 'lycansync-diagnostics');
  assert.equal(body.savedReports, undefined);
  assert.equal(body.events[0].stage, 'current-start');
  assert.equal(f.writes.length, 1);
  assert.equal(result.filePath, f.writes[0].path);
  assert.deepEqual(f.writes[0].report, body);
  assert.equal(f.dialogOptions.length, 0);
});

test('刚重开没有通话样本时，主动上传最近可排障报告并使用新填写的说明', async () => {
  const f = ipcFixture();
  const previous = { ...savedReport('previous'), notes: 'old note', events: [{ stage: 'previous-session' }],
    samples: [{ audio: [{ packetsLost: 4 }] }] };
  f.state.savedDiagnosticReports.all = async () => ({ reports: { previous }, unavailable: [] });
  const result = await f.handlers.get('diagnostics:prepare-upload')({ trusted: true },
    JSON.stringify({ ...savedReport('new'), schemaVersion: 15, notes: 'new note', samples: [] }));
  const body = JSON.parse(require('node:zlib').gunzipSync(result.gzip));
  assert.deepEqual(body, { ...previous, notes: 'new note' });
  assert.deepEqual(body, f.writes[0].report);
});

test('后台停收的轨道占满滚动窗口后，主动上传仍能取得最近的观看现场', async context => {
  const { store } = await fixture(context);
  const time = '2026-10-26T00:05:00Z';
  const watching = { time, streams: [{ direction: '接收', subscription: { enabled: false }, viewing: { visibleViews: 1 } }] };
  const paused = { time: '2026-10-26T00:05:02Z', pageVisible: false,
    streams: [{ direction: '接收', subscription: { enabled: false }, viewing: { visibleViews: 0 } }] };
  await store.save({ ...savedReport('watching'), endedAt: paused.time, samples: [watching, paused] });
  const background = { ...savedReport('background'), endedAt: '2026-10-26T00:35:02Z',
    samples: Array.from({ length: 900 }, (_, index) => ({ ...paused,
      time: new Date(Date.parse(paused.time) + index * 2000).toISOString() })) };
  await store.save(background);
  const f = ipcFixture();
  f.state.savedDiagnosticReports = store;
  const upload = async entry => {
    const result = await f.handlers.get('diagnostics:prepare-upload')({ trusted: true }, JSON.stringify({ ...entry, schemaVersion: 15 }));
    return JSON.parse(require('node:zlib').gunzipSync(result.gzip));
  };
  const body = await upload({ ...background, notes: '刚才看画面时一直等待' });
  assert.equal(body.persistence?.lastScreenActivityAt, new Date(time).toISOString());
  assert.deepEqual(body.samples, [watching, paused]);
  assert.equal(body.notes, '刚才看画面时一直等待');
  assert.deepEqual(body, f.writes[0].report);
  assert.equal(body.savedReports, undefined);
  const marker = { time: background.endedAt, category: 'no-audio', recording: true };
  const marked = await upload({ ...background, problemMarkers: [marker] });
  assert.deepEqual(marked.problemMarkers, [marker]);
  const voice = await upload({ ...background, samples: [{ ...paused, audio: [{ packetsLost: 4 }] }] });
  assert.deepEqual(voice.samples[0].audio, [{ packetsLost: 4 }]);
});

test('合并导出可逐条还原重叠窗口和旧版快照，同一时刻不同内容分别保留', async () => {
  const f = ipcFixture();
  const first = { time: '2026-10-26T00:00:01Z', audio: [{ packetsLost: 4 }] };
  const second = { time: '2026-10-26T00:00:03Z', audio: [] };
  const changed = { ...first, audio: [{ packetsLost: null }] };
  const top = { ...savedReport('new'), schemaVersion: 15, samples: [second] };
  const reports = { current: { ...savedReport('new'), samples: [first, second] },
    previous: { ...savedReport('old'), samples: [changed, second] },
    lastScreenUsage: { ...savedReport('old'), samples: [changed, first, second], persistence: { retainedScreenUsage: true } } };
  f.state.savedDiagnosticReports.all = async () => ({ reports, unavailable: [] });
  const result = await f.handlers.get('diagnostics:export')({ trusted: true }, JSON.stringify(top));
  assert.equal(result.saved, true);
  const bundle = f.writes[0].report;
  assert.deepEqual(bundle.savedReports.previous.samples[0], changed);
  assert.deepEqual(bundle.savedReports.lastScreenUsage.samples, [
    { $ref: '#/savedReports/previous/samples/0' }, { $ref: '#/savedReports/current/samples/0' }, { $ref: '#/samples/0' }]);
  for (const [key, saved] of Object.entries(bundle.savedReports)) {
    const samples = saved.samples.map(sample => sample.$ref
      ? sample.$ref.slice(2).split('/').reduce((value, field) => value[field], bundle) : sample);
    assert.deepEqual({ ...saved, samples }, reports[key]);
  }
});

test('本地副本无法写入时仍能上传，并明确返回保存结果', async () => {
  const f = ipcFixture();
  f.state.writeFile = async () => { throw new Error('disk full'); };
  const result = await f.handlers.get('diagnostics:prepare-upload')({ trusted: true }, report('current', 15));
  assert.equal(result.filePath, null);
  assert.equal(JSON.parse(require('node:zlib').gunzipSync(result.gzip)).kind, 'lycansync-diagnostics');
});

test('空收件箱不创建回执目录，最后一份远端报告过期后只移除对应回执', async t => {
  const { directory } = await fixture(t);
  const { readdir } = require('node:fs/promises');
  const copies = createDiagnosticCopies(directory);
  const receipts = join(directory, 'diagnostics', 'receipts');
  let folder;
  const receive = entries => copies.receive({
    server: 'https://example.test', userId: '217e00df-f909-4cde-a9a8-dcd2a44ab151', entries,
    openFolder: path => { folder = path; }, ensureCurrent() {}, signal: new AbortController().signal,
    download: async () => new Response('{}'),
  });
  await receive([]);
  assert.deepEqual(await readdir(folder), []);
  await assert.rejects(readdir(receipts), { code: 'ENOENT' });
  const entry = { id: '30122072-cabb-4be1-89ab-a49351c83457', userId: '640d8632-a8af-44dc-ad96-15418a6b2f51',
    uploadedAt: new Date().toISOString(), byteSize: 2 };
  assert.equal((await receive([entry])).receivedCount, 1);
  assert.equal((await readdir(receipts)).length, 1);
  await writeFile(join(receipts, 'other.json'), 'keep');
  await receive([]);
  assert.deepEqual(await readdir(receipts), ['other.json']);
  assert.equal((await readdir(folder)).length, 1);
});

test('收件按账号隔离，校验权限，删除后不重新下载，并可重试半截文件', async t => {
  const { directory } = await fixture(t);
  const f = ipcFixture();
  const id = '30122072-cabb-4be1-89ab-a49351c83457';
  const owner = '217e00df-f909-4cde-a9a8-dcd2a44ab151';
  const json = report('fixture');
  const entry = { id, userId: '640d8632-a8af-44dc-ad96-15418a6b2f51', nickname: '朋友:测试',
    uploadedAt: new Date().toISOString(), byteSize: Buffer.byteLength(json) };
  let downloads = 0, folder, short = true, allowed = true;
  const copies = createDiagnosticCopies(directory);
  Object.assign(f.state, { APP_ORIGIN: 'lycan://app', AbortSignal, Request, diagnosticCopies: copies,
    backend: { origin: 'https://example.test' }, shell: { async openPath(path) { folder = path; return ''; } },
    serveApplication: async request => {
      if (!allowed) return new Response(null, { status: 403 });
      if (request.url.endsWith('/session')) return Response.json({ id: owner, administrator: true });
      if (request.url.endsWith('/reports')) return Response.json([entry, { ...entry, userId: owner, id: owner }]);
      assert.ok(request.url.endsWith('/' + id)); downloads++;
      return new Response(short ? '{' : json);
    },
  });
  const open = () => f.handlers.get('diagnostics:open-inbox')({ trusted: true });
  const { readdir, unlink } = require('node:fs/promises');
  await assert.rejects(open(), /完整下载/);
  assert.deepEqual(await readdir(folder), []);
  await assert.rejects(readdir(join(directory, 'diagnostics', 'receipts')), { code: 'ENOENT' });
  short = false;
  assert.equal((await open()).receivedCount, 1);
  const [reportFile] = await readdir(folder);
  assert.match(reportFile, /朋友_测试/);
  assert.equal(await readFile(join(folder, reportFile), 'utf8'), json);
  await unlink(join(folder, reportFile));
  assert.equal((await open()).receivedCount, 0);
  assert.deepEqual(await readdir(folder), []);
  assert.equal(downloads, 2);
  allowed = false;
  await assert.rejects(open(), /服主权限/);
  await assert.rejects(f.handlers.get('diagnostics:open-inbox')({ trusted: false }), /不能打开/);
});

test('远端响应暂停时，本地提交副本仍能完成', async t => {
  const { directory } = await fixture(t);
  const copies = createDiagnosticCopies(directory);
  const controller = new AbortController();
  const { signal } = controller;
  const downloading = Promise.withResolvers();
  const intake = copies.receive({
    server: 'https://example.test', userId: '217e00df-f909-4cde-a9a8-dcd2a44ab151',
    entries: [{ id: '30122072-cabb-4be1-89ab-a49351c83457', userId: '640d8632-a8af-44dc-ad96-15418a6b2f51',
      uploadedAt: new Date().toISOString(), byteSize: 2 }],
    signal, ensureCurrent: () => signal.throwIfAborted(), async openFolder() {},
    async download() {
      downloading.resolve();
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  });
  const aborted = assert.rejects(intake, { name: 'AbortError' });
  await downloading.promise;
  const local = copies.submit('{}', () => {});
  let timer;
  try {
    const file = await Promise.race([local, new Promise(resolve => { timer = setTimeout(resolve, 1000); })]);
    assert.ok(file, '远端报告仍在下载时，本地文件就应保存完成');
    assert.equal(await readFile(file, 'utf8'), '{}');
  } finally {
    clearTimeout(timer);
    controller.abort();
    await Promise.all([aborted, local]);
  }
});

test('收件响应体下载期间新增的本地副本会计入发布容量', { timeout: 5_000 }, async t => {
  const { directory } = await fixture(t);
  const { readdir, stat, truncate } = require('node:fs/promises');
  const copies = createDiagnosticCopies(directory);
  const existing = await copies.submit('{}', () => {});
  await truncate(existing, 128 * 1024 * 1024 - 2);
  const reading = Promise.withResolvers();
  let folder;
  let body;
  const intake = copies.receive({
    server: 'https://example.test', userId: '217e00df-f909-4cde-a9a8-dcd2a44ab151',
    entries: [{ id: '30122072-cabb-4be1-89ab-a49351c83457', userId: '640d8632-a8af-44dc-ad96-15418a6b2f51',
      uploadedAt: new Date(Date.now() - 60_000).toISOString(), byteSize: 2 }],
    signal: new AbortController().signal, ensureCurrent() {}, async openFolder(path) { folder = path; },
    async download() {
      return new Response(new ReadableStream({
        pull(controller) {
          body = controller;
          reading.resolve();
        },
      }, { highWaterMark: 0 }));
    },
  });
  await reading.promise;
  let saved;
  try {
    saved = await copies.submit('{}', () => {});
    assert.equal(await readFile(saved, 'utf8'), '{}');
    assert.ok((await readdir(folder)).every(name => !name.endsWith('.json')));
  } finally {
    body.enqueue(new Uint8Array([123, 125]));
    body.close();
  }
  assert.deepEqual(await intake, { receivedCount: 0, capacityReached: true });
  assert.deepEqual(await readdir(folder), []);
  assert.equal((await stat(existing)).size + (await stat(saved)).size, 128 * 1024 * 1024);
});

test('自动副本按三天和合计容量清理，保护导出、未知文件和其他目录', async t => {
  const { directory } = await fixture(t);
  const copies = createDiagnosticCopies(directory);
  const { utimes, truncate, symlink } = require('node:fs/promises');
  const make = () => copies.submit('{}', () => {});
  const first = await make(), second = await make();
  await truncate(first, 70 * 1024 * 1024);
  await truncate(second, 70 * 1024 * 1024);
  const yesterday = new Date(Date.now() - 86400000);
  await utimes(first, yesterday, yesterday);
  await copies.clean(); await assert.rejects(readFile(first), { code: 'ENOENT' });
  const old = new Date(Date.now() - 4 * 86400000);
  await utimes(second, old, old);
  const managed = join(directory, 'diagnostics', 'submitted');
  const other = join(managed, 'keep.json'); await writeFile(other, 'keep'); await utimes(other, old, old);
  const exported = join(directory, 'exports'); await mkdir(exported, { recursive: true });
  const manual = join(exported, 'LycanSync-diagnostics-12345.json'); await writeFile(manual, 'manual'); await utimes(manual, old, old);
  const archive = join(exported, 'received'); await mkdir(archive);
  const userFolder = join(archive, '217e00df-f909-4cde-a9a8-dcd2a44ab151');
  await mkdir(userFolder);
  const misplaced = receivedReportPath(userFolder, '640d8632-a8af-44dc-ad96-15418a6b2f51');
  await writeFile(misplaced, 'keep'); await utimes(misplaced, old, old);
  const external = join(directory, 'external'); await mkdir(external);
  const outside = receivedReportPath(external, '640d8632-a8af-44dc-ad96-15418a6b2f51'); await writeFile(outside, 'outside'); await utimes(outside, old, old);
  await symlink(external, join(archive, '640d8632-a8af-44dc-ad96-15418a6b2f51'), process.platform === 'win32' ? 'junction' : 'dir');
  await copies.clean();
  await assert.rejects(readFile(second), { code: 'ENOENT' });
  assert.equal(await readFile(other, 'utf8'), 'keep'); assert.equal(await readFile(manual, 'utf8'), 'manual');
  assert.equal(await readFile(outside, 'utf8'), 'outside');
  assert.equal(await readFile(misplaced, 'utf8'), 'keep');
});

test('收件先清理过期副本，释放的空间足够时保留所有未过期报告', async t => {
  const { directory } = await fixture(t);
  const { readdir, stat, truncate, utimes } = require('node:fs/promises');
  const copies = createDiagnosticCopies(directory);
  const folder = join(directory, 'exports', 'received', 'inbox-0123456789abcdef0123456789abcdef');
  await mkdir(folder, { recursive: true });
  const day = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const names = [6, 5, 1].map((days, index) => {
    const stamp = new Date(now - days * day).toISOString().slice(0, 19).replace(/:/g, '-') + 'Z';
    return `LycanSync-diagnostics-${stamp}-成员-30122072-cabb-4be1-89ab-a49351c8345${index}.json`;
  });
  for (const [index, size] of [50, 40, 50].entries()) {
    const path = join(folder, names[index]);
    await writeFile(path, '{}');
    await truncate(path, size * 1024 * 1024);
  }
  const expired = new Date(now - 4 * day);
  await utimes(join(folder, names[1]), expired, expired);

  await copies.clean();

  assert.deepEqual((await readdir(folder)).sort(), [names[0], names[2]].sort());
  assert.equal((await stat(join(folder, names[0]))).size + (await stat(join(folder, names[2]))).size, 100 * 1024 * 1024);
});

test('收件跳过已消失报告，失去权限即停止，磁盘预算不足时不开始下载', async t => {
  const { directory } = await fixture(t);
  const copies = createDiagnosticCopies(directory);
  const userId = '217e00df-f909-4cde-a9a8-dcd2a44ab151';
  const entry = { userId: '640d8632-a8af-44dc-ad96-15418a6b2f51', uploadedAt: new Date().toISOString(), byteSize: 1024 };
  const entries = [1, 2, 3].map(index => ({ ...entry, id: `30122072-cabb-4be1-89ab-a49351c8345${index}` }));
  const downloaded = [];
  const options = {
    server: 'https://example.test', userId, entries, signal: new AbortController().signal, ensureCurrent() {}, async openFolder() {},
    async download(id) {
      downloaded.push(id);
      return new Response(null, { status: downloaded.length === 1 ? 404 : 403 });
    },
  };
  await assert.rejects(copies.receive(options), /补收已停止/);
  assert.deepEqual(downloaded, entries.slice(0, 2).map(entry => entry.id));
  const { truncate } = require('node:fs/promises');
  const full = await copies.submit('{}', () => {});
  await truncate(full, 128 * 1024 * 1024);
  const result = await copies.receive(options);
  assert.deepEqual(result, { receivedCount: 0, capacityReached: true });
  assert.equal(downloaded.length, 2);
});

test('收件满额时完整下载新报告再替换旧副本，补收旧报告不会挤掉新报告', async t => {
  const { directory } = await fixture(t);
  const { readdir, stat, truncate } = require('node:fs/promises');
  const copies = createDiagnosticCopies(directory);
  const now = Date.now();
  const entries = [120, 90, 60].map((minutes, index) => ({
    id: `30122072-cabb-4be1-89ab-a49351c8345${index}`,
    userId: '640d8632-a8af-44dc-ad96-15418a6b2f51',
    uploadedAt: new Date(now - minutes * 60000).toISOString(),
    byteSize: 2,
  }));
  const [old, backlog, latest] = entries;
  let folder, short = false;
  const downloadIds = [];
  const options = {
    server: 'https://example.test', userId: '217e00df-f909-4cde-a9a8-dcd2a44ab151',
    signal: new AbortController().signal, ensureCurrent() {}, async openFolder(path) { folder = path; },
    async download(id) { downloadIds.push(id); return new Response(short ? '{' : '{}'); },
  };
  await copies.receive({ ...options, entries: [old] });
  const [oldName] = await readdir(folder);
  const oldFile = join(folder, oldName);
  await truncate(oldFile, 88 * 1024 * 1024 + 1);
  const submitted = await copies.submit('{}', () => {});
  await truncate(submitted, 40 * 1024 * 1024 - 2);

  short = true;
  await assert.rejects(copies.receive({ ...options, entries: [latest, old] }), /完整下载/);
  assert.equal((await stat(oldFile)).size, 88 * 1024 * 1024 + 1);
  short = false;
  assert.deepEqual(await copies.receive({ ...options, entries: [latest, old] }), { receivedCount: 1, capacityReached: false });
  await assert.rejects(stat(oldFile), { code: 'ENOENT' });
  const [latestName] = await readdir(folder);
  assert.match(latestName, new RegExp(latest.id));

  await truncate(submitted, 128 * 1024 * 1024 - 2);
  assert.deepEqual(await copies.receive({ ...options, entries: [latest, backlog, old] }), { receivedCount: 0, capacityReached: true });
  assert.deepEqual(downloadIds, [old.id, latest.id, latest.id]);
  assert.equal(await readFile(join(folder, latestName), 'utf8'), '{}');
});

test('保存只接受可信页面且不落盘体验说明，上次导出不混入本次环境或事件', async () => {
  const { handlers, saved, writes, exportDirectories, dialogOptions } = ipcFixture();
  const checkpoint = handlers.get('diagnostics:checkpoint');
  await assert.rejects(checkpoint({ trusted: false }, report('test')), /不能保存/);
  await assert.rejects(checkpoint({ trusted: true }, '{}'), /无效/);
  const text = JSON.stringify({ ...savedReport('new-version'), schemaVersion: 15, notes: 'private feedback' });
  const bytes = await checkpoint({ trusted: true }, text);
  assert.equal(bytes, Buffer.byteLength(JSON.stringify(saved[0])));
  assert.equal(saved[0].notes, '');
  assert.equal(saved[0].environment.appVersion, 'current-version');
  const result = await handlers.get('diagnostics:export')({ trusted: true }, text);
  assert.equal(result.filePath, writes[0].path);
  assert.equal(writes[0].report.environment.appVersion, 'current-version');
  assert.deepEqual(writes[0].report.events, [{ stage: 'current-start' }]);
  assert.equal(writes[0].report.notes, 'private feedback');
  const prior = writes[0].report.savedReports.previous;
  assert.equal(prior.environment.appVersion, 'old-version');
  assert.deepEqual(prior.events, [{ stage: 'old-start' }]);
  assert.equal(exportDirectories[0], resolve('/private', 'exports'));
  assert.equal(dialogOptions.length, 0);
});

test('清除使尚在等待事件落盘的旧快照失效，清除后不会被迟到结果写回', async () => {
  const { state, handlers, saved, cleared } = ipcFixture();
  let finish;
  let entered;
  const reading = new Promise(resolveEntered => { entered = resolveEntered; });
  state.writeMediaDiagnostic.flush = () => new Promise(resolveEvents => { finish = resolveEvents; entered(); });
  const checkpoint = handlers.get('diagnostics:checkpoint')({ trusted: true }, report('old'));
  await reading;
  await handlers.get('diagnostics:clear-saved')({ trusted: true });
  finish([]);
  assert.equal(await checkpoint, null);
  assert.equal(cleared(), 1);
  assert.equal(saved.length, 0);
});

test('合并导出读取三种已保存的快照，单份损坏时保留其余内容', async context => {
  const { directory, store } = await fixture(context);
  await store.save(screenReport('screen', '2026-10-26T00:05:00Z', true));
  await createDiagnosticReportStore(directory).save(savedReport('second'));
  const { reports, unavailable } = await store.all();
  assert.deepEqual(unavailable, []);
  assert.equal(reports.current.runtime.clientVersion, 'second');
  assert.equal(reports.previous.runtime.clientVersion, 'screen');
  assert.equal(reports.lastScreenUsage.persistence.retainedScreenUsage, true);
  await writeFile(join(directory, 'current.json'), '{broken');
  const partial = await store.all();
  assert.deepEqual(partial.unavailable, ['current']);
  assert.deepEqual(Object.keys(partial.reports), ['previous', 'lastScreenUsage']);
});

test('自动保存失败明确拒绝并留下固定存储原因，不把磁盘错误伪报成功', async () => {
  const { state, handlers, failures } = ipcFixture();
  state.savedDiagnosticReports.checkpoint = async () => { throw Object.assign(new Error('private-path'), { code: 'ENOSPC' }); };
  await assert.rejects(handlers.get('diagnostics:checkpoint')({ trusted: true }, report('current')), /private-path/);
  assert.deepEqual(JSON.parse(JSON.stringify(failures)), [{ stage: 'diagnosticSnapshotFailed', storageError: 'ENOSPC' }]);
});


test('合并导出要求当前格式，仍可合并磁盘上的旧报告', async () => {
  const f = ipcFixture();
  const exportReport = f.handlers.get('diagnostics:export');
  for (const schemaVersion of [8, 9, 14, 16]) {
    await assert.rejects(exportReport({ trusted: true }, report('bad', schemaVersion)), /无效/);
  }
  assert.equal(f.writes.length, 0);
  await exportReport({ trusted: true }, report('current', 15));
  assert.equal(f.writes[0].report.schemaVersion, 15);
  assert.equal(f.writes[0].report.savedReports.previous.schemaVersion, 9);
});
