import { expect, it, vi } from 'vitest';
import { ConnectionState, RemoteTrackPublication, Room, Track, TrackEvent, VideoQuality } from 'livekit-client';
import { startScreenShareReceiveProtection } from './screenShareReceiveProtection';
import { isScreenShareViewVisible, limitScreenShareReceiving, observeScreenShareView, readScreenShareViewing, refreshVisibleScreenShare,
  syncScreenShareViewing } from './screenShareViewing';

function viewing(layers?: VideoQuality[]) {
  const callbacks = new Map<Element, IntersectionObserverCallback>();
  const observerWindow = Object.assign(new EventTarget(), { IntersectionObserver: class {
    constructor(private callback: IntersectionObserverCallback) {}
    private element?: Element;
    observe(element: Element) { this.element = element; callbacks.set(element, this.callback); }
    disconnect() { if (this.element) callbacks.delete(this.element); }
  } });
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible', defaultView: observerWindow });
  const publication = new RemoteTrackPublication(Track.Kind.Video, {
    sid: 'screen', name: 'screen', type: 1, source: 3, simulcast: true, layers: layers?.map(quality => ({ quality })),
  } as never, true);
  const updates: unknown[] = [];
  publication.on(TrackEvent.UpdateSettings, (settings) => updates.push(settings));
  const element = () => ({ ownerDocument: page, getClientRects: () => [{}] }) as unknown as HTMLVideoElement;
  function visible(element: HTMLVideoElement, ...states: boolean[]) {
    callbacks.get(element)?.(states.map(isIntersecting => ({ target: element, isIntersecting }) as unknown as IntersectionObserverEntry), {} as IntersectionObserver);
  }
  function background(hidden: boolean) {
    page.visibilityState = hidden ? 'hidden' : 'visible';
    page.dispatchEvent(new Event('visibilitychange'));
  }
  return { page, observerWindow, publication, updates, element, visible, background, callbacks };
}

it('刷新沿用当前画质，关闭观看窗或取消刷新时只恢复仍可见的观看需求', async () => {
  vi.useFakeTimers();
  try {
    const main = viewing();
    const element = main.element();
    const view = observeScreenShareView(main.publication, element, VideoQuality.HIGH);
    const connection = new AbortController();
    expect(refreshVisibleScreenShare(main.publication, connection.signal)).toBe(true);
    expect(main.publication.isEnabled).toBe(false);
    await vi.advanceTimersByTimeAsync(170);
    expect(main.publication.isEnabled).toBe(true);
    expect(readScreenShareViewing(main.publication)).toMatchObject({ requestedQuality: 'high', recoveryRefreshes: 1 });
    expect(refreshVisibleScreenShare(main.publication, connection.signal)).toBe(true);
    view.stop();
    await vi.advanceTimersByTimeAsync(170);
    expect(main.publication.isEnabled).toBe(false);

    const next = observeScreenShareView(main.publication, main.element(), VideoQuality.MEDIUM);
    expect(refreshVisibleScreenShare(main.publication, connection.signal)).toBe(true);
    connection.abort();
    expect(main.publication.isEnabled).toBe(true);
    expect(readScreenShareViewing(main.publication)?.requestedQuality).toBe('medium');
    next.stop();
  } finally { vi.useRealTimers(); }
});

