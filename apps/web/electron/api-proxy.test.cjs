const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

function proxyFixture(overrides = {}) {
  const main = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const policyStart = main.indexOf('const apiRoutePolicies =');
  const policyEnd = main.indexOf('app.setName(', policyStart);
  const serveStart = main.indexOf('async function serveApplication(');
  const serveEnd = main.indexOf('function configurePermissions(', serveStart);
  assert.ok(policyStart >= 0 && policyEnd > policyStart && serveStart >= 0 && serveEnd > serveStart);
  const forwarded = [];
  // 沿用主进程入口隔离测试：执行正式策略与代理函数，不启动客户端、读取真实会话或连接服务器。
  const context = {
    URL, Headers, Request, Response, Buffer, AbortSignal, performance, writeMediaDiagnostic() {},
    reportIdPattern: require('./diagnostic-reports.cjs').reportIdPattern,
    backend: new URL('https://example.test'),
    sessionToken: 'test-session',
    diagnosticFileTask: undefined, sessionRevision: 0, sessionLoginInProgress: false, sessionClearTask: undefined,
    accountCleanupPending: false,
    trustedUrl: (url) => url.startsWith('lycan://app/'),
    loadSession: async () => 'test-session',
    saveSession: async () => {},
    clearSession: async () => {},
    net: { fetch: async (url, options) => {
      forwarded.push({ url, options });
      return Response.json({ id: 'test-group' }, { status: 201 });
    } },
    session: { fromPartition: () => context.net },
    uploadChatFile: require('./chat-upload.cjs').uploadChatFile,
    ...overrides,
  };
  const serve = runInNewContext(`${main.slice(policyStart, policyEnd)}\n${main.slice(serveStart, serveEnd)}; serveApplication`, context);
  return { serve, forwarded, context };
}

test('只为群列表转发条件请求头和校验值，保留 304 的空正文', async () => {
  const { serve, context } = proxyFixture();
  const headers = { 'If-None-Match': '"groups"' };
  const tags = [];
  context.net.fetch = async (_url, options) => {
    tags.push(options.headers['If-None-Match']);
    return new Response(null, { status: 304, headers: { ETag: '"groups"' } });
  };
  const list = await serve(new Request('lycan://app/api/groups', { headers }));
  assert.equal(list.status, 304);
  assert.equal(list.headers.get('ETag'), '"groups"');
  assert.equal(list.body, null);
  const detail = await serve(new Request('lycan://app/api/groups/c2b79fe1-4b3e-4655-ac6b-484cbd7f79a1', { headers }));
  assert.equal(detail.headers.get('ETag'), null);
  assert.deepEqual(tags, ['"groups"', undefined]);
});

test('0.9 管理和邀请接口按实际方法转发，保留本服会话及响应', async () => {
  const { serve, forwarded } = proxyFixture();
  const id = 'c2b79fe1-4b3e-4655-ac6b-484cbd7f79a1';
  const linkId = '644d8203-6174-4e67-b156-51ce18b2a250';
  const server = '/api/auth/server-management';
  const group = `/api/groups/${id}`;
  const routes = [
    ['GET', `${server}/creation`], ['PUT', `${server}/creation`],
    ['GET', `${server}/invitations`], ['PUT', `${server}/invitations`],
    ['GET', `${server}/groups?offset=20`], ['GET', `${server}/members?search=member`],
    ['GET', `${server}/events/${id}`],
    ['PUT', `${server}/groups/${id}/suspension`], ['DELETE', `${server}/groups/${id}/suspension`],
    ['GET', `${server}/overview`], ['GET', `${server}/history?offset=30`],
    ['PUT', '/api/auth/appeal'], ['PUT', `${server}/groups/${id}/handover`],
    ['PUT', `${server}/members/${id}/restriction`], ['DELETE', `${server}/members/${id}/restriction`],
    ['GET', '/api/groups/creation'], ['PUT', `${server}/members/${id}/group-slots`],
    ['DELETE', `${server}/groups/${id}`], ['PUT', `${server}/members/${id}/ban`], ['DELETE', `${server}/members/${id}/ban`],
    ['GET', `/api/auth/access/links/${linkId}/details`],
    ['GET', '/api/auth/access/recovery-members?search=&offset=0&limit=100'],
    ['GET', `/api/auth/access/links/invite/${linkId}/status`],
    ['PUT', `${group}/member-profile-editing`], ['PUT', `${group}/member-invitations`],
    ['GET', `${group}/account-invitations?offset=20`], ['POST', `${group}/account-invitations`],
    ['GET', `${group}/account-invitations/${linkId}/url`], ['DELETE', `${group}/account-invitations/${linkId}`],
  ];
  for (const [method, path] of routes) {
    const dissolution = method === 'DELETE' && path === `${server}/groups/${id}`;
    const body = dissolution ? JSON.stringify({ confirmation: '群名' }) : undefined;
    const response = await serve(new Request('lycan://app' + path, { method, body }));
    assert.equal(response.status, 201, `${method} ${path}`);
    const request = forwarded.at(-1);
    assert.equal(request.url, 'https://example.test' + path);
    assert.equal(request.options.method, method);
    assert.equal(request.options.headers.Authorization, 'Bearer test-session');
    if (dissolution) assert.equal(request.options.body.toString(), body);
  }
  assert.equal(forwarded.length, routes.length);
});

test('管理和邀请代理仍拒绝未声明的路径、方法及会话', async () => {
  const { serve, forwarded } = proxyFixture();
  const id = 'c2b79fe1-4b3e-4655-ac6b-484cbd7f79a1';
  const requests = [
    ['POST', '/api/auth/server-management/creation'],
    ['DELETE', `/api/auth/server-management/members/${id}/group-slots`],
    ['GET', '/api/auth/server-management/unlisted'],
    ['PUT', '/api/auth/server-management/groups/not-an-id/suspension'],
    ['DELETE', `/api/auth/access/links/${id}/details`],
    ['POST', '/api/auth/access/recovery-members'],
    ['POST', `/api/auth/access/links/invite/${id}/status`],
    ['GET', '/api/auth/access/links/invite/not-an-id/status'],
    ['POST', `/api/groups/${id}/member-invitations`], ['POST', `/api/groups/${id}/member-profile-editing`],
    ['DELETE', `/api/groups/${id}/account-invitations/policy`],
  ];
  for (const [method, path] of requests) {
    assert.equal((await serve(new Request('lycan://app' + path, { method }))).status, 404);
  }
  const anonymous = proxyFixture({ loadSession: async () => null, net: { fetch: async (_url, options) => {
    assert.equal(options.headers.Authorization, undefined);
    return Response.json({ detail: '请先登录' }, { status: 401 });
  } } });
  assert.equal((await anonymous.serve(new Request('lycan://app/api/auth/server-management/creation'))).status, 401);
  assert.equal(forwarded.length, 0);
});

test('QQ 解绑仅转发绑定版本及当前会话，不清除本机凭据', async () => {
  let localClears = 0;
  const { serve, forwarded } = proxyFixture({ clearSession: async () => { localClears++; } });
  const payload = { revision: '6736f580-4579-11ee-be56-0242ac120002' };
  const result = await serve(new Request('lycan://app/api/auth/qq/binding', {
    method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  }));
  assert.equal(result.status, 201);
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].url, 'https://example.test/api/auth/qq/binding');
  assert.equal(forwarded[0].options.method, 'DELETE');
  assert.equal(forwarded[0].options.headers.Authorization, 'Bearer test-session');
  assert.deepEqual(JSON.parse(forwarded[0].options.body.toString()), payload);
  assert.equal(localClears, 0);
});

test('日志列表透过代理保留权限错误，读取元数据时不访问本地副本', async () => {
  let status = 403;
  let lookups = 0;
  const { serve } = proxyFixture({
    resolve, app: { getPath: () => '/local' },
    net: { fetch: async () => Response.json(status === 200 ? [{ id: 'first' }] : {}, { status }) },
    diagnosticCopies: { locate: async () => { lookups++; return '/local/verified'; } },
  });
  const request = () => serve(new Request('lycan://app/api/diagnostics/reports'));
  assert.equal((await request()).status, 403);
  assert.equal(lookups, 0);
  status = 200;
  const result = await request();
  assert.deepEqual(await result.json(), [{ id: 'first' }]);
  assert.equal(lookups, 0);
});

