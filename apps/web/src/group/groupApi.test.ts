import { afterEach, describe, expect, test, vi } from 'vitest';
import { createGroup, findGroups, nextPresenceWaitRequest, updateGroup, waitForGroupPresenceChanges, type GroupSummary } from './groupApi';

describe('group presence change waiting API', () => {
  afterEach(() => vi.unstubAllGlobals());

  test('仅用同一份群列表接收 304，列表替换或旧服务未返回校验值时仍取完整列表', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json([{ id: 'one' }], { headers: { ETag: '"first"' } }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(Response.json([{ id: 'two' }]));
    vi.stubGlobal('fetch', fetchMock);
    const signal = new AbortController().signal;
    const first = await findGroups(signal);
    expect(await findGroups(signal, first)).toBe(first);
    const replaced = await findGroups(signal, [...first]);
    expect(replaced).toEqual([]);
    expect(await findGroups(signal, replaced)).toEqual([{ id: 'two' }]);
    expect(fetchMock.mock.calls.map(([, init]) => init.headers.get('If-None-Match')))
      .toEqual([null, '"first"', null, null]);
  });

  test('群资料仅发送改动字段，旧服群主仍可提交完整资料', async () => {
    const original: GroupSummary = { id: 'team', name: '小队', description: '周六', avatar: 'old', role: 'OWNER',
      memberCount: 2, createdAt: '2026-12-24', updatedAt: '2026-12-24' };
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(original));
    vi.stubGlobal('fetch', fetchMock);
    const group = { ...original, membersCanEditProfile: true };
    await updateGroup(group, '小队', '周六', 'new');
    await updateGroup(group, '小队', '周六', 'old');
    await updateGroup(original, '小队', '周六', '');
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { avatar: 'new' }, {}, { name: '小队', description: '周六', avatar: '' },
    ]);
  });

  test('创建群组的空正文 413 使用统一错误文案，不返回默认群组', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 413 })));
    await expect(createGroup('开黑', '', 'data:image/png;base64,abc')).rejects.toMatchObject({
      status: 413, code: 'REQUEST_TOO_LARGE', message: '提交的内容过大，请缩小图片或减少内容后重试。',
    });
  });

  test('sends only the group cursor and client waiter identity to the fixed endpoint', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      serverInstanceId: '5c2a4eef-5d3b-46c6-a442-06345a8756fd', version: 4, changed: true,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    const waiter = nextPresenceWaitRequest();
    const controller = new AbortController();

    const response = await waitForGroupPresenceChanges('group-id', waiter.clientId, waiter.requestId,
      { serverInstanceId: '94eb5687-3dc2-4fc0-a2b0-c6b575f0d0b2', version: 3 }, controller.signal);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const parsed = new URL(url, 'http://localhost');
    expect(parsed.pathname).toBe('/api/groups/group-id/presence-changes');
    expect(parsed.searchParams.get('clientId')).toBe(waiter.clientId);
    expect(parsed.searchParams.get('requestId')).toBe(String(waiter.requestId));
    expect(parsed.searchParams.get('serverInstanceId')).toBe('94eb5687-3dc2-4fc0-a2b0-c6b575f0d0b2');
    expect(parsed.searchParams.get('version')).toBe('3');
    expect(new Headers(init.headers).get('Authorization')).toBeNull();
    expect(response).toEqual({ serverInstanceId: '5c2a4eef-5d3b-46c6-a442-06345a8756fd', version: 4, changed: true });
  });
});
