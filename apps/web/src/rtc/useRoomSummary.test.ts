import { afterEach, describe, expect, it, vi } from 'vitest';
import { effectScope, nextTick, ref, type EffectScope } from 'vue';
import { requestRoomSummary, type RtcRoomSummary } from './roomSummaryApi';
import { useRoomSummary } from './useRoomSummary';
import { ApiRequestError } from '../auth/authApi';

vi.mock('./roomSummaryApi', () => ({ requestRoomSummary: vi.fn() }));
const requestSummary = vi.mocked(requestRoomSummary);
const groupIdValue = '01b08c29-d1e5-4bca-987f-64946541e93b';
const otherGroupId = '42ec668d-aed7-48bf-9b0b-c40e2955e75f';
let scope: EffectScope | undefined;

afterEach(() => {
  scope?.stop();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function stubDocumentVisibility(initial: DocumentVisibilityState) {
  let visibilityState = initial;
  const documentStub = new EventTarget();
  Object.defineProperty(documentStub, 'visibilityState', { get: () => visibilityState });
  vi.stubGlobal('document', documentStub);
  return (next: DocumentVisibilityState) => {
    visibilityState = next;
    documentStub.dispatchEvent(new Event('visibilitychange'));
  };
}

describe('Vue 房间摘要生命周期', () => {
  it('短暂错误保留名单，过期或失去权限后清除；重新选群不会恢复过期数据', async () => {
    vi.useFakeTimers();
    const group = ref(groupIdValue);
    const member = { participantCount: 1, participants: [{ participantIdentity: 'user-a', displayName: '成员A' }] };
    requestSummary.mockResolvedValueOnce(member).mockRejectedValue(new Error('offline'));
    scope = effectScope();
    const { summary } = scope.run(() => useRoomSummary(group, ref(true)))!;
    await nextTick();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(summary.value).toEqual(member);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(summary.value).toBeNull();
    requestSummary.mockResolvedValueOnce(member);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(summary.value).toEqual(member);
    requestSummary.mockRejectedValueOnce(new ApiRequestError(403, 'FORBIDDEN', '无权限'));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(summary.value).toBeNull();
    group.value = otherGroupId;
    await nextTick();
    group.value = groupIdValue;
    await nextTick();
    expect(summary.value).toBeNull();
  });

  it('收到退群通知后，正在查询的响应不能重新写入预览', async () => {
    let complete!: (summary: RtcRoomSummary) => void;
    requestSummary.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    scope = effectScope();
    const { summary, forget } = scope.run(() => useRoomSummary(ref(groupIdValue), ref(true)))!;
    forget(groupIdValue);
    complete({ participantCount: 1, participants: [{ participantIdentity: 'user-a', displayName: '成员A' }] });
    await nextTick();
    expect(summary.value).toBeNull();
    expect(requestSummary.mock.calls[0][1].aborted).toBe(true);
  });
  it('慢请求超时后显示查询失败，五秒后仍能重新获取当前摘要', async () => {
    vi.useFakeTimers();
    requestSummary.mockRejectedValueOnce(new DOMException('请求超时', 'TimeoutError'));
    requestSummary.mockResolvedValue({ participantCount: 0, participants: [] });
    const onError = vi.fn();
    scope = effectScope();
    const { summary } = scope.run(() => useRoomSummary(ref(groupIdValue), ref(true), onError))!;
    await nextTick();
    expect(summary.value).toBeNull();
    expect(onError).toHaveBeenLastCalledWith('暂时无法查询当前语音成员');
    expect(requestSummary.mock.calls[0][1].aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(requestSummary).toHaveBeenCalledTimes(2);
    expect(summary.value).toEqual({ participantCount: 0, participants: [] });
    expect(onError).toHaveBeenLastCalledWith(null);
  });

  it('切换群组后忽略迟到的旧摘要', async () => {
    let finishOld!: (summary: RtcRoomSummary) => void;
    requestSummary.mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }));
    requestSummary.mockResolvedValue({ participantCount: 1, participants: [{ participantIdentity: 'user-new', displayName: '新房间成员' }] });
    const groupId = ref(groupIdValue);
    scope = effectScope();
    const { summary } = scope.run(() => useRoomSummary(groupId, ref(true)))!;
    const oldSignal = requestSummary.mock.calls[0][1];
    groupId.value = otherGroupId;
    await nextTick();
    await nextTick();
    expect(oldSignal.aborted).toBe(true);
    expect(summary.value?.participants[0].displayName).toBe('新房间成员');
    finishOld({ participantCount: 1, participants: [{ participantIdentity: 'user-old', displayName: '旧房间成员' }] });
    await nextTick();
    expect(summary.value?.participants[0].displayName).toBe('新房间成员');
  });

  it('入房后清除预览并停止后续轮询', async () => {
    vi.useFakeTimers();
    requestSummary.mockResolvedValue({ participantCount: 0, participants: [] });
    const enabled = ref(true);
    scope = effectScope();
    const { summary } = scope.run(() => useRoomSummary(ref(groupIdValue), enabled))!;
    await nextTick();
    expect(summary.value?.participantCount).toBe(0);
    enabled.value = false;
    await nextTick();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(summary.value).toBeNull();
    expect(requestSummary).toHaveBeenCalledTimes(1);
    expect(requestSummary.mock.calls[0][1].aborted).toBe(true);
  });

  it('作用域销毁后取消请求且不接受迟到响应', async () => {
    vi.useFakeTimers();
    let finish!: (summary: RtcRoomSummary) => void;
    requestSummary.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    scope = effectScope();
    const { summary } = scope.run(() => useRoomSummary(ref(groupIdValue), ref(true)))!;
    scope.stop();
    expect(requestSummary.mock.calls[0][1].aborted).toBe(true);
    finish({ participantCount: 1, participants: [{ participantIdentity: 'user-late', displayName: '迟到成员' }] });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(summary.value).toBeNull();
    expect(requestSummary).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('页面隐藏时暂停轮询并在恢复可见后立即刷新', async () => {
    vi.useFakeTimers();
    const setVisibility = stubDocumentVisibility('visible');
    requestSummary.mockResolvedValue({ participantCount: 0, participants: [] });
    scope = effectScope();
    scope.run(() => useRoomSummary(ref(groupIdValue), ref(true)));
    await nextTick();
    expect(requestSummary).toHaveBeenCalledTimes(1);

    setVisibility('hidden');
    await nextTick();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(requestSummary).toHaveBeenCalledTimes(1);

    setVisibility('visible');
    await nextTick();
    expect(requestSummary).toHaveBeenCalledTimes(2);
  });

  it('可见页面每五秒刷新一次摘要', async () => {
    vi.useFakeTimers();
    stubDocumentVisibility('visible');
    requestSummary.mockResolvedValue({ participantCount: 0, participants: [] });
    scope = effectScope();
    scope.run(() => useRoomSummary(ref(groupIdValue), ref(true)));
    await nextTick();

    await vi.advanceTimersByTimeAsync(4_999);
    expect(requestSummary).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(requestSummary).toHaveBeenCalledTimes(2);
  });

  it('五秒内切回先复用该群摘要，到原刷新时间再请求', async () => {
    vi.useFakeTimers();
    const groupId = ref(groupIdValue);
    const enabled = ref(true);
    const first = { participantCount: 1, participants: [{ participantIdentity: 'user-first', displayName: '第一群' }] };
    const second = { participantCount: 0, participants: [] };
    requestSummary.mockResolvedValueOnce(first).mockResolvedValue(second);
    scope = effectScope();
    const { summary } = scope.run(() => useRoomSummary(groupId, enabled))!;
    await nextTick();
    await vi.advanceTimersByTimeAsync(1_000);
    groupId.value = otherGroupId;
    await nextTick();
    enabled.value = false;
    await nextTick();
    expect(summary.value).toBeNull();
    await vi.advanceTimersByTimeAsync(1_000);
    groupId.value = groupIdValue;
    enabled.value = true;
    await nextTick();
    expect(summary.value).toEqual(first);
    expect(requestSummary).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(requestSummary).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(requestSummary).toHaveBeenCalledTimes(3);
    expect(summary.value).toEqual(second);
  });

  it('离房完成触发立即查询，取消旧等待且迟到快照不能返回', async () => {
    vi.useFakeTimers();
    stubDocumentVisibility('visible');
    let finishOld!: (summary: RtcRoomSummary) => void;
    requestSummary.mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }));
    requestSummary.mockResolvedValue({ participantCount: 0, participants: [] });
    const refreshVersion = ref(0);
    scope = effectScope();
    const { summary } = scope.run(() => useRoomSummary(ref(groupIdValue), ref(true), undefined, refreshVersion))!;
    const oldSignal = requestSummary.mock.calls[0][1];
    refreshVersion.value++;
    await nextTick();
    await nextTick();
    expect(requestSummary).toHaveBeenCalledTimes(2);
    expect(oldSignal.aborted).toBe(true);
    finishOld({ participantCount: 1, participants: [{ participantIdentity: 'user-self', displayName: '旧成员' }] });
    await nextTick();
    expect(summary.value?.participantCount).toBe(0);
    expect(vi.getTimerCount()).toBe(1);
  });
});