it('双路网格和两人语音同时丢包时先降档，交替聚焦不突破上限，恢复后只提升当前画面', async () => {
  vi.useFakeTimers();
  const streams = ['a', 'b'].map(id => {
    const { publication, element } = viewing([VideoQuality.LOW, VideoQuality.MEDIUM, VideoQuality.HIGH]);
    const view = observeScreenShareView(publication, element(), VideoQuality.MEDIUM, true, undefined, VideoQuality.LOW);
    const video = { type: 'inbound-rtp', id, kind: 'video', timestamp: 0, packetsReceived: 0, packetsLost: 0,
      framesReceived: 0, framesDecoded: 0, totalFreezesDuration: 0 };
    const audio = { type: 'inbound-rtp', id, kind: 'audio', timestamp: 0, packetsReceived: 0, packetsLost: 0 };
    publication.track = { getRTCStatsReport: async () => new Map([[id, { ...video }]]) } as never;
    const microphone = { isEnabled: true, isMuted: false, track: { getRTCStatsReport: async () => new Map([[id, { ...audio }]]) } };
    const participant = { getTrackPublication: (source: Track.Source) => source === Track.Source.Microphone ? microphone : publication };
    return { id, participant, publication, view, audio, video };
  });
  const stop = startScreenShareReceiveProtection({ state: ConnectionState.Connected,
    remoteParticipants: new Map(streams.map(s => [s.id, s.participant])) } as unknown as Room);
  async function tick(loss: boolean) {
    for (const { audio, video } of streams) {
      for (const stat of [audio, video]) {
        const lost = loss ? (stat === audio ? 10 : 30) : 0;
        stat.timestamp += 2000;
        stat.packetsReceived += 100 - lost;
        stat.packetsLost += lost;
      }
      video.framesDecoded += loss ? 4 : 120;
      video.framesReceived = video.framesDecoded;
    }
    await vi.advanceTimersByTimeAsync(2000);
  }
  const qualities = () => streams.map(s => readScreenShareViewing(s.publication)?.requestedQuality);
  try {
    await tick(false);
    await tick(true);
    expect(qualities()).toEqual(['medium', 'medium']);
    await tick(true);
    expect(qualities()).toEqual(['low', 'low']);
    streams[0].view.setQuality(VideoQuality.HIGH);
    expect(qualities()).toEqual(['medium', 'low']);
    streams[0].view.setQuality(VideoQuality.MEDIUM, VideoQuality.LOW);
    streams[1].view.setQuality(VideoQuality.HIGH);
    expect(qualities()).toEqual(['low', 'medium']);
    for (let i = 0; i < 10; i++) await tick(false);
    expect(qualities()).toEqual(['medium', 'high']);
  } finally {
    stop();
    for (const stream of streams) stream.view.stop();
    vi.useRealTimers();
  }
});

it('低层卡片连续丢包触发保护时，保留原恢复观察，后打开的主画面仍遵守上限', async () => {
  vi.useFakeTimers();
  const main = viewing();
  const { publication } = main;
  const card = observeScreenShareView(publication, main.element(), VideoQuality.LOW, true, () => {});
  const stat = { id: 'card', type: 'inbound-rtp', kind: 'video', timestamp: 0, packetsReceived: 0,
    packetsLost: 0, framesReceived: 10, framesDecoded: 10, totalFreezesDuration: 0 };
  publication.track = { getRTCStatsReport: async () => new Map([['card', { ...stat }]]) } as never;
  const participant = { getTrackPublication: (source: Track.Source) => source === Track.Source.ScreenShare ? publication : undefined };
  const stop = startScreenShareReceiveProtection({ state: ConnectionState.Connected,
    remoteParticipants: new Map([['member', participant]]) } as unknown as Room);
  try {
    await vi.advanceTimersByTimeAsync(2000);
    for (let i = 0; i < 3; i++) {
      stat.timestamp += 2000;
      stat.packetsReceived += 75;
      stat.packetsLost += 25;
      await vi.advanceTimersByTimeAsync(2000);
    }
    expect(readScreenShareViewing(publication)).toMatchObject({ requestedQuality: 'low', networkQualityLimit: 'medium' });
    // 包已恢复，仍没有一帧能组装完成。
    for (let i = 0; i < 5; i++) {
      stat.timestamp += 180;
      stat.packetsReceived += 30;
      await vi.advanceTimersByTimeAsync(180);
    }
    expect(readScreenShareViewing(publication)?.recoveryRefreshes).toBe(1);
    expect(publication.isEnabled).toBe(false);
    await vi.advanceTimersByTimeAsync(170);
    expect(publication.isEnabled).toBe(true);
    const focus = observeScreenShareView(publication, main.element(), VideoQuality.HIGH);
    expect(publication.videoQuality).toBe(VideoQuality.MEDIUM);
    for (let i = 0; i < 10; i++) {
      stat.timestamp += 2000;
      stat.packetsReceived += 100;
      stat.framesReceived += 30;
      stat.framesDecoded += 30;
      await vi.advanceTimersByTimeAsync(2000);
    }
    expect(publication.videoQuality).toBe(VideoQuality.HIGH);
    expect(readScreenShareViewing(publication)?.recoveryRefreshes).toBe(1);
    focus.stop();
  } finally { stop(); card.stop(); vi.useRealTimers(); }
});