test('语音凭证分开记录本地准备、响应头往返和同一响应的服务端计时', async () => {
  const entries = [];
  let now = 0;
  const { serve, context } = proxyFixture({
    performance: { now: () => now }, writeMediaDiagnostic: entry => entries.push({ ...entry }),
    loadSession: async () => { now += 12; return 'private-session'; },
    net: { fetch: async () => {
      now += 160;
      return Response.json({ token: 'private-token' }, { headers: { 'Server-Timing': 'auth;dur=32, rtc;dur=45' } });
    } },
  });
  const request = () => new Request('lycan://app/api/rtc/token', { method: 'POST', body: '{}' });
  const response = await serve(request());
  assert.equal((await response.json()).token, 'private-token');
  assert.deepEqual(entries[0], { stage: 'voiceTokenRequest', durationMs: 172, prepareMs: 12,
    upstreamHeadersMs: 160, serverAuthMs: 32, serverIssueMs: 45, httpStatus: 200, outcome: 'response' });
  context.net.fetch = async () => Response.json({}, { status: 200, headers: { 'Server-Timing': 'rtc;dur=2' } });
  await serve(request());
  assert.equal(entries[1].serverIssueMs, 2);
  assert.equal(Object.hasOwn(entries[1], 'serverAuthMs'), false);
  context.net.fetch = async () => { now += 70; throw Error('private connection details'); };
  await serve(request());
  assert.deepEqual(entries[2], { stage: 'voiceTokenRequest', durationMs: 82, prepareMs: 12, upstreamHeadersMs: 70, outcome: 'networkError' });
});

test('原件下载阻塞期间，状态、消息和文件列表走普通会话，取消只影响对应下载', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const group = 'lycan://app/api/groups/' + id;
  const file = group + '/files/' + id;
  const requests = [];
  const { serve, forwarded } = proxyFixture({ session: { fromPartition(name, config) {
    assert.equal(name, 'chat-downloads');
    assert.equal(config.cache, false);
    return { fetch(url, options) {
      requests.push({ url, options });
      if (url.endsWith('/files/' + id)) return new Promise((_, reject) =>
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
      return new Response(null, { status: 200 });
    } };
  } } });
  const controller = new AbortController();
  const pending = serve(new Request(file, { signal: controller.signal }));
  await new Promise(resolve => setImmediate(resolve));
  try {
    assert.equal(requests.length, 1);
    assert.equal(requests[0].options.headers.Authorization, 'Bearer test-session');
    assert.equal(requests[0].options.credentials, 'omit');
    for (const suffix of ['/presences', '/presence-changes', '/messages', '/files', '/files/' + id + '/preview']) {
      assert.equal((await serve(new Request(group + suffix))).status, 201);
    }
    for (const suffix of ['/media', '/preview/media', '/thumbnail']) {
      assert.equal((await serve(new Request(file + suffix, { method: 'HEAD' }))).status, 200);
    }
    assert.equal(forwarded.length, 5);
    assert.equal(requests.length, 4);
  } finally { controller.abort(); }
  assert.equal((await pending).status, 502);
  assert.equal(requests[0].options.signal.aborted, true);
  assert.ok(forwarded.every(request => !request.options.signal.aborted));
  assert.equal((await serve(new Request(group + '/presences'))).status, 201);
});

test('图片读取、后台传输与普通消息各用自己的连接，保留原超时和认证', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const group = '/api/groups/' + id;
  const reports = '/api/diagnostics/reports';
  const calls = [];
  const timeouts = [];
  const channel = name => ({ fetch(url, options) {
    calls.push({ name, options });
    return Response.json({});
  } });
  const { serve } = proxyFixture({
    net: channel('core'),
    uploadChatFile: (_net, transport, url, options) => transport.fetch(url, options),
    session: { fromPartition(name, config) {
      assert.equal(config.cache, false);
      return channel(name);
    } },
    AbortSignal: { any: AbortSignal.any.bind(AbortSignal), timeout(ms) {
      timeouts.push(ms);
      return AbortSignal.timeout(ms);
    } },
  });
  const image = { 'X-Chat-Image': '1' };
  for (const [method, path, expected, timeout, headers] of [
    ['GET', group + '/attachments/' + id, 'chat-downloads', 15000],
    ['GET', group + '/attachments/' + id + '/thumbnail', 'chat-downloads', 15000],
    ['POST', group + '/messages/' + id + '/edit', 'background-transfers', 15000, image],
    ['POST', group + '/messages', 'background-transfers', 15000, image],
    ['POST', group + '/files', 'background-transfers', undefined],
    ['POST', reports, 'background-transfers', 1800000],
    ['POST', reports + '/automatic', 'background-transfers', 1800000],
    ['POST', reports + '/share-failure', 'background-transfers', 1800000],
    ['GET', reports + '/' + id, 'background-transfers', 1800000],
    ['GET', reports, 'core', 15000],
    ['POST', reports + '/request', 'core', 15000],
    ['POST', group + '/messages', 'core', 15000],
    ['POST', group + '/files/transfers/' + id, 'core', 15000],
    ['POST', '/api/rtc/token', 'core', 15000, image],
    ['GET', group + '/presences', 'core', 15000],
    ['GET', group + '/messages?wait=true', 'core', 52000],
  ]) {
    const result = await serve(new Request('lycan://app' + path, { method, headers, body: method === 'POST' ? '{}' : undefined }));
    assert.equal(result.status, 200, path);
    const { name, options } = calls.at(-1);
    assert.equal(name, expected, path);
    assert.equal(timeouts.pop(), timeout, path);
    assert.equal(options.headers.Authorization, 'Bearer test-session');
    assert.equal(options.credentials, 'omit');
    assert.equal(new Headers(options.headers).has('X-Chat-Image'), false);
  }
});

test('只有主窗口可调整文件流量，原件分段由保存入口指定，普通请求不能借用', async t => {
  const main = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const { updateFileTraffic, fetchFileDownload } = require('./chat-pacing.mjs');
  t.after(() => updateFileTraffic('off'));
  let update;
  runInNewContext(main.slice(main.indexOf("ipcMain.on('chat:file-traffic'"), main.indexOf("ipcMain.on('chat:cancel-download'")), {
    ipcMain: { on(_channel, handler) { update = handler; } }, trustedSender: event => event.trusted, updateFileTraffic,
  });
  const id = '11111111-1111-4111-8111-111111111111';
  const url = 'lycan://app/api/groups/' + id + '/files/' + id;
  const ranges = [];
  const { serve } = proxyFixture({ net: { fetch(_url, { headers }) {
    ranges.push(headers.Range);
    return new Response(new Uint8Array(65536));
  } } });
  const signal = new AbortController().signal;
  const read = () => fetchFileDownload(65536, signal, range =>
    serve(new Request(url, { signal, headers: range ? { Range: range } : {} }), true));
  update({ trusted: false }, 'poor');
  await read();
  update({ trusted: true }, 'poor');
  update({ trusted: true }, 'invalid');
  await read();
  await serve(new Request(url, { headers: { Range: 'bytes=0-9' } }));
  update({ trusted: true }, 'off');
  await read();
  assert.deepEqual(ranges, [undefined, 'bytes=0-32767', undefined, undefined]);
});

