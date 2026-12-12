import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, ref, type EffectScope } from 'vue';
import { ApiRequestError, authRequest } from '../auth/authApi';
import { type AccessLinkRecord } from '../auth/accountAccess';
import { useMemberAccess, type MemberAccessMode } from './useMemberAccess';

vi.mock('../auth/authApi', async importOriginal => ({
  ...await importOriginal<typeof import('../auth/authApi')>(), authRequest: vi.fn(),
}));
const request = vi.mocked(authRequest);
const member = { id: 'member-a', nickname: '朋友', avatar: '', administrator: false };
const url = 'https://example.com/access#token=private';
const notice = vi.fn();
let scope: EffectScope;
let visibility: string;
let events: EventTarget;
let serverLinks: AccessLinkRecord[];

function link(overrides: Partial<AccessLinkRecord> = {}): AccessLinkRecord {
  return { id: 'link-a', kind: 'INVITE', targetId: null, note: '朋友', createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(), consumedAt: null, revokedAt: null,
    resultUserId: null, lastFailure: null, ...overrides };
}
async function settle() { for (let count = 0; count < 8; count++) await Promise.resolve(); }
async function open(active = ref(true), mode: MemberAccessMode = 'links') {
  scope = effectScope();
  const state = scope.run(() => useMemberAccess(active, mode, notice))!;
  await settle();
  return { state, active };
}
function setVisibility(value: string) {
  visibility = value;
  events.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  vi.useFakeTimers();
  request.mockReset(); notice.mockReset();
  visibility = 'visible';
  events = new EventTarget();
  vi.stubGlobal('document', { get visibilityState() { return visibility; },
    addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events) });
  vi.stubGlobal('window', {});
  vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
  serverLinks = [link()];
  request.mockImplementation(async (path, method) => {
    if (path.endsWith('/status')) return { status: 'PENDING' };
    if (method === 'POST' || path.endsWith('/url')) return { url, record: link() };
    if (method === 'DELETE' || method === 'PUT') return undefined;
    return path.startsWith('access/members') ? [member] : serverLinks;
  });
});
afterEach(() => {
  scope?.stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('成员访问链接', () => {
  it('只展开时查询详情，切换或收起后丢弃迟到的账号资料', async () => {
    serverLinks.push(link({ id: 'link-b' }));
    const { state } = await open();
    expect(request.mock.calls.some(([path]) => path.endsWith('/details'))).toBe(false);
    let finish!: (value: { creatorNickname: string; usedBy: null }) => void;
    request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const first = state.loadDetails('link-a');
    const firstSignal = request.mock.calls.at(-1)?.[3];
    request.mockResolvedValueOnce({ creatorNickname: '第二条创建人', usedBy: null });
    await state.loadDetails('link-b');
    expect(firstSignal?.aborted).toBe(true);
    finish({ creatorNickname: '第一条创建人', usedBy: null });
    await first;
    expect(state.expandedId.value).toBe('link-b');
    expect(state.details.value?.creatorNickname).toBe('第二条创建人');
    state.collapseDetails();
    expect(state.details.value).toBeNull();
  });

  it('开窗仅调用全服邀请专用接口，显式生成才调用通用创建', async () => {
    serverLinks = [link({ inviteGroupId: 'group' })];
    const { state } = await open(ref(true), 'invite');
    expect(state.generatedUrl.value).toBe(url);
    expect(request).toHaveBeenCalledExactlyOnceWith('access/links/invite', 'POST', undefined, expect.any(AbortSignal));
    await state.generate('INVITE');
    expect(request).toHaveBeenCalledWith('access/links', 'POST', { kind: 'INVITE', targetId: null, note: '' }, expect.any(AbortSignal));
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
    expect(notice).not.toHaveBeenCalled();
    expect(await state.copyLink()).toBe(true);
    expect(notice).toHaveBeenCalledWith('邀请链接已复制。');
  });

  it('没有可用邀请时只生成，手动复制时重新核对链接', async () => {
    serverLinks = [];
    const { state } = await open(ref(true), 'invite');
    await settle();
    expect(state.generatedUrl.value).toBe(url);
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
    expect(notice).not.toHaveBeenCalled();
    expect(request.mock.calls.filter(([, method]) => method === 'POST')).toHaveLength(1);
    request.mockClear();
    expect(await state.copyLink()).toBe(true);
    expect(request).toHaveBeenCalledExactlyOnceWith('access/links/link-a/url', 'GET', undefined, expect.any(AbortSignal));
    expect(navigator.clipboard.writeText).toHaveBeenCalledExactlyOnceWith(url);
  });

  it('旧链接不能还原时不自动重新生成', async () => {
    const { state } = await open();
    request.mockImplementation(async () => ({ record: link(), url: null }));
    expect(await state.copyLink('link-a')).toBe(false);
    expect(state.error.value).toContain('旧链接');
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
    expect(request.mock.calls.filter(([, method]) => method === 'POST')).toHaveLength(0);
  });

  it('修改备注只写备注，保留链接与有效期', async () => {
    const { state } = await open(ref(true), 'invite');
    await state.generate('INVITE');
    const expiry = state.generatedRecord.value!.expiresAt;
    request.mockClear();
    expect(await state.saveNote('link-a', '  给朋友  ')).toBe(true);
    expect(request).toHaveBeenCalledExactlyOnceWith('access/links/link-a/note', 'PUT', { note: '  给朋友  ' }, expect.any(AbortSignal));
    expect(state.generatedRecord.value).toMatchObject({ note: '给朋友', expiresAt: expiry });
    expect(state.generatedUrl.value).toBe(url);
  });

  it('复制失败保留手动复制入口，不谎报成功', async () => {
    vi.mocked(navigator.clipboard.writeText).mockRejectedValue(new Error('denied'));
    const { state } = await open(ref(true), 'invite');
    await state.generate('INVITE');
    expect(state.generatedUrl.value).toBe(url);
    expect(state.error.value).toBe('');
    expect(await state.copyLink()).toBe(false);
    expect(state.error.value).toBe('复制失败，请选择链接手动复制。');
    expect(notice).not.toHaveBeenCalled();
  });

  it('桌面复制失败不走浏览器替代路径', async () => {
    vi.stubGlobal('window', { lycanDesktop: { copyText: vi.fn().mockRejectedValue(new Error('denied')) } });
    const { state } = await open(ref(true), 'invite');
    await state.generate('INVITE');
    expect(window.lycanDesktop!.copyText).not.toHaveBeenCalled();
    expect(await state.copyLink()).toBe(false);
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
    expect(state.error.value).toContain('复制失败');
  });

  it('链接失效后不再展示或复制缓存地址', async () => {
    const { state } = await open(ref(true), 'invite');
    await state.generate('INVITE');
    request.mockRejectedValueOnce(new ApiRequestError(409, 'INVALID_REQUEST', '链接已失效'))
      .mockResolvedValueOnce({ status: 'COMPLETED' });
    vi.mocked(navigator.clipboard.writeText).mockClear();
    expect(await state.copyLink()).toBe(false);
    expect(state.generatedUrl.value).toBe('');
    expect(state.endedInvitation.value).toBe('已使用');
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
  });

  it('分类查询由服务器过滤，切换分类重置分页', async () => {
    const { state } = await open();
    state.viewRecords(100);
    state.filter.value = 'USED'; await settle();
    expect(state.hasMore.value).toBe(false);
    expect(request).toHaveBeenLastCalledWith('access/links?offset=0&status=USED', 'GET', undefined, expect.any(AbortSignal));
  });

  it('分类切换后忽略旧查询的迟到结果', async () => {
    const { state } = await open();
    let finish!: (records: AccessLinkRecord[]) => void;
    request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const previous = state.refresh();
    serverLinks = [];
    state.filter.value = 'REVOKED'; await settle();
    finish([link()]); await previous;
    expect(state.links.value).toEqual([]);
  });

  it('滚动追加不清空前段，停留只核对当前段，回滚时再查前段', async () => {
    serverLinks = Array.from({ length: 100 }, (_, index) => link({ id: `link-${index}` }));
    const { state } = await open();
    const firstPage = serverLinks;
    let finish!: (records: AccessLinkRecord[]) => void;
    request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const background = state.refresh();
    serverLinks = [link({ id: 'next-page' })];

    await state.refresh(true);
    expect(state.links.value).toHaveLength(101);
    finish(firstPage); await background;
    state.viewRecords(100);
    request.mockClear();
    await vi.advanceTimersByTimeAsync(5000);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenLastCalledWith('access/links?offset=100&status=PENDING', 'GET', undefined, expect.any(AbortSignal));
    expect(state.links.value.at(-1)?.id).toBe('next-page');
    serverLinks = firstPage;
    state.viewRecords(0); await settle();
    expect(request).toHaveBeenLastCalledWith('access/links?offset=0&status=PENDING', 'GET', undefined, expect.any(AbortSignal));
    expect(state.links.value).toHaveLength(101);
  });

  it('满批探明末尾后，定时核对同一批不再次触发空读，末条变化再允许追加', async () => {
    serverLinks = Array.from({ length: 100 }, (_, index) => link({ id: String(index) }));
    const { state } = await open();
    expect(state.hasMore.value).toBe(true);
    request.mockResolvedValueOnce([]);
    await state.refresh(true);
    expect(state.hasMore.value).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(state.hasMore.value).toBe(false);
    serverLinks = [link({ id: 'new' }), ...serverLinks.slice(0, 99)];
    await state.refresh();
    expect(state.hasMore.value).toBe(true);
  });

  it('从已撤销分类重新生成后只刷新一次待使用列表', async () => {
    const { state } = await open();
    serverLinks = [link({ revokedAt: new Date().toISOString() })];
    state.filter.value = 'REVOKED'; await settle();
    request.mockImplementation(async (path, method) => {
      if (method === 'POST') {
        serverLinks = [link({ id: 'renewed-link' })];
        return { record: serverLinks[0], url };
      }
      if (path.endsWith('/url')) return { record: serverLinks[0], url };
      return serverLinks;
    });
    request.mockClear();

    expect(await state.generate('INVITE', 'link-a')).toBe(true);

    const listReads = request.mock.calls.filter(([path, method]) => path.startsWith('access/links?') && method === 'GET');
    expect(state.filter.value).toBe('PENDING');
    expect(state.links.value[0].id).toBe('renewed-link');
    expect(request.mock.calls.filter(([, method]) => method === 'POST')).toHaveLength(1);
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
    expect(notice).not.toHaveBeenCalled();
    expect(listReads).toHaveLength(1);
  });

  it('待使用记录每五秒刷新，隐藏后停止，恢复可见立即查询', async () => {
    const { state } = await open();
    state.note.value = '正在编辑'; request.mockClear();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(request).toHaveBeenCalledTimes(1);
    expect(state.note.value).toBe('正在编辑');
    setVisibility('hidden'); request.mockClear();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(request).not.toHaveBeenCalled();
    setVisibility('visible'); await settle();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('空列表每三十秒刷新，列表失败不覆盖操作错误', async () => {
    serverLinks = [];
    const { state } = await open(); request.mockClear();
    await vi.advanceTimersByTimeAsync(29_999); expect(request).not.toHaveBeenCalled();
    request.mockRejectedValue(new Error('读取失败')); state.error.value = '复制失败';
    await vi.advanceTimersByTimeAsync(1);
    expect(state.recordsError.value).toContain('读取失败');
    expect(state.error.value).toBe('复制失败');
  });

  it('关闭窗口后迟到的生成结果不写剪贴板', async () => {
    const { state, active } = await open(ref(true), 'invite');
    let finish!: (result: unknown) => void;
    request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const generation = state.generate('INVITE');
    active.value = false; finish({ record: link({ id: 'late-link' }), url: 'https://example.com/access#token=late' }); await generation;
    expect(state.generatedRecord.value?.id).toBe('link-a');
    expect(state.generatedUrl.value).toBe(url);
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
  });

  it('恢复链接由确认操作生成，备注原样提交', async () => {
    const { state } = await open(ref(true), 'recovery');
    expect(request).not.toHaveBeenCalled();
    expect(await state.generate('RECOVERY')).toBe(false);
    state.target.value = member.id; state.note.value = '朋友 的恢复链接';
    await state.generate('RECOVERY', undefined, 'existing');
    expect(request).toHaveBeenCalledWith('access/links', 'POST', { kind: 'RECOVERY', targetId: member.id, note: '朋友 的恢复链接', replacesRecoveryId: 'existing' }, expect.any(AbortSignal));
    expect(state.generatedUrl.value).toBe(url);
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
    expect(notice).not.toHaveBeenCalled();
  });

  it.each([['COMPLETED', '已使用'], ['REVOKED', '已撤销'], ['EXPIRED', '已过期']])('只核对当前邀请，%s 后清空地址并等待手动生成', async (status, label) => {
    const { state } = await open(ref(true), 'invite');
    request.mockClear();
    request.mockResolvedValueOnce({ status });
    await vi.advanceTimersByTimeAsync(35000);
    expect(request).toHaveBeenCalledExactlyOnceWith('access/links/invite/link-a/status', 'GET', undefined, expect.any(AbortSignal));
    expect(state.generatedUrl.value).toBe('');
    expect(state.endedInvitation.value).toBe(label);
    expect(await state.copyLink()).toBe(false);
    await state.generate('INVITE');
    expect(state.generatedUrl.value).toBe(url);
    expect(state.endedInvitation.value).toBe('');
  });

  it('断网保留邀请，旧状态迟到不会清掉新链接，生成期间阻止重复点击', async () => {
    const { state } = await open(ref(true), 'invite');
    request.mockRejectedValueOnce(new Error('offline'));
    await state.refresh();
    expect(state.generatedUrl.value).toBe(url);
    expect(state.recordsError.value).toContain('检查网络');
    let finish!: (result: unknown) => void;
    request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = state.refresh();
    request.mockResolvedValueOnce({ record: link({ id: 'new' }), url: 'new-url' });
    const generating = state.generate('INVITE');
    expect(await state.generate('INVITE')).toBe(false);
    await generating;
    finish({ status: 'REVOKED' }); await pending;
    expect(state.generatedUrl.value).toBe('new-url');
    expect(state.recordsError.value).toBe('');
  });

  it('恢复入口不再定时拉取全服链接，恢复可见也不读取', async () => {
    await open(ref(true), 'recovery');
    await vi.advanceTimersByTimeAsync(30000);
    setVisibility('hidden'); setVisibility('visible');
    expect(request).not.toHaveBeenCalled();
  });

  it('开窗请求失败不自动重发，手动重试仍走复用接口', async () => {
    request.mockRejectedValueOnce(new TypeError('读取失败'));
    const { state } = await open(ref(true), 'invite');
    await vi.advanceTimersByTimeAsync(30000);
    expect(request).toHaveBeenCalledTimes(1);
    await state.prepareInvitation();
    expect(state.generatedUrl.value).toBe(url);
    expect(request.mock.calls.map(([path]) => path)).toEqual(['access/links/invite', 'access/links/invite']);
  });

  it('撤销当前链接后清理复制结果', async () => {
    const { state } = await open(ref(true), 'invite');
    await state.generate('INVITE'); notice.mockClear();
    await state.revoke('link-a');
    expect(state.generatedUrl.value).toBe('');
    expect(state.generatedRecord.value).toBeNull();
    expect(notice).not.toHaveBeenCalled();
  });

  it('销毁后停止刷新', async () => {
    await open(); scope.stop(); request.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    setVisibility('visible'); await settle();
    expect(request).not.toHaveBeenCalled();
  });
});