it.each([
  { reason: '切到后台', layers: [VideoQuality.LOW, VideoQuality.MEDIUM], cap: VideoQuality.LOW },
  { reason: '移出视口', layers: [VideoQuality.LOW, VideoQuality.HIGH], cap: VideoQuality.LOW },
  { reason: '切换布局', layers: [VideoQuality.LOW, VideoQuality.MEDIUM, VideoQuality.HIGH], cap: VideoQuality.MEDIUM },
])('降档后$reason超过一轮，恢复观看的首个请求遵守上限', async ({ reason, layers, cap }) => {
  vi.useFakeTimers();
  const main = viewing(layers);
  const { publication, updates } = main;
  const element = main.element();
  const view = observeScreenShareView(publication, element, VideoQuality.HIGH);
  const stat = { id: 'screen', type: 'inbound-rtp', kind: 'video', timestamp: 0, packetsReceived: 0,
    packetsLost: 0, framesReceived: 0, framesDecoded: 0, totalFreezesDuration: 0 };
  publication.track = { getRTCStatsReport: async () => new Map([['screen', { ...stat }]]) } as never;
  const participant = { getTrackPublication: (source: Track.Source) => source === Track.Source.ScreenShare ? publication : undefined };
  const stop = startScreenShareReceiveProtection({ state: ConnectionState.Connected,
    remoteParticipants: new Map([['member', participant]]) } as unknown as Room);
  const setVisible = (visible: boolean) => {
    if (reason === '切到后台') main.background(!visible);
    else if (reason === '移出视口') main.visible(element, visible);
    else view.setActive(visible);
  };
  async function tick(lost = 0) {
    stat.timestamp += 2000;
    stat.packetsReceived += 100 - lost;
    stat.packetsLost += lost;
    stat.framesReceived += 10;
    stat.framesDecoded += 10;
    await vi.advanceTimersByTimeAsync(2000);
  }
  try {
    await tick();
    for (let i = 0; i < 3; i++) await tick(25);
    expect(publication.videoQuality).toBe(cap);
    setVisible(false);
    updates.length = 0;
    await tick();
    await tick();
    expect(publication.isEnabled).toBe(false);
    expect(updates).toHaveLength(0);
    setVisible(true);
    expect(updates).toEqual([expect.objectContaining({ disabled: false, quality: cap })]);
    // 回来先建立收包基线，再连续确认恢复。
    await tick();
    for (let i = 0; i < 9; i++) await tick();
    expect(publication.videoQuality).toBe(cap);
    await tick();
    expect(publication.videoQuality).toBe(VideoQuality.HIGH);
  } finally { stop(); view.stop(); vi.useRealTimers(); }
});

it('弱网只暂停卡片预览，主动打开的观看窗按上限接收且恢复后回到用户选择', () => {
  const main = viewing();
  const video = main.element();
  const pauses: boolean[] = [];
  const preview = observeScreenShareView(main.publication, video, VideoQuality.LOW, true, paused => pauses.push(paused));
  limitScreenShareReceiving(main.publication, true, VideoQuality.MEDIUM);
  expect(main.publication.isEnabled).toBe(false);
  expect(main.publication.isDesired).toBe(true);
  expect(isScreenShareViewVisible(main.publication, video)).toBe(false);
  expect(pauses.at(-1)).toBe(true);
  const viewer = observeScreenShareView(main.publication, main.element(), VideoQuality.HIGH);
  expect(main.publication.isEnabled).toBe(true);
  expect(main.publication.videoQuality).toBe(VideoQuality.MEDIUM);
  expect(readScreenShareViewing(main.publication)?.requestedQuality).toBe('medium');
  limitScreenShareReceiving(main.publication, false);
  expect(main.publication.videoQuality).toBe(VideoQuality.HIGH);
  expect(pauses.at(-1)).toBe(false);
  viewer.stop();
  expect(main.publication.videoQuality).toBe(VideoQuality.LOW);
  preview.stop();
});