test('原生下载仅保存已授权群文件，系统取消不请求数据，成功写盘后才返回', async t => {
  const { mkdtemp, readFile, rm } = require('node:fs/promises');
  const directory = await mkdtemp(join(require('node:os').tmpdir(), 'lycan-chat-ipc-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  const id = require('node:crypto').randomUUID();
  const path = '/api/groups/' + id + '/files/' + id;
  const filePath = join(directory, 'saved.json');
  const body = Buffer.from('{"test":"群文件"}');
  let requests = 0;
  const { serve, context } = proxyFixture({ net: { fetch(url, options) {
    requests++;
    assert.equal(url, 'https://example.test' + path);
    assert.equal(options.headers.Authorization, 'Bearer test-session');
    return new Response(body);
  } } });
  const main = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const handlers = {};
  let canceled = true;
  const chatDownloads = new Map();
  const copiedFiles = [];
  runInNewContext(main.slice(main.indexOf("ipcMain.on('chat:cancel-download'"), main.indexOf("ipcMain.handle('diagnostics:process-metrics'")), Object.assign(context, {
    ipcMain: { on(name, fn) { handlers[name] = fn; }, handle(name, fn) { handlers[name] = fn; } },
    trustedSender: event => event.trusted, closing: false, chatDownloads, mainWindow: {},
    AbortController, setTimeout, clearTimeout, APP_ORIGIN: 'lycan://app', serveApplication: serve, resolve, win32: require('node:path').win32,
    app: { getPath: () => directory }, dialog: { showSaveDialog: async () => ({ canceled, filePath }) },
    fetchFileDownload: require('./chat-pacing.mjs').fetchFileDownload,
    saveChatDownload: require('./chat-download.cjs').saveChatDownload,
    clipboardVideoDownload: undefined, cleanChatClipboard: () => {}, commitClipboard: write => write(),
    chatVideoClipboard: { async copy(name, response, size) {
      copiedFiles.push({ name, bytes: Buffer.from(await response.arrayBuffer()), size });
    } },
  }));
  let loaded;
  const event = { trusted: true, sender: { send(channel, key, bytes) {
    assert.equal(channel, 'chat:download-progress');
    assert.equal(key, id);
    loaded = bytes;
  } } };
  const save = (sender, resource) => handlers['chat:download'](sender, id, resource, 'sample.json', body.length);
  await assert.rejects(save({ trusted: false }, path), /请求无效/);
  await assert.rejects(save(event, '/api/groups'), /请求无效/);
  assert.equal(await save(event, path), 'cancelled');
  assert.equal(requests, 0);
  canceled = false;
  assert.equal(await save(event, path), 'saved');
  assert.equal(requests, 1);
  assert.equal(loaded, body.length);
  assert.deepEqual(await readFile(filePath), body);
  assert.equal(chatDownloads.size, 0);
  canceled = true;
  assert.equal(await handlers['chat:download'](event, id, path, '测试.webm', body.length, true), 'saved');
  assert.deepEqual(copiedFiles, [{ name: '测试.webm', bytes: body, size: body.length }]);
  assert.equal(requests, 2);
  assert.equal(chatDownloads.size, 0);

  // 模拟卡在响应头和下载中途，确认超时、手动取消都能清理临时文件并原地重试。
  canceled = false;
  let expire;
  let refreshed = 0;
  context.setTimeout = (callback, ms) => {
    assert.equal(ms, 60_000);
    expire = callback;
    return { refresh() { refreshed++; } };
  };
  context.clearTimeout = () => { expire = undefined; };
  const originalFetch = context.net.fetch;
  context.net.fetch = async (_url, options) => new Promise((_, reject) => {
    options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
    queueMicrotask(expire);
  });
  assert.match((await save(event, path)).error, /没有进展/);
  assert.equal(expire, undefined);
  for (const manual of [true, false]) {
    const written = Promise.withResolvers();
    context.net.fetch = async (_url, options) => new Response(new ReadableStream({
      start(stream) {
        stream.enqueue(body.subarray(0, 2));
        options.signal.addEventListener('abort', () => stream.error(options.signal.reason), { once: true });
      },
    }));
    const pending = save({ trusted: true, sender: { send: () => written.resolve() } }, path);
    await written.promise;
    if (manual) handlers['chat:cancel-download'](event, id);
    else expire();
    const outcome = await pending;
    if (manual) assert.equal(outcome, 'cancelled');
    else assert.match(outcome.error, /没有进展/);
    assert.equal(chatDownloads.size, 0);
    assert.equal(expire, undefined);
    assert.deepEqual(await readFile(filePath), body);
    assert.deepEqual(await require('node:fs/promises').readdir(directory), ['saved.json']);
  }
  assert.equal(refreshed, 2);
  context.net.fetch = originalFetch;
  assert.equal(await save(event, path), 'saved');
});

function sessionFixture(readEncrypted, overrides = {}) {
  const main = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const start = main.indexOf('async function loadSession(');
  const end = main.indexOf('function trustedUrl(', start);
  const stopStart = main.indexOf('function stopChatStream(');
  const stopEnd = main.indexOf("ipcMain.on('chat:subscribe'", stopStart);
  assert.ok(stopStart > 0 && stopEnd > stopStart);
  const clearStart = main.indexOf("ipcMain.handle('auth:clear',");
  const clearEnd = main.indexOf('\nipcMain.handle(', clearStart + 1);
  assert.ok(start > 0 && end > start);
  const counts = { reads: 0, decryptions: 0 };
  const context = {
    chatStream: undefined, sessionToken: undefined, sessionLoaded: false, sessionLoadPromise: undefined,
    diagnosticFileTask: undefined, sessionRevision: 0, sessionMutationPromise: Promise.resolve(), sessionClearTask: undefined,
    accountCleanupPending: false,
    backend: new URL('https://example.test'), resolve,
    app: { getPath: () => 'isolated-profile' },
    readFile: async () => { counts.reads++; return readEncrypted(); },
    safeStorage: { isEncryptionAvailable: () => true,
      decryptString: value => { counts.decryptions++; return value.toString(); }, encryptString: value => Buffer.from(value) },
    loginPreferences: { set: async () => {}, clear: async () => {} }, mkdir: async () => {}, writeFile: async () => {}, unlink: async () => {},
    returnToAccountEntry: async () => {}, trustedSender: () => true, cancelChatDownloads() {},
    desktopTray: { setRemoteRequest() {}, dismissChatNotice() {} },
    audioShortcuts: { clear() {} }, screenShareWindows: { closeAll() {} },
    activityMonitor: { stop() {}, clearMappings() {} }, voiceOverlay: { clear() {} },
    ...overrides,
  };
  let clearAccount;
  context.ipcMain = { handle: (_name, callback) => { clearAccount = () => callback({}); } };
  const methods = runInNewContext(`${main.slice(stopStart, stopEnd)}\n${main.slice(start, end)}\n${main.slice(clearStart, clearEnd)}\n({ loadSession, saveSession, clearSession })`, context);
  return { ...methods, clearAccount, context, counts };
}

function encryptedTestSession(token = 'a'.repeat(43)) {
  return Buffer.from(JSON.stringify({ server: 'https://example.test', token }));
}

test('清除当前会话同步停止活动检测并清空账号映射，文件清理仍按序完成', async () => {
  const calls = [];
  const f = sessionFixture(async () => undefined, {
    chatStream: { stop: () => calls.push('stop-chat') },
    desktopTray: { setRemoteRequest: id => calls.push(['remote-request', id]),
      dismissChatNotice: groupId => calls.push(groupId === null ? 'dismiss-notices' : 'unexpected-group') },
    activityMonitor: { stop: () => calls.push('stop'), clearMappings: () => calls.push('clear') },
    unlink: async () => { calls.push('unlink'); },
  });
  const clearing = f.clearSession();
  assert.deepEqual(calls, ['stop-chat', ['remote-request', null], 'dismiss-notices', 'stop', 'clear']);
  await clearing;
  assert.deepEqual(calls, ['stop-chat', ['remote-request', null], 'dismiss-notices', 'stop', 'clear', 'unlink']);
});

test('并发读取会话只读盘和解密一次，后续读取复用已加载状态', async () => {
  let complete;
  const ready = new Promise(resolve => { complete = resolve; });
  const f = sessionFixture(() => ready);
  const pending = Array.from({ length: 6 }, () => f.loadSession());
  complete(encryptedTestSession());
  assert.deepEqual(await Promise.all(pending), Array(6).fill('a'.repeat(43)));
  assert.equal(f.counts.reads, 1);
  assert.equal(f.counts.decryptions, 1);
  assert.equal(await f.loadSession(), 'a'.repeat(43));
  assert.equal(f.counts.reads, 1);
});

test('清除凭据后迟到的旧读取不能恢复会话，也不继续解密旧文件', async () => {
  let complete;
  const ready = new Promise(resolve => { complete = resolve; });
  const f = sessionFixture(() => ready);
  const pending = f.loadSession();
  await f.clearSession();
  complete(encryptedTestSession());
  assert.equal(await pending, undefined);
  assert.equal(await f.loadSession(), undefined);
  assert.equal(f.counts.decryptions, 0);
});

test('保存新会话后迟到的旧读取不能覆盖新凭据', async () => {
  let complete;
  const ready = new Promise(resolve => { complete = resolve; });
  const f = sessionFixture(() => ready);
  const pending = f.loadSession();
  const token = 'b'.repeat(43);
  await f.saveSession(token, 'new-account');
  complete(encryptedTestSession());
  assert.equal(await pending, token);
  assert.equal(await f.loadSession(), token);
  assert.equal(f.counts.decryptions, 0);
});

test('共享的读取失败明确返回错误，修复后可重新读取而不永久缓存失败', async () => {
  let fail;
  const broken = new Promise((_resolve, reject) => { fail = reject; });
  const f = sessionFixture(() => broken);
  const pending = Array.from({ length: 6 }, () => f.loadSession());
  fail(Object.assign(new Error('synthetic read failure'), { code: 'EIO' }));
  const results = await Promise.allSettled(pending);
  assert.equal(results.every(result => result.status === 'rejected' && /无法读取本机登录信息/.test(result.reason.message)), true);
  f.context.readFile = async () => { f.counts.reads++; return encryptedTestSession(); };
  assert.equal(await f.loadSession(), 'a'.repeat(43));
  assert.equal(f.counts.reads, 2);
});

test('清除已确认后，旧读取的迟到错误不覆盖当前未登录状态', async () => {
  let fail;
  const broken = new Promise((_resolve, reject) => { fail = reject; });
  const f = sessionFixture(() => broken);
  const pending = f.loadSession();
  await f.clearSession();
  fail(Object.assign(new Error('obsolete synthetic read failure'), { code: 'EIO' }));
  assert.equal(await pending, undefined);
  assert.equal(await f.loadSession(), undefined);
});

test('桌面代理不再转发密码登录、设置和客户端发起转让', async () => {
  const { serve, forwarded } = proxyFixture();
  for (const [method, path] of [['POST', 'recover'], ['PUT', 'recovery-password'], ['POST', 'transfer/verify'], ['POST', 'transfer']]) {
    const response = await serve(new Request('lycan://app/api/auth/account/' + path, { method, body: '{}' }));
    assert.equal(response.status, 404);
  }
  assert.equal(forwarded.length, 0);
});

test('多设备管理、已读、在线和通话接口仅向本服转发主进程会话', async () => {
  const routes = [
    ['GET', '/api/auth/devices'], ['POST', '/api/auth/devices/remove'], ['POST', '/api/auth/devices/remove-others'],
    ['POST', '/api/auth/devices/preview'], ['POST', '/api/auth/devices/approve'],
    ['POST', '/api/chat/activity/read'], ['POST', '/api/chat/activity/notifications'],
    ['POST', '/api/chat/activity/priority-seen'],
    ['GET', '/api/presence/state'], ['POST', '/api/presence/device'],
    ['POST', '/api/presence/privacy'], ['GET', '/api/rtc/voice-session'],
    ['POST', '/api/rtc/voice-groups'],
    ['POST', '/api/rtc/voice-session/activate'], ['POST', '/api/rtc/voice-session/leave'],
  ];
  const anonymous = proxyFixture({ loadSession: async () => undefined });
  let cleared = false;
  const current = proxyFixture({ clearSession: async () => { cleared = true; } });
  for (const [method, path] of routes) {
    const url = 'lycan://app' + path;
    const headers = { Authorization: 'Bearer supplied-by-page' };
    const denied = await anonymous.serve(new Request(url, { method, headers }));
    assert.equal(denied.status, 401, path);
    assert.equal(denied.headers.get('X-Lycan-Session-Expired'), 'false');
    const result = await current.serve(new Request(url, { method, headers }));
    assert.equal(result.status, 201, path);
    const request = current.forwarded.at(-1);
    assert.equal(request.url, 'https://example.test' + path);
    assert.equal(request.options.method, method);
    assert.equal(request.options.headers.Authorization, 'Bearer test-session');
    assert.equal((await current.serve(new Request(url, { method: 'DELETE' }))).status, 404);
    assert.equal((await current.serve(new Request(url + '/extra', { method }))).status, 404);
  }
  assert.equal(anonymous.forwarded.length, 0);
  assert.equal(current.forwarded.length, routes.length);
  assert.equal(cleared, false);
});

test('申请和取消配对不携带本机或页面凭据，只有成功兑换能保存本次登录', async () => {
  const saved = [];
  const device = proxyFixture({ loadSession: async () => undefined, saveSession: async (...args) => { saved.push(args); } });
  const base = 'lycan://app/api/auth/devices/';
  const headers = { Authorization: 'Bearer supplied-by-page' };
  for (const path of ['start', 'cancel', 'exchange']) {
    assert.equal((await device.serve(new Request(base + path))).status, 404);
    assert.equal((await device.serve(new Request(base + path + '/extra', { method: 'POST' }))).status, 404);
  }
  const current = proxyFixture();
  for (const client of [device, current]) {
    for (const path of ['start', 'cancel']) {
      const result = await client.serve(new Request(base + path, { method: 'POST', headers }));
      assert.equal(result.status, 201);
      assert.equal(client.forwarded.at(-1).options.headers.Authorization, undefined);
    }
  }
  let confirmed = false;
  const token = 'd'.repeat(43);
  device.context.net.fetch = async (url, options) => {
    assert.equal(url, 'https://example.test/api/auth/devices/exchange');
    assert.equal(options.headers.Authorization, undefined);
    return confirmed ? loginResult(token) : new Response(null, { status: 409 });
  };
  assert.equal((await device.serve(loginRequest('devices/exchange'))).status, 409);
  assert.equal(saved.length, 0);
  confirmed = true;
  const result = await device.serve(loginRequest('devices/exchange'));
  assert.equal(result.status, 200);
  assert.equal((await result.json()).sessionToken, undefined);
  assert.deepEqual(saved, [[token, 'member']]);
});

test('保留 QQ 匿名登录、已登录绑定与终端发起后的转让操作', async () => {
  const anonymous = proxyFixture({ loadSession: async () => undefined });
  assert.equal((await anonymous.serve(loginRequest('qq/start'))).status, 201);
  assert.equal(anonymous.forwarded[0].options.headers.Authorization, undefined);
  const current = proxyFixture();
  for (const [method, path] of [['POST', 'qq/start'], ['POST', 'account/transfer/accept'], ['DELETE', 'account/transfer']]) {
    const response = await current.serve(new Request('lycan://app/api/auth/' + path, { method }));
    assert.equal(response.status, 201);
    assert.equal(current.forwarded.at(-1).options.headers.Authorization, 'Bearer test-session');
  }
});

test('服主配置状态仅转发固定 GET 路径并附带会话，权限由后端复核', async () => {
  const { serve, forwarded } = proxyFixture();
  const path = '/api/auth/server-settings';
  const response = await serve(new Request('lycan://app' + path));
  assert.equal(response.status, 201);
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].url, 'https://example.test' + path);
  assert.equal(forwarded[0].options.headers.Authorization, 'Bearer test-session');
  for (const method of ['POST', 'PUT', 'DELETE']) {
    assert.equal((await serve(new Request('lycan://app' + path, { method }))).status, 404);
  }
  assert.equal((await serve(new Request('lycan://app' + path + '/extra'))).status, 404);
  assert.equal(forwarded.length, 1);
});

