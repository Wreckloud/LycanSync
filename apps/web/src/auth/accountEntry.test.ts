import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, test, vi } from 'vitest';

const script = readFileSync(new URL('../../../../services/api/src/main/resources/account/join.js', import.meta.url), 'utf8');
const token = 'a'.repeat(43);

function entry(fetchMock: ReturnType<typeof vi.fn>, hash = `#token=${token}`) {
  const elements = Object.fromEntries(['status', 'open', 'retry', 'error', 'server', 'download', 'instruction', 'registration', 'title', 'kind']
    .map((id) => [id, { textContent: '', disabled: id === 'open', hidden: id === 'retry' || id === 'registration', open: false,
      listeners: {} as Record<string, () => void | Promise<void>>,
      addEventListener(event: string, callback: () => void | Promise<void>) { this.listeners[event] = callback; } }]));
  const location = { hash, host: 'friends.example', origin: 'https://friends.example', href: '' };
  elements.title.textContent = '打开 LycanSync';
  const document = { title: 'LycanSync · 邀请与登录', getElementById: (id: string) => elements[id] };
  const events: Record<string, () => void | Promise<void>> = {};
  const window = { addEventListener: (name: string, callback: () => void | Promise<void>) => { events[name] = callback; } };
  runInNewContext(script, { window, document, location, fetch: fetchMock, URLSearchParams, AbortSignal, AbortController, Error });
  return { elements, location, document, changeHash: (hash: string) => { location.hash = hash; return events.hashchange!(); } };
}

function preview(kind = 'INVITE', status = 'PENDING') {
  return Response.json({ kind, status, serverName: '朋友的小队' });
}