it('同一批中卡片先离屏又返回时，保留最新的可见需求', () => {
  const main = viewing(), video = main.element();
  const view = observeScreenShareView(main.publication, video, VideoQuality.LOW);
  main.visible(video, false, true);
  expect(main.publication.isEnabled).toBe(true);
  main.visible(video, true, false);
  expect(main.publication.isEnabled).toBe(false);
  view.stop();
});

it('聚焦关闭后恢复网格中层，只剩缩略图时再降到预览', () => {
  const main = viewing();
  const grid = observeScreenShareView(main.publication, main.element(), VideoQuality.MEDIUM);
  const card = observeScreenShareView(main.publication, main.element(), VideoQuality.LOW);
  const focus = observeScreenShareView(main.publication, main.element(), VideoQuality.HIGH);
  expect(main.publication.videoQuality).toBe(VideoQuality.HIGH);
  focus.stop();
  expect(main.publication.videoQuality).toBe(VideoQuality.MEDIUM);
  expect(readScreenShareViewing(main.publication)?.requestedQuality).toBe('medium');
  grid.stop();
  expect(main.publication.videoQuality).toBe(VideoQuality.LOW);
  card.stop();
});

it('限流时窄网格退回低层，独立观看仍按原上限合并', () => {
  const main = viewing();
  const grid = observeScreenShareView(main.publication, main.element(), VideoQuality.MEDIUM, true, undefined, VideoQuality.LOW);
  expect(main.publication.videoQuality).toBe(VideoQuality.MEDIUM);
  limitScreenShareReceiving(main.publication, false, VideoQuality.MEDIUM);
  expect(main.publication.videoQuality).toBe(VideoQuality.LOW);
  expect(readScreenShareViewing(main.publication)?.requestedQuality).toBe('low');
  expect(main.publication.isDesired).toBe(true);
  expect(main.publication.isEnabled).toBe(true);

  const popup = observeScreenShareView(main.publication, main.element(), VideoQuality.HIGH);
  expect(main.publication.videoQuality).toBe(VideoQuality.MEDIUM);
  popup.stop();
  expect(main.publication.videoQuality).toBe(VideoQuality.LOW);
  grid.setQuality(VideoQuality.HIGH);
  expect(main.publication.videoQuality).toBe(VideoQuality.MEDIUM);

  grid.setQuality(VideoQuality.MEDIUM, VideoQuality.LOW);
  expect(main.publication.videoQuality).toBe(VideoQuality.LOW);
  limitScreenShareReceiving(main.publication, false);
  expect(main.publication.videoQuality).toBe(VideoQuality.MEDIUM);
  grid.stop();
});

it('设置覆盖只撤销主界面的观看需求，独立窗继续观看；返回保留订阅和画质', () => {
  const main = viewing(), auxiliary = viewing();
  const inline = observeScreenShareView(main.publication, main.element(), VideoQuality.HIGH);
  const detached = observeScreenShareView(main.publication, auxiliary.element(), VideoQuality.LOW);
  inline.setActive(false);
  expect(main.publication.isEnabled).toBe(true);
  expect(main.publication.videoQuality).toBe(VideoQuality.LOW);
  detached.setActive(false);
  expect(main.publication.isEnabled).toBe(false);
  expect(main.publication.isDesired).toBe(true);
  inline.setActive(true);
  expect(main.publication.videoQuality).toBe(VideoQuality.HIGH);
  inline.stop(); detached.stop();
  const count = main.updates.length;
  inline.setActive(false); detached.setActive(true);
  expect(main.updates).toHaveLength(count);
});