test('消息长轮询保留固定路由、认证、取消信号与长等待预算', async () => {
  const timeouts = [];
  const { serve, forwarded } = proxyFixture({ AbortSignal: {
    any: signals => AbortSignal.any(signals),
    timeout: milliseconds => { timeouts.push(milliseconds); return AbortSignal.timeout(milliseconds); },
  } });
  const controller = new AbortController();
  const path = '/api/groups/11111111-1111-4111-8111-111111111111/messages?wait=true&requestId=1';
  await serve(new Request('lycan://app' + path, { signal: controller.signal }));
  assert.equal(timeouts.at(-1), 52_000);
  assert.equal(forwarded[0].options.headers.Authorization, 'Bearer test-session');
  controller.abort();
  assert.equal(forwarded[0].options.signal.aborted, true);
  await serve(new Request('lycan://app' + path.replace('?wait=true&requestId=1', '')));
  assert.equal(timeouts.at(-1), 15_000);
});

test('成员资料只开放明确的同源 GET 路径并保留认证', async () => {
  const { serve, forwarded } = proxyFixture();
  const path = '/api/groups/11111111-1111-4111-8111-111111111111/members/22222222-2222-4222-8222-222222222222/profile';
  await serve(new Request('lycan://app' + path));
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].options.headers.Authorization, 'Bearer test-session');
  assert.equal(forwarded[0].url, 'https://example.test' + path);
  for (const method of ['POST', 'PUT', 'DELETE']) {
    assert.equal((await serve(new Request('lycan://app' + path, { method }))).status, 404);
  }
  assert.equal((await serve(new Request('lycan://app' + path + '/extra'))).status, 404);
  assert.equal(forwarded.length, 1);
});

test('QQ 配置仅代理认证的读取与保存，拒绝额外路径和超长请求', async () => {
  const { serve, forwarded } = proxyFixture();
  const path = 'lycan://app/api/auth/server-settings/qq';
  await serve(new Request(path));
  await serve(new Request(path, { method: 'PUT', body: JSON.stringify({ enabled: false, appId: '', appKey: '', callbackUrl: '' }) }));
  assert.equal(forwarded.length, 2);
  for (const request of forwarded) {
    assert.equal(request.options.headers.Authorization, 'Bearer test-session');
    assert.equal(request.url, 'https://example.test/api/auth/server-settings/qq');
  }
  assert.equal((await serve(new Request(path, { method: 'POST' }))).status, 404);
  assert.equal((await serve(new Request(path + '/secret'))).status, 404);
  assert.equal((await serve(new Request(path, { method: 'PUT', body: 'x'.repeat(4097) }))).status, 413);
  assert.equal(forwarded.length, 2);
});

test('音效处理只开放固定 POST，上传字节有界且返回原始音频响应', async () => {
  const { serve, forwarded } = proxyFixture({ net: { fetch: async (url, options) => {
    forwarded.push({ url, options });
    return new Response(new Uint8Array([1, 2]), { headers: { 'Content-Type': 'audio/wav', 'X-Content-Type-Options': 'nosniff' } });
  } } });
  const path = 'lycan://app/api/audio/entrance-sound/normalize';
  const result = await serve(new Request(path, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: new Uint8Array([4]) }));
  assert.equal(result.headers.get('Content-Type'), 'audio/wav');
  assert.deepEqual([...new Uint8Array(await result.arrayBuffer())], [1, 2]);
  assert.equal(forwarded[0].options.headers.Authorization, 'Bearer test-session');
  assert.equal((await serve(new Request(path, { method: 'POST', body: new Uint8Array(512 * 1024 + 1) }))).status, 413);
  assert.equal((await serve(new Request(path))).status, 404);
  assert.equal((await serve(new Request(path + '/extra', { method: 'POST' }))).status, 404);
  assert.equal(forwarded.length, 1);
});