describe('浏览器账号入口', () => {
  test('复用网页时立即恢复默认标题，新链接不完整或检查失败都不显示旧队伍', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(preview('ACTIVATE')).mockRejectedValueOnce(new Error('offline'));
    const state = entry(fetchMock);
    await vi.waitFor(() => expect(state.elements.title.textContent).toBe('朋友的小队'));
    await state.changeHash('#token=bad');
    expect(state.elements.status.textContent).toContain('链接不完整');
    expect(state.elements.open.disabled).toBe(true);
    expect(state.document.title).toBe('LycanSync · 邀请与登录');
    expect(state.elements.title.textContent).toBe('打开 LycanSync');
    expect(state.elements.kind.textContent).toBe('');
    await state.changeHash('#group=Room-Only-Code01');
    state.elements.registration.open = true;
    state.elements.open.listeners.click();
    const checking = state.changeHash(`#token=${token}`);
    expect(state.elements.title.textContent).toBe('打开 LycanSync');
    expect(state.elements.registration.hidden).toBe(true);
    expect(state.elements.registration.open).toBe(false);
    expect(state.elements.instruction.textContent).toBe('');
    await checking;
    expect(state.document.title).toBe('LycanSync · 邀请与登录');
    expect(state.elements.open.disabled).toBe(true);
  });

  test('服主登录链接仅预览，失效后提示回服务器终端且不能打开应用', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(preview('OWNER_LOGIN')).mockResolvedValue(preview('OWNER_LOGIN', 'REVOKED'));
    const state = entry(fetchMock);
    await vi.waitFor(() => expect(state.elements.kind.textContent).toContain('服主登录'));
    expect(state.elements.open.disabled).toBe(false);
    await state.changeHash(`#token=${'b'.repeat(43)}`);
    expect(state.elements.open.disabled).toBe(true);
    expect(state.elements.status.textContent).toContain('服务器终端重新生成');
    expect(fetchMock.mock.calls.map(call => call[0])).toEqual(['/api/auth/access/preview', '/api/auth/access/preview']);
  });

  test('普通成员的链接可以打开入群确认，浏览器不调用注册接口', () => {
    const fetchMock = vi.fn();
    const group = 'Room-Only-Code01';
    const { elements, location } = entry(fetchMock, `#group=${group}`);
    expect(elements.status.textContent).toContain('本服账号');
    expect(elements.registration.hidden).toBe(false);
    expect(elements.registration.open).toBe(false);
    expect(elements.instruction.textContent).toBe('');
    expect(elements.open.disabled).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    elements.open.listeners.click();
    expect(elements.instruction.textContent).toContain('「＋」→「加入群聊」');
    expect(location.href).toBe(`lycansync://access?server=https%3A%2F%2Ffriends.example#group=${group}`);
  });

  test('只有可用的新人邀请才提示注册后直接进群', async () => {
    const invite = { kind: 'INVITE', serverName: '朋友的小队', groupName: '周末联机' };
    const state = entry(vi.fn().mockResolvedValueOnce(Response.json({ ...invite, status: 'PENDING' }))
      .mockResolvedValueOnce(Response.json({ ...invite, status: 'EXPIRED' })));
    await vi.waitFor(() => expect(state.elements.open.disabled).toBe(false));
    expect(state.document.title).toBe('LycanSync · 新人邀请');
    expect(state.elements.status.textContent).toContain('注册后直接加入「周末联机」');
    await state.changeHash(`#token=${'b'.repeat(43)}`);
    expect(state.elements.status.textContent).toContain('已过期');
    expect(state.elements.status.textContent).not.toContain('周末联机');
    state.elements.download.listeners.click();
    expect(state.elements.instruction.textContent).toBe('');
    expect(state.elements.open.disabled).toBe(true);
  });

  test('同一网页从旧链接切到新恢复链接，重新检查并使用新凭据唤起', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(preview('ACTIVATE', 'COMPLETED'))
      .mockResolvedValue(preview('RECOVERY'));
    const state = entry(fetchMock);
    await vi.waitFor(() => expect(state.elements.status.textContent).toContain('已使用'));
    await state.changeHash(`#token=${'c'.repeat(43)}`);
    expect(state.elements.open.disabled).toBe(false);
    expect(state.elements.kind.textContent).toContain('恢复登录');
    state.elements.open.listeners.click();
    expect(state.location.href).toContain(`#token=${'c'.repeat(43)}`);
    expect(fetchMock).toHaveBeenLastCalledWith('/api/auth/access/preview', expect.objectContaining({
      body: JSON.stringify({ token: 'c'.repeat(43) }),
    }));
  });

  test.each(['response', 'error'])('换链接中断旧检查，迟到%s不覆盖新链接状态', async result => {
    let complete!: (response: Response) => void;
    let fail!: (error: Error) => void;
    const old = new Promise<Response>((resolve, reject) => { complete = resolve; fail = reject; });
    const fetchMock = vi.fn().mockReturnValueOnce(old).mockResolvedValue(preview('RECOVERY'));
    const state = entry(fetchMock);
    const previousSignal = fetchMock.mock.calls[0]![1].signal as AbortSignal;
    await state.changeHash(`#token=${'d'.repeat(43)}`);
    expect(previousSignal.aborted).toBe(true);
    if (result === 'response') complete(preview('ACTIVATE', 'COMPLETED'));
    else fail(new Error('旧请求失败'));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(state.elements.status.textContent).toContain('恢复登录后');
    expect(state.elements.error.textContent).toBe('');
    expect(state.elements.open.disabled).toBe(false);
  });

  test('片段已变化但尚未核验时禁止唤起；非法片段不发请求', async () => {
    const fetchMock = vi.fn().mockResolvedValue(preview());
    const state = entry(fetchMock);
    await vi.waitFor(() => expect(state.elements.open.disabled).toBe(false));
    state.location.hash = '#token=invalid';
    state.elements.open.listeners.click();
    expect(state.location.href).toBe('');
    await state.changeHash('#token=invalid');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(state.elements.open.disabled).toBe(true);
    expect(state.elements.status.textContent).toContain('链接不完整');
  });

  test.each([
    ['ACTIVATE', '激活服务器', '首次激活服主'],
    ['OWNER_LOGIN', '服主登录', '服主登录'],
    ['INVITE', '注册邀请', '更多'],
    ['RECOVERY', '恢复登录', '更多'],
  ])('%s 沿用同一页面并显示对应操作', async (kind, label, manualEntry) => {
    const fetchMock = vi.fn().mockResolvedValue(preview(kind));
    const { elements, location, document } = entry(fetchMock);
    expect(elements.open.disabled).toBe(true);
    await vi.waitFor(() => expect(elements.open.disabled).toBe(false));
    expect(elements.title.textContent).toBe('朋友的小队');
    expect(document.title).toBe(`LycanSync · ${label}`);
    elements.download.listeners.click();
    expect(elements.instruction.textContent).toContain('安装完成后');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/auth/access/preview', expect.objectContaining({ credentials: 'omit', cache: 'no-store' }));
    elements.open.listeners.click();
    expect(elements.instruction.textContent).toContain(`「${manualEntry}」`);
    expect(location.href).toBe(`lycansync://access?server=https%3A%2F%2Ffriends.example#token=${token}`);
  });

  test.each(['COMPLETED', 'EXPIRED', 'REVOKED'])('%s 链接可以下载但不能发起激活', async (status) => {
    const { elements, location } = entry(vi.fn().mockResolvedValue(preview('INVITE', status)));
    await vi.waitFor(() => expect(elements.status.textContent).not.toBe('正在检查链接…'));
    expect(elements.open.disabled).toBe(true);
    elements.open.listeners.click();
    expect(location.href).toBe('');
  });

  test('缺失或非法凭据不请求服务器', () => {
    const fetchMock = vi.fn();
    const { elements } = entry(fetchMock, '#token=invalid');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(elements.open.disabled).toBe(true);
    expect(elements.status.textContent).toContain('链接不完整');
  });

  test('连接失败可重新检查，恢复后清除错误', async () => {
    const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue(preview());
    const { elements } = entry(fetchMock);
    await vi.waitFor(() => expect(elements.retry.hidden).toBe(false));
    expect(elements.open.disabled).toBe(true);
    expect(elements.error.textContent).toBe('无法连接服务器，请检查网络后重试。');
    await elements.retry.listeners.click();
    expect(elements.open.disabled).toBe(false);
    expect(elements.error.textContent).toBe('');
    expect(elements.retry.hidden).toBe(true);
  });

  test('业务错误保留说明，未知响应不能开放操作', async () => {
    const { elements } = entry(vi.fn().mockResolvedValue(Response.json({ detail: '链接不存在' }, { status: 404 })));
    await vi.waitFor(() => expect(elements.error.textContent).toBe('链接不存在'));
    const invalid = entry(vi.fn().mockResolvedValue(Response.json({ status: 'PENDING' })));
    await vi.waitFor(() => expect(invalid.elements.error.textContent).toContain('无法确认'));
    expect(invalid.elements.open.disabled).toBe(true);
  });

  test('代理返回 HTML 时说明服务器异常，不伪报网络断开', async () => {
    const { elements } = entry(vi.fn().mockResolvedValue(new Response('<html>Bad Gateway</html>', { status: 502 })));
    await vi.waitFor(() => expect(elements.error.textContent).toBe('服务器暂时无法检查链接，请稍后重试。'));
    expect(elements.open.disabled).toBe(true);
    expect(elements.retry.hidden).toBe(false);
  });
});