it('不同窗口合并需求，主窗口隐藏不暂停辅助窗，关窗与迟到回调不影响其他位置', async () => {
  const main = viewing(), auxiliary = viewing();
  const small = main.element(), large = auxiliary.element();
  const low = observeScreenShareView(main.publication, small, VideoQuality.LOW);
  const high = observeScreenShareView(main.publication, large, VideoQuality.HIGH);
  const late = auxiliary.callbacks.get(large)!;
  main.background(true);
  expect(main.publication.isEnabled).toBe(true);
  expect(main.publication.videoQuality).toBe(VideoQuality.HIGH);
  auxiliary.background(true);
  expect(main.publication.isEnabled).toBe(false);
  main.background(false);
  expect(main.publication.videoQuality).toBe(VideoQuality.LOW);
  auxiliary.background(false);
  auxiliary.observerWindow.dispatchEvent(new Event('pagehide'));
  expect(main.publication.isEnabled).toBe(true);
  expect(main.publication.videoQuality).toBe(VideoQuality.LOW);
  const count = main.updates.length;
  late([{ target: large, isIntersecting: true } as unknown as IntersectionObserverEntry], {} as IntersectionObserver);
  high.setQuality(VideoQuality.HIGH); high.stop();
  expect(main.updates).toHaveLength(count);
  low.stop();
  await Promise.resolve();
  expect(main.publication.isEnabled).toBe(false);
});

it('存在隐藏窗口时，同轮从卡片交接到聚焦也只发一次升档，不中断转发', async () => {
  const main = viewing(), other = viewing();
  const card = observeScreenShareView(main.publication, main.element(), VideoQuality.LOW);
  const hidden = observeScreenShareView(main.publication, other.element(), VideoQuality.HIGH, false);
  main.updates.length = 0;
  card.stop();
  const focus = observeScreenShareView(main.publication, main.element(), VideoQuality.HIGH);
  await Promise.resolve();
  expect(main.updates).toHaveLength(1);
  expect(main.updates[0]).toMatchObject({ disabled: false, quality: VideoQuality.HIGH });
  focus.stop();
  await Promise.resolve();
  expect(main.publication.isEnabled).toBe(false);
  hidden.stop();
});

it('同轮解绑并恢复到另一个观看位置不暂停轨道，真正关闭后仍暂停', async () => {
  const state = viewing();
  const first = observeScreenShareView(state.publication, state.element(), VideoQuality.HIGH);
  state.updates.length = 0;
  first.stop();
  const next = observeScreenShareView(state.publication, state.element(), VideoQuality.HIGH);
  await Promise.resolve();
  expect(state.publication.isEnabled).toBe(true);
  expect(state.updates.some(update => (update as { disabled: boolean }).disabled)).toBe(false);
  next.stop();
  await Promise.resolve();
  expect(state.publication.isEnabled).toBe(false);
  expect(state.callbacks.size).toBe(0);
});

it('同一轨道的小预览和独立观看合并为最高可见需求，隐藏不取消订阅', () => {
  const state = viewing();
  const small = state.element(), viewer = state.element();
  const smallView = observeScreenShareView(state.publication, small, VideoQuality.LOW);
  const viewerView = observeScreenShareView(state.publication, viewer, VideoQuality.HIGH);
  expect(state.publication.videoQuality).toBe(VideoQuality.HIGH);
  state.visible(viewer, false);
  expect(state.publication.videoQuality).toBe(VideoQuality.LOW);
  expect(state.publication.isEnabled).toBe(true);
  state.visible(small, false);
  expect(state.publication.isEnabled).toBe(false);
  expect(state.publication.isDesired).toBe(true);
  state.visible(viewer, true);
  expect(state.publication.videoQuality).toBe(VideoQuality.HIGH);
  expect(state.publication.isEnabled).toBe(true);
  viewerView.stop(); smallView.stop();
});