test('群组创建允许 2 MiB 裁剪图的 Base64 和文本，转发保持认证', async () => {
  const { serve, forwarded } = proxyFixture();
  const body = JSON.stringify({ name: '小队', description: '一起开黑',
    avatar: 'data:image/png;base64,' + Buffer.alloc(2 * 1024 * 1024).toString('base64') });
  assert.ok(Buffer.byteLength(body) > 4096);
  const response = await serve(new Request('lycan://app/api/groups', { method: 'POST', body }));
  assert.equal(response.status, 201);
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].url, 'https://example.test/api/groups');
  assert.equal(forwarded[0].options.body.toString(), body);
  assert.equal(forwarded[0].options.headers.Authorization, 'Bearer test-session');
});

function uploadFixture(overrides = {}) {
  const { Writable, Readable } = require('node:stream');
  const chunks = [];
  const client = new Writable({ write(chunk, _encoding, done) { chunks.push(chunk); done(); } });
  let aborted = false;
  client.abort = () => { aborted = true; client.destroy(); };
  let outgoing;
  const transport = {};
  const { serve } = proxyFixture({
    net: { request(options) { outgoing = options; return client; } },
    session: { fromPartition: () => transport },
    ...overrides,
  });
  function reply(statusCode, body) {
    const response = Readable.from([Buffer.from(body)], { objectMode: false });
    response.statusCode = statusCode;
    response.headers = { 'content-type': 'application/json' };
    client.emit('response', response);
  }
  return { serve, client, transport, reply, chunks, get outgoing() { return outgoing; }, get aborted() { return aborted; } };
}

test('原消息替换文件保留修改版本、消息 ID 和正文', async () => {
  const f = uploadFixture();
  f.client.once('finish', () => f.reply(200, '{"editSequence":8}'));
  const path = '/api/groups/11111111-1111-4111-8111-111111111111/files?editVersion=6';
  const request = new Request('lycan://app' + path, {
    method: 'POST', body: new Uint8Array([1, 2, 3]), headers: {
      'Content-Type': 'application/octet-stream', 'X-File-Name': 'ZmlsZS5iaW4', 'X-File-Size': '3',
      'X-Upload-Id': '22222222-2222-4222-8222-222222222222', 'X-Message-Content': 'aGk',
      'X-File-Message': '33333333-3333-4333-8333-333333333333',
    },
  });
  const response = await f.serve(request);
  assert.equal(response.status, 200);
  assert.equal(f.outgoing.url, 'https://example.test' + path);
  const headers = new Headers(f.outgoing.headers);
  assert.equal(headers.get('X-File-Message'), '33333333-3333-4333-8333-333333333333');
  assert.equal(headers.get('X-Message-Content'), 'aGk');
});

test('文件上传分块写入独立会话，保留认证、元数据和响应，不转发额外请求头', async () => {
  const f = uploadFixture();
  f.client.once('finish', () => f.reply(201, '{"id":"uploaded"}'));
  const stream = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([1, 2, 3])); controller.close(); } });
  const request = new Request('lycan://app/api/groups/11111111-1111-4111-8111-111111111111/files', {
    method: 'POST', body: stream, duplex: 'half', headers: {
      'Content-Type': 'application/octet-stream', 'X-File-Name': 'ZmlsZS5iaW4', 'X-File-Size': '3',
      'X-Optimize-Video': 'true', 'X-Upload-Id': '22222222-2222-4222-8222-222222222222', 'X-Message-Content': 'aGk',
      'X-File-Message': '33333333-3333-4333-8333-333333333333',
    },
  });
  const response = await f.serve(request);
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.deepEqual(await response.json(), { id: 'uploaded' });
  assert.equal(f.client.chunkedEncoding, true);
  assert.equal(f.outgoing.session, f.transport);
  assert.equal(f.outgoing.redirect, 'error');
  assert.equal(f.outgoing.credentials, 'omit');
  assert.equal(f.outgoing.method, 'POST');
  assert.equal(f.outgoing.url, 'https://example.test' + new URL(request.url).pathname);
  const headers = new Headers(f.outgoing.headers);
  assert.equal(headers.get('Authorization'), 'Bearer test-session');
  assert.equal(headers.get('X-File-Size'), '3');
  assert.equal(headers.get('X-File-Message'), '33333333-3333-4333-8333-333333333333');
  assert.equal(headers.has('X-Optimize-Video'), false);
  assert.equal(headers.get('X-Upload-Id'), '22222222-2222-4222-8222-222222222222');
  assert.equal(headers.get('X-Message-Content'), 'aGk');
  assert.deepEqual([...Buffer.concat(f.chunks)], [1, 2, 3]);
  assert.equal(f.aborted, false);
});

const uploadUrl = 'lycan://app/api/groups/11111111-1111-4111-8111-111111111111/files';

test('页面取消会同时释放文件读取和上传连接，不产生伪造成功', async () => {
  const controller = new AbortController();
  const f = uploadFixture();
  let cancelled = false;
  const body = new ReadableStream({ cancel() { cancelled = true; } });
  const serving = f.serve(new Request(uploadUrl, { method: 'POST', body, duplex: 'half', signal: controller.signal }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(new Headers(f.outgoing.headers).has('X-Message-Content'), false);
  controller.abort();
  assert.equal((await serving).status, 502);
  assert.equal(f.aborted, true);
  assert.equal(cancelled, true);
});

test('文件上传仅有新字节才续期，停滞时关闭请求，正常响应后撤销定时器', async () => {
  let expire;
  let renewals = 0;
  const module = { exports: {} };
  runInNewContext(readFileSync(join(__dirname, 'chat-upload.cjs'), 'utf8'), {
    module, require, Response,
    setTimeout(callback, ms) {
      assert.equal(ms, 60_000);
      expire = callback;
      return { refresh() { renewals++; } };
    },
    clearTimeout() { expire = undefined; },
  });
  const f = uploadFixture(module.exports);
  let source;
  let cancelled = false;
  const body = new ReadableStream({ start(controller) { source = controller; }, cancel() { cancelled = true; } });
  const serving = f.serve(new Request(uploadUrl, { method: 'POST', body, duplex: 'half' }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(renewals, 0);
  source.enqueue(new Uint8Array([1]));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(renewals, 1);
  assert.deepEqual([...Buffer.concat(f.chunks)], [1]);
  expire();
  const timeout = await serving;
  assert.equal(timeout.status, 504);
  assert.match((await timeout.json()).detail, /没有进展/);
  assert.equal(f.aborted, true);
  assert.equal(cancelled, true);
  assert.equal(expire, undefined);

  const next = uploadFixture(module.exports);
  next.client.once('finish', () => next.reply(201, '{}'));
  const response = await next.serve(new Request(uploadUrl, { method: 'POST', body: 'test' }));
  assert.equal(response.status, 201);
  await response.json();
  assert.equal(expire, undefined);
  assert.equal(next.aborted, false);
});

test('文件上传被拒绝时保留服务端状态和本次会话失效处理', async () => {
  let cleared = 0;
  const f = uploadFixture({ clearSession: async () => { cleared++; } });
  f.client.once('finish', () => f.reply(401, '{"detail":"登录过期"}'));
  const response = await f.serve(new Request(uploadUrl, { method: 'POST', body: 'test' }));
  assert.equal(response.status, 401);
  assert.equal(response.headers.get('X-Lycan-Session-Expired'), 'true');
  assert.deepEqual(await response.json(), { detail: '登录过期' });
  assert.equal(cleared, 1);
});

test('下载保持响应流与文件头，消费端取消会传给源流', async () => {
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array([1, 2, 3])); },
    cancel() { cancelled = true; },
  });
  const { serve } = proxyFixture({ net: { fetch: async () => new Response(stream, { headers: {
    'Content-Type': 'application/octet-stream', 'Content-Length': '3', 'Content-Disposition': 'attachment; filename="file.bin"',
  } }) } });
  const response = await serve(new Request('lycan://app/api/groups/11111111-1111-4111-8111-111111111111/files/22222222-2222-4222-8222-222222222222'));
  assert.equal(response.body, stream);
  assert.equal(response.headers.get('Content-Length'), '3');
  assert.equal(response.headers.get('Content-Disposition'), 'attachment; filename="file.bin"');
  await response.body.cancel();
  assert.equal(cancelled, true);
});

test('已解压的响应不沿用压缩字节长度，仍按流交付完整内容', async () => {
  const contents = JSON.stringify({ messages: [{ content: '合成消息'.repeat(100) }] });
  for (const encoding of ['gzip', 'br', 'zstd']) {
    const source = new Response(contents, { headers: {
      'Content-Type': 'application/json', 'Content-Encoding': encoding, 'Content-Length': '80',
    } });
    const { serve } = proxyFixture({ net: { fetch: async () => source } });
    const response = await serve(new Request('lycan://app/api/groups/11111111-1111-4111-8111-111111111111/messages'));
    assert.equal(response.body, source.body);
    assert.equal(response.headers.get('Content-Length'), null);
    assert.equal(response.headers.get('Content-Encoding'), null);
    assert.equal(await response.text(), contents);
  }
});

test('仅登录读取将代理超时明确返回 504，写操作和凭据读取异常不触发重试', async () => {
  for (const error of [new DOMException('signal timed out', 'TimeoutError'), new Error('net::ERR_TIMED_OUT')]) {
    const { serve } = proxyFixture({ net: { fetch: async () => { throw error; } } });
    for (const path of ['options', 'me']) {
      const response = await serve(new Request('lycan://app/api/auth/' + path));
      assert.equal(response.status, 504);
      assert.deepEqual(await response.json(), { message: '连接服务器超时，请重新连接。' });
    }
    assert.equal((await serve(new Request('lycan://app/api/auth/me', { method: 'PUT', body: '{}' }))).status, 502);
    assert.equal((await serve(new Request('lycan://app/api/groups'))).status, 502);
    const local = proxyFixture({ loadSession: async () => { throw error; } });
    assert.equal((await local.serve(new Request('lycan://app/api/auth/options'))).status, 502);
  }
});

test('凭据读取失败与网络连接失败有不同反馈，不透传路径或凭据', async () => {
  const entries = [];
  const writeMediaDiagnostic = entry => entries.push(JSON.parse(JSON.stringify(entry)));
  const loadFailure = proxyFixture({ writeMediaDiagnostic, loadSession: async () => { throw new Error('private/session.bin'); } });
  const unreadable = await loadFailure.serve(new Request('lycan://app/api/auth/me'));
  assert.equal(unreadable.status, 502);
  assert.deepEqual(await unreadable.json(), { message: '无法读取本机登录信息，请清除后重新登录。' });
  assert.equal(loadFailure.forwarded.length, 0);

  const networkFailure = proxyFixture({ writeMediaDiagnostic, net: { fetch: async () => { throw new Error('private-transport-detail'); } } });
  const disconnected = await networkFailure.serve(new Request('lycan://app/api/auth/me'));
  assert.equal(disconnected.status, 502);
  assert.deepEqual(await disconnected.json(), { message: '无法连接服务器，请检查网络和服务器状态。' });
  networkFailure.context.net.fetch = async () => { throw new Error('net::ERR_NAME_NOT_RESOLVED'); };
  await networkFailure.serve(new Request('lycan://app/api/auth/options'));
  assert.deepEqual(entries, [
    { stage: 'loginProxyFailure', requestKind: 'session', outcome: 'localError' },
    { stage: 'loginProxyFailure', requestKind: 'session', outcome: 'networkError' },
    { stage: 'loginProxyFailure', requestKind: 'options', outcome: 'networkError', networkError: 'net::ERR_NAME_NOT_RESOLVED' },
  ]);
});

test('兑换响应完整且本机保存成功后才返回资料，会话原文不进入页面', async () => {
  const token = 'a'.repeat(43);
  const user = { id: 'member', nickname: '行者1001', avatar: '', administrator: false };
  const saved = [];
  const { serve } = proxyFixture({ loadSession: async () => undefined,
    net: { fetch: async () => Response.json({ sessionToken: token, user }) },
    saveSession: async (value) => { saved.push(value); } });
  const response = await serve(new Request('lycan://app/api/auth/access/redeem', { method: 'POST', body: '{}' }));
  assert.equal(response.status, 200);
  assert.deepEqual(saved, [token]);
  assert.deepEqual(await response.json(), { user });
});

test('凭据保存失败明确提示本机问题，重试仍可沿原兑换流程完成', async () => {
  const token = 'b'.repeat(43);
  let writes = 0;
  const { serve } = proxyFixture({ loadSession: async () => undefined,
    net: { fetch: async () => Response.json({ sessionToken: token,
      user: { id: 'member', nickname: '朋友', avatar: '', administrator: false } }) },
    saveSession: async () => { if (++writes === 1) throw new Error('private-session-path'); } });
  const request = () => new Request('lycan://app/api/auth/access/redeem', { method: 'POST', body: '{}' });
  const first = await serve(request());
  assert.equal(first.status, 502);
  assert.deepEqual(await first.json(), { message: '无法保存本机登录信息，请检查数据目录的读写权限和系统加密功能后重试。' });
  assert.equal((await serve(request())).status, 200);
  assert.equal(writes, 2);
});

test('无效兑换响应不写入凭据，也不伪报网络失败', async () => {
  for (const result of [null, { sessionToken: 'short' }, { sessionToken: 'c'.repeat(43) },
    { sessionToken: 'c'.repeat(43), user: { id: 'member' } }]) {
    let saved = false;
    const { serve } = proxyFixture({ loadSession: async () => undefined,
      net: { fetch: async () => Response.json(result) }, saveSession: async () => { saved = true; } });
    const response = await serve(new Request('lycan://app/api/auth/access/redeem', { method: 'POST', body: '{}' }));
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { message: '无法确认登录结果。' });
    assert.equal(saved, false);
  }
});

test('已登录时拒绝兑换，不转发也不保存新凭据', async () => {
  for (const path of ['access/redeem', 'qq/exchange', 'devices/exchange']) {
    let saved = false;
    const { serve, forwarded } = proxyFixture({ saveSession: async () => { saved = true; } });
    const response = await serve(new Request('lycan://app/api/auth/' + path, { method: 'POST', body: '{}' }));
    assert.equal(response.status, 409, path);
    assert.equal(forwarded.length, 0);
    assert.equal(saved, false);
  }
});

function loginResult(token = 'l'.repeat(43)) {
  return Response.json({ sessionToken: token, user: { id: 'member', nickname: '合成账号', avatar: '', administrator: false } });
}
function loginRequest(path = 'access/redeem') {
  return new Request('lycan://app/api/auth/' + path, { method: 'POST', body: '{}' });
}

test('认证等待网络期间其他入口不能并发兑换或保存', async () => {
  let release, started;
  const gate = new Promise(resolve => { release = resolve; });
  const networkStarted = new Promise(resolve => { started = resolve; });
  let requests = 0, writes = 0;
  const f = proxyFixture({ loadSession: async () => undefined,
    net: { fetch: async () => { if (++requests === 1) { started(); await gate; } return loginResult(); } },
    saveSession: async () => { writes++; } });
  const first = f.serve(loginRequest());
  await networkStarted;
  try {
    const second = await f.serve(loginRequest('qq/exchange'));
    assert.equal(second.status, 409);
    assert.equal(requests, 1);
  } finally { release(); await first; }
  assert.equal(writes, 1);
});

test('认证等待本机写盘时仍保留唯一兑换资格', async () => {
  let release, started;
  const gate = new Promise(resolve => { release = resolve; });
  const writing = new Promise(resolve => { started = resolve; });
  let writes = 0;
  const f = proxyFixture({ loadSession: async () => undefined, net: { fetch: async () => loginResult() },
    saveSession: async () => { if (++writes === 1) { started(); await gate; } } });
  const first = f.serve(loginRequest());
  await writing;
  try { assert.equal((await f.serve(loginRequest('qq/exchange'))).status, 409); }
  finally { release(); await first; }
  assert.equal(writes, 1);
});

test('清除后迟到的认证响应不再发起本机保存', async () => {
  let release, started;
  const gate = new Promise(resolve => { release = resolve; });
  const networkStarted = new Promise(resolve => { started = resolve; });
  let writes = 0;
  const f = proxyFixture({ loadSession: async () => undefined,
    net: { fetch: async () => { started(); await gate; return loginResult(); } },
    saveSession: async () => { writes++; } });
  const pending = f.serve(loginRequest());
  await networkStarted;
  f.context.sessionRevision++;
  release();
  assert.equal((await pending).status, 409);
  assert.equal(writes, 0);
});

test('认证失败后释放资格，下一次可重新兑换', async () => {
  let requests = 0;
  const f = proxyFixture({ loadSession: async () => undefined,
    net: { fetch: async () => { if (++requests === 1) throw new Error('synthetic failure'); return loginResult(); } } });
  assert.equal((await f.serve(loginRequest())).status, 502);
  assert.equal((await f.serve(loginRequest('qq/exchange'))).status, 200);
});

test('本机保存完成时会话已清除，不再向页面确认旧登录', async () => {
  const f = proxyFixture({ loadSession: async () => undefined, net: { fetch: async () => loginResult() },
    saveSession: async () => { f.context.sessionRevision++; } });
  assert.equal((await f.serve(loginRequest())).status, 409);
});

test('显式清除的媒体收尾与偏好清理期间不开始新的认证', async () => {
  const f = proxyFixture({ loadSession: async () => undefined, sessionClearTask: Promise.resolve(),
    net: { fetch: async () => loginResult() } });
  assert.equal((await f.serve(loginRequest('qq/exchange'))).status, 409);
});