it('设置或最小化暂停全部位置，失焦不暂停，恢复保持原需求', () => {
  const state = viewing();
  const view = observeScreenShareView(state.publication, state.element(), VideoQuality.HIGH);
  state.page.dispatchEvent(new Event('blur'));
  expect(state.publication.isEnabled).toBe(true);
  state.background(true);
  expect(state.publication.isEnabled).toBe(false);
  state.background(false);
  expect(state.publication.isEnabled).toBe(true);
  expect(state.publication.videoQuality).toBe(VideoQuality.HIGH);
  view.setQuality(VideoQuality.LOW);
  expect(state.publication.videoQuality).toBe(VideoQuality.LOW);
  view.stop();
  const count = state.updates.length;
  state.background(true); state.background(false);
  view.setQuality(VideoQuality.HIGH);
  expect(state.updates).toHaveLength(count);
});

it('未展示的新轨道暂停，旧发布对象清理不会影响新发布对象', () => {
  const state = viewing();
  syncScreenShareViewing(state.publication);
  expect(state.publication.isEnabled).toBe(false);
  const oldView = observeScreenShareView(state.publication, state.element(), VideoQuality.LOW);
  const next = viewing();
  const newView = observeScreenShareView(next.publication, next.element(), VideoQuality.HIGH);
  oldView.stop();
  expect(next.publication.isEnabled).toBe(true);
  expect(next.publication.videoQuality).toBe(VideoQuality.HIGH);
  newView.stop();
});

it('SDK 恢复连接会重发暂停及层选择，不恢复默认高清需求', () => {
  const state = viewing();
  const view = observeScreenShareView(state.publication, state.element(), VideoQuality.LOW);
  const room = { remoteParticipants: new Map([['remote', {
    videoTrackPublications: new Map([['screen', state.publication]]),
  }]]) };
  // 使用 SDK 实际的恢复实现，验证 publication 中保留的设置会被重发。
  const resume = (Room.prototype as unknown as { updateSubscriptions(): void }).updateSubscriptions;
  state.updates.length = 0;
  Object.defineProperty(state.publication, 'isSubscribed', { get: () => true });
  resume.call(room);
  expect(state.updates.at(-1)).toMatchObject({ disabled: false, quality: VideoQuality.LOW });
  state.background(true);
  state.updates.length = 0;
  resume.call(room);
  expect(state.updates.at(-1)).toMatchObject({ disabled: true });
  view.stop();
});

it('诊断区分隐藏、未展示和滚出视区，读状态不发更新，暂停再恢复仍可识别边界', () => {
  const main = viewing(), auxiliary = viewing();
  expect(readScreenShareViewing(main.publication)).toBeNull();
  syncScreenShareViewing(main.publication);
  expect(readScreenShareViewing(main.publication)).toMatchObject({ registeredViews: 0, visibleViews: 0, requestedQuality: null });
  const small = main.element();
  expect(isScreenShareViewVisible(main.publication, small)).toBe(false);
  const low = observeScreenShareView(main.publication, small, VideoQuality.LOW);
  expect(isScreenShareViewVisible(main.publication, small)).toBe(true);
  const high = observeScreenShareView(main.publication, auxiliary.element(), VideoQuality.HIGH);
  main.visible(small, false);
  expect(isScreenShareViewVisible(main.publication, small)).toBe(false);
  expect(readScreenShareViewing(main.publication)).toMatchObject({ registeredViews: 2, visibleViews: 1,
    offscreenViews: 1, requestedQuality: 'high' });
  auxiliary.background(true);
  expect(readScreenShareViewing(main.publication)).toMatchObject({ visibleViews: 0, hiddenWindowViews: 1, offscreenViews: 1 });
  low.setActive(false);
  expect(readScreenShareViewing(main.publication)).toMatchObject({ inactiveViews: 1, offscreenViews: 0 });
  auxiliary.background(false);
  const before = readScreenShareViewing(main.publication)!;
  auxiliary.background(true); auxiliary.background(false);
  expect(readScreenShareViewing(main.publication)!.revision).toBeGreaterThan(before.revision);
  const count = main.updates.length;
  readScreenShareViewing(main.publication);
  expect(main.updates).toHaveLength(count);
  high.stop(); low.stop();
  expect(readScreenShareViewing(main.publication)).toMatchObject({ registeredViews: 0, visibleViews: 0 });
});