test('上次删除凭据后的媒体清理失败，重新认证前先重试清理', async () => {
  const calls = [];
  const f = proxyFixture({ loadSession: async () => undefined, accountCleanupPending: true,
    net: { fetch: async () => { calls.push('login'); return loginResult(); } } });
  f.context.returnToAccountEntry = async () => { calls.push('cleanup'); throw new Error('media still running'); };
  assert.equal((await f.serve(loginRequest('qq/exchange'))).status, 409);
  assert.deepEqual(calls, ['cleanup']);
  f.context.returnToAccountEntry = async () => { calls.push('cleanup'); };
  assert.equal((await f.serve(loginRequest('qq/exchange'))).status, 200);
  assert.deepEqual(calls, ['cleanup', 'cleanup', 'login']);
});

test('显式移除遇到媒体清理失败仍删除旧凭据和偏好并返回清理结果', async () => {
  const calls = [];
  const f = sessionFixture(async () => encryptedTestSession(), {
    returnToAccountEntry: async () => { calls.push('media'); throw new Error('test media stop'); },
    unlink: async () => { calls.push('credentials'); },
    loginPreferences: { clear: async () => { calls.push('preferences'); } },
    screenShareWindows: { closeAll: () => { throw new Error('no duplicate resource cleanup'); } },
  });
  assert.ok(await f.loadSession());
  const result = await f.clearAccount();
  assert.equal(result.cleanupFailed, true);
  assert.deepEqual(calls, ['media', 'credentials', 'preferences']);
  assert.equal(await f.loadSession(), undefined);
  assert.equal(f.context.accountCleanupPending, true);
});

test('显式清除进入媒体收尾就失效旧认证，重复IPC共用一次完整清理', async () => {
  let release, calls = 0, stops = 0, preferencesCleared = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const f = sessionFixture(async () => undefined, {
    chatStream: { stop: () => { stops++; } },
    returnToAccountEntry: async () => { calls++; await gate; },
    loginPreferences: { set: async () => {}, clear: async () => { preferencesCleared++; } },
  });
  const first = f.clearAccount();
  const second = f.clearAccount();
  try {
    assert.equal(stops, 1);
    assert.equal(f.context.chatStream, undefined);
    assert.ok(f.context.sessionRevision > 0);
    assert.equal(calls, 1);
    assert.ok(f.context.sessionClearTask);
  } finally { release(); await Promise.all([first, second]); }
  assert.equal(preferencesCleared, 1);
  assert.equal(f.context.sessionClearTask, undefined);
});

for (const phase of ['preferences', 'mkdir', 'write']) {
  test(`在${phase}等待期间清除，旧保存不再恢复内存或磁盘凭据`, async () => {
    let release, started, disk;
    const gate = new Promise(resolve => { release = resolve; });
    const writing = new Promise(resolve => { started = resolve; });
    const wait = async step => { if (phase === step) { started(); await gate; } };
    const f = sessionFixture(async () => undefined, {
      loginPreferences: { set: () => wait('preferences') }, mkdir: () => wait('mkdir'),
      writeFile: async (_path, bytes) => { await wait('write'); disk = bytes; },
      unlink: async () => { disk = undefined; },
    });
    const saving = f.saveSession('o'.repeat(43), 'old').then(() => null, error => error);
    await writing;
    const clearing = f.clearSession();
    assert.equal(f.context.sessionToken, undefined);
    release();
    const error = await saving;
    await clearing;
    assert.ok(error, '旧保存必须明确取消');
    assert.equal(f.context.sessionToken, undefined);
    assert.equal(disk, undefined);
  });
}

test('旧写入等待、清除与新保存按序完成，最终只保留新凭据', async () => {
  let release, started, disk, writes = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const writing = new Promise(resolve => { started = resolve; });
  const f = sessionFixture(async () => undefined, {
    writeFile: async (_path, bytes) => { if (++writes === 1) { started(); await gate; } disk = bytes; },
    unlink: async () => { disk = undefined; },
  });
  const old = f.saveSession('o'.repeat(43), 'old').then(() => null, error => error);
  await writing;
  const clearing = f.clearSession();
  const renewed = f.saveSession('n'.repeat(43), 'new');
  release();
  assert.ok(await old);
  await clearing;
  await renewed;
  assert.equal(f.context.sessionToken, 'n'.repeat(43));
  assert.equal(JSON.parse(disk.toString()).token, 'n'.repeat(43));
});

test('写入失败不阻塞后续清除与新的保存', async () => {
  let writes = 0;
  const f = sessionFixture(async () => undefined, { writeFile: async () => { if (++writes === 1) throw new Error('synthetic disk failure'); } });
  await assert.rejects(f.saveSession('o'.repeat(43), 'old'));
  await f.clearSession();
  await f.saveSession('n'.repeat(43), 'new');
  assert.equal(f.context.sessionToken, 'n'.repeat(43));
});

test('当前会话401即使本机清理失败仍通知退出，旧会话401不清理新凭据', async () => {
  const expired = proxyFixture({ net: { fetch: async () => new Response(null, { status: 401 }) },
    clearSession: async () => { throw new Error('private-session-path'); } });
  const response = await expired.serve(new Request('lycan://app/api/auth/me'));
  assert.equal(response.status, 401);
  assert.equal(response.headers.get('X-Lycan-Session-Expired'), 'true');
  assert.equal((await response.json()).code, 'LOCAL_SESSION_CLEAR_FAILED');

  let cleared = false;
  const previous = proxyFixture({ loadSession: async () => 'previous-token',
    net: { fetch: async () => new Response(null, { status: 401 }) }, clearSession: async () => { cleared = true; } });
  const oldResponse = await previous.serve(new Request('lycan://app/api/auth/me'));
  assert.equal(oldResponse.headers.get('X-Lycan-Session-Expired'), 'false');
  assert.equal(cleared, false);
});

test('服务端退出成功但本机文件清理失败明确报告已结束会话', async () => {
  const { serve } = proxyFixture({ net: { fetch: async () => new Response(null, { status: 204 }) },
    clearSession: async () => { throw new Error('private-session-path'); } });
  const response = await serve(new Request('lycan://app/api/auth/logout', { method: 'POST' }));
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { code: 'LOCAL_SESSION_CLEAR_FAILED',
    message: '已退出登录，但本机登录信息未能清除。请检查数据目录的读写权限。' });
});

test('服务器确认注销后，本机凭据清理失败仍通知页面结束会话', async () => {
  const { serve } = proxyFixture({ net: { fetch: async () => new Response(null, { status: 204 }) },
    clearSession: async () => { throw new Error('private-session-path'); } });
  const response = await serve(new Request('lycan://app/api/auth/account/close', { method: 'POST' }));
  assert.equal(response.status, 502);
  assert.equal(response.headers.get('X-Lycan-Session-Expired'), 'true');
  assert.deepEqual(await response.json(), { code: 'LOCAL_SESSION_CLEAR_FAILED',
    message: '账号已注销。本机登录信息未能清除，请检查数据目录的读写权限。' });
});

test('群组超过 3 MiB 接口预算时本地返回明确 413，不转发到后端', async () => {
  const { serve, forwarded } = proxyFixture();
  const response = await serve(new Request('lycan://app/api/groups', { method: 'POST', body: 'x'.repeat(3 * 1024 * 1024 + 1) }));
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { code: 'REQUEST_TOO_LARGE', detail: '提交的内容过大，请缩小图片或减少内容后重试。' });
  assert.equal(forwarded.length, 0);
});

test('个人头像沿用同一 3 MiB 接口预算', async () => {
  const { serve, forwarded } = proxyFixture();
  const body = JSON.stringify({ nickname: '小狼', avatar: 'data:image/png;base64,'
    + Buffer.alloc(2 * 1024 * 1024).toString('base64') });
  assert.equal((await serve(new Request('lycan://app/api/auth/me', { method: 'PUT', body }))).status, 201);
  assert.equal(forwarded[0].options.body.toString(), body);
  assert.equal((await serve(new Request('lycan://app/api/auth/me', { method: 'PUT', body: 'x'.repeat(3 * 1024 * 1024 + 1) }))).status, 413);
  assert.equal(forwarded.length, 1);
});

test('没有放宽其他接口的默认 4 KiB 限制或未授权路由', async () => {
  const { serve, forwarded } = proxyFixture();
  assert.equal((await serve(new Request('lycan://app/api/presence/heartbeat', { method: 'POST', body: 'x'.repeat(4097) }))).status, 413);
  assert.equal((await serve(new Request('lycan://app/api/not-allowed', { method: 'POST', body: '{}' }))).status, 404);
  assert.equal(forwarded.length, 0);
});

test('群组成员制路由严格限制路径和方法，头像编辑沿用载荷预算', async () => {
  const { serve, forwarded } = proxyFixture();
  const groupId = '11111111-1111-4111-8111-111111111111';
  const memberId = '22222222-2222-4222-8222-222222222222';
  for (const [method, path] of [
    ['POST', '/api/groups/join'], ['PUT', `/api/groups/${groupId}`],
    ['POST', `/api/groups/${groupId}/owner`],
    ['DELETE', `/api/groups/${groupId}/members/${memberId}`], ['DELETE', `/api/groups/${groupId}`],
    ['GET', '/api/rtc/room-occupancies'],
  ]) {
    const response = await serve(new Request('lycan://app' + path, { method, ...(['POST', 'PUT'].includes(method) ? { body: '{}' } : {}) }));
    assert.equal(response.status, 201, `${method} ${path}`);
    assert.equal(forwarded.at(-1).options.headers.Authorization, 'Bearer test-session');
  }
  for (const [method, path] of [
    ['GET', `/api/groups/${groupId}/candidates?search=demo&offset=0`],
    ['POST', `/api/groups/${groupId}/invite-code`], ['POST', `/api/groups/${groupId}/invite-code/refresh`],
    ['POST', `/api/groups/${groupId}/members`], ['GET', `/api/groups/${groupId}/invite-code`],
    ['POST', `/api/groups/${groupId}/candidates`], ['DELETE', `/api/groups/${groupId}/members/not-a-uuid`]]) {
    assert.equal((await serve(new Request('lycan://app' + path, { method }))).status, 404);
  }
  assert.equal((await serve(new Request(`lycan://app/api/groups/${groupId}`, { method: 'PUT', body: 'x'.repeat(3 * 1024 * 1024 + 1) }))).status, 413);
});


test('服主恢复失败保留凭据，成功只在主进程保存并移除响应中的令牌', async () => {
  const token = 'r'.repeat(43);
  const saved = [];
  let cleared = false;
  let success = false;
  const { serve, forwarded } = proxyFixture({ loadSession: async () => null, sessionToken: null,
    saveSession: async (...args) => { saved.push(args); }, clearSession: async () => { cleared = true; },
    net: { fetch: async (url, options) => {
      forwarded.push({ url, options });
      return success ? Response.json({ sessionToken: token, user: { id: 'owner', nickname: '服主', avatar: '', administrator: true } })
        : Response.json({ detail: '链接无效' }, { status: 401 });
    } },
  });
  const request = () => new Request('lycan://app/api/auth/access/redeem', { method: 'POST', body: '{}' });
  assert.equal((await serve(request())).status, 401);
  assert.equal(cleared, false);
  assert.equal(saved.length, 0);
  success = true;
  const result = await serve(request());
  assert.equal((await result.json()).sessionToken, undefined);
  assert.deepEqual(saved, [[token, 'owner']]);
  assert.equal(forwarded[0].options.headers.Authorization, undefined);
});

test('注销成功清除当前会话，服主恢复不能覆盖已有登录', async () => {
  let cleared = false;
  const f = proxyFixture({ clearSession: async () => { cleared = true; } });
  assert.equal((await f.serve(new Request('lycan://app/api/auth/access/redeem', { method: 'POST', body: '{}' }))).status, 409);
  assert.equal(f.forwarded.length, 0);
  await f.serve(new Request('lycan://app/api/auth/account/close', { method: 'POST', body: '{}' }));
  assert.equal(cleared, true);
});


test('待使用链接的复用、复制与备注走明确的认证路由', async () => {
  const { serve, forwarded } = proxyFixture();
  const base = 'lycan://app/api/auth/access/links';
  const id = '/11111111-1111-4111-8111-111111111111';
  for (const [path, method] of [[base + '/invite', 'POST'], [base + id + '/url', 'GET'], [base + id + '/note', 'PUT']]) {
    assert.equal((await serve(new Request(path, { method }))).status, 201);
  }
  assert.equal(forwarded.length, 3);
  for (const request of forwarded) assert.equal(request.options.headers.Authorization, 'Bearer test-session');
  for (const suffix of ['/url', '/note', '/renew']) {
    assert.equal((await serve(new Request(base + id + suffix, { method: 'DELETE' }))).status, 404);
  }
  assert.equal(forwarded.length, 3);
});


test('本地录像路由不读取会话或访问服务器，关闭期间拒绝新预览', async () => {
  const library = {};
  let calls = 0;
  const serveRecordingMedia = async (request, currentLibrary) => {
    assert.equal(currentLibrary, library);
    assert.equal(request.headers.get('Range'), 'bytes=20-');
    calls++;
    return new Response('preview', { status: 206 });
  };
  const dependencies = { closing: false, recording: { library }, serveRecordingMedia,
    loadSession: () => { throw new Error('must not read credentials'); } };
  const f = proxyFixture(dependencies);
  const request = new Request('lycan://app/recordings/11111111-1111-4111-8111-111111111111', { headers: { Range: 'bytes=20-' } });
  assert.equal((await f.serve(request)).status, 206);
  assert.equal(f.forwarded.length, 0);
  assert.equal((await proxyFixture({ ...dependencies, closing: true }).serve(request)).status, 503);
  assert.equal((await f.serve(new Request('lycan://other/recordings/test'))).status, 403);
  assert.equal(calls, 1);
});


test('媒体分段请求保留 Range、认证、取消与 206 响应，不先缓冲完整文件', async () => {
  let forwarded;
  const chunk = new Uint8Array([2, 3, 4]);
  const { serve } = proxyFixture({ net: { fetch: async (url, options) => {
    forwarded = { url, options };
    return new Response(chunk, { status: 206, headers: { 'Content-Type': 'video/mp4', 'Content-Length': '3',
      'Content-Range': 'bytes 2-4/1000', 'Accept-Ranges': 'bytes' } });
  } } });
  const path = '/api/groups/11111111-1111-4111-8111-111111111111/files/22222222-2222-4222-8222-222222222222/media';
  const controller = new AbortController();
  const response = await serve(new Request('lycan://app' + path, { headers: { Range: 'bytes=2-4' }, signal: controller.signal }));
  assert.equal(forwarded.options.headers.Range, 'bytes=2-4');
  assert.equal(forwarded.options.headers.Authorization, 'Bearer test-session');
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('Content-Range'), 'bytes 2-4/1000');
  assert.equal(response.headers.get('Accept-Ranges'), 'bytes');
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), chunk);
  controller.abort(); assert.equal(forwarded.options.signal.aborted, true);
  assert.equal((await serve(new Request('lycan://app' + path + '/extra'))).status, 404);
  assert.equal((await serve(new Request('lycan://app' + path, { method: 'DELETE' }))).status, 404);
});

test('封面接口只开放读取，完整透传无封面的 204 与范围失败 416', async () => {
  let status = 204;
  const { serve } = proxyFixture({ net: { fetch: async () => new Response(null, { status,
    headers: status === 416 ? { 'Content-Range': 'bytes */10' } : {} }) } });
  const path = '/api/groups/11111111-1111-4111-8111-111111111111/files/22222222-2222-4222-8222-222222222222/thumbnail';
  assert.equal((await serve(new Request('lycan://app' + path))).status, 204);
  status = 416;
  const response = await serve(new Request('lycan://app' + path.replace('thumbnail', 'media')));
  assert.equal(response.status, 416);
  assert.equal(response.headers.get('Content-Range'), 'bytes */10');
});

test('群聊图片缩略图仅代理固定 GET 路径并携带当前会话', async () => {
  const { serve, forwarded } = proxyFixture();
  const path = '/api/groups/11111111-1111-4111-8111-111111111111/attachments/22222222-2222-4222-8222-222222222222/thumbnail';
  await serve(new Request('lycan://app' + path));
  assert.equal(new URL(forwarded[0].url).pathname, path);
  assert.equal(forwarded[0].options.headers.Authorization, 'Bearer test-session');
  assert.equal((await serve(new Request('lycan://app' + path, { method: 'POST' }))).status, 404);
  assert.equal((await serve(new Request('lycan://app' + path + '/extra'))).status, 404);
  assert.equal(forwarded.length, 1);
});


test('兼容视频仅主动 POST 转换，状态查询与分段播放使用固定认证路由', async () => {
  const { serve, forwarded } = proxyFixture();
  const path = '/api/groups/11111111-1111-4111-8111-111111111111/files/22222222-2222-4222-8222-222222222222/preview';
  for (const method of ['POST', 'GET']) {
    assert.equal((await serve(new Request('lycan://app' + path, { method }))).status, 201);
  }
  await serve(new Request('lycan://app' + path + '/media', { headers: { Range: 'bytes=12-34' } }));
  assert.equal(forwarded[2].options.headers.Range, 'bytes=12-34');
  assert.equal(forwarded[2].options.headers.Authorization, 'Bearer test-session');
  for (const [method, suffix] of [['DELETE', ''], ['POST', '/media'], ['GET', '/unexpected']]) {
    assert.equal((await serve(new Request('lycan://app' + path + suffix, { method }))).status, 404);
  }
});
