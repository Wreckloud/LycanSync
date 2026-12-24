import { test, expect, type Page } from '@playwright/test';
import { expectPassiveToggleRow } from './settings-toggle';
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';

const user = { id: 'viewing-user', nickname: '自己', avatar: '', administrator: true };
const groups = ['观看测试', '另一群组'].map((name, index) => ({
  id: `viewing-group-${index}`, name, description: '', avatar: '', role: 'OWNER', memberCount: 9,
  createdAt: '2026-10-10T00:00:00Z', updatedAt: '2026-10-10T00:00:00Z', members: [{ userId: 'viewing-user', nickname: '自己', role: 'OWNER', avatar: '' },
    ...['A','B','C','D','E','F','G','H'].map((id) => ({ userId: id, nickname: '成员' + id, role: 'MEMBER', avatar: '' }))],
}));

// 只替换网络和 RTC 边界；App、窗口登记、设置和成员组件使用生产实现。
test.beforeEach(async ({ page }, testInfo) => {
  const accompaniment = testInfo.tags.includes('@viewer-accompaniment');
  if (testInfo.tags.includes('@desktop-annotations') || accompaniment) {
    await page.addInitScript((accompaniment) => {
      Object.assign(window, { lycanDesktop: {
        getAutoLogin: async () => ({ enabled: true, manualEntryRequired: false }),
        getAccessLink: async () => null, onAccessLink: () => () => {},
        getUpdateState: async () => ({ phase: 'ready', supported: false }),
        runStartupUpdate: async () => ({ phase: 'ready', supported: false }),
        onUpdateState: () => () => {}, onClose: () => () => {}, onMaximizedChange: () => () => {},
        isMaximized: async () => false, getWindowVisibility: async () => true, onWindowVisibility: () => () => {},
        setRemoteControlRequestNotice: () => {}, prepareCapture: async () => {},
        listNativeVideoSources: async () => ({ revision: 1, discoveryId: 'test', sources: [] }),
        getNativeVideoSourceThumbnails: async () => [],
        onActivityChange: () => () => {}, getCurrentActivity: async () => null, getSystemIdleState: async () => 'active',
        onRecordingState: () => () => {}, getRecordingSettings: async () => ({ autoRecord: false }),
        getRecordingStatus: async () => ({ phase: 'idle', recordingId: null }), getServerSettings: async () => ({ apiUrl: 'https://test.invalid' }),
        onOpenChatNotice: () => () => {}, dismissChatNotice: () => {}, listMicrophoneDevices: async () => [],
        onViewerClosed: () => () => {},
        ...(accompaniment ? { listApplicationAudioSources: async () => [
          { id: 'music', name: '测试音乐', application: 'netease' },
        ] } : {}),
      } });
    }, accompaniment);
  }
  const avatar = testInfo.tags.includes('@annotation-colors') ? 'data:image/svg+xml,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"><rect width="12" height="12" fill="#42cfa3"/></svg>') : user.avatar;
  await page.route(url => url.pathname.startsWith('/api/'), async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/options') return route.fulfill({ json: { mode: 'invite', multiDevice: testInfo.tags.includes('@voice-switch') } });
    if (path === '/api/rtc/voice-session') return route.fulfill({ json: { state: 'IDLE', version: 0, currentDevice: false } });
    if (path === '/api/auth/me' || path === '/api/auth/session') return route.fulfill({ json: { ...user, avatar } });
    if (path === '/api/presence/heartbeat') return route.fulfill({ status: 204 });
    if (path === '/api/groups') return route.fulfill({ json: groups.map(({ members, ...summary }) => summary) });
    if (path.endsWith('/messages')) return route.fulfill({ json: { messages: [], hasMore: false } });
    if (path.endsWith('/presence-changes')) {
      if (new URL(route.request().url()).searchParams.has('serverInstanceId')) return new Promise<void>(() => {});
      return route.fulfill({ json: { serverInstanceId: 'viewing-test', version: 0, changed: true } });
    }
    if (path.endsWith('/presences')) return route.fulfill({ json: [] });
    if (path === '/api/rtc/room-occupancies') return route.fulfill({
      json: groups.map(group => ({ groupId: group.id, participantCount: 0 })),
    });
    if (path.startsWith('/api/rtc/room-summary')) return route.fulfill({ json: { participantCount: 0, participants: [] } });
    const group = groups.find((entry) => path === '/api/groups/' + entry.id);
    return group ? route.fulfill({ json: group }) : route.fulfill({ status: 404, json: { detail: '未提供的测试接口' } });
  });
  await page.route('**/src/rtc/useCallSounds.ts*', (route) => route.fulfill({
    contentType: 'text/javascript', body: `export function useCallSounds() {
      return new Proxy({ previewing: null, previewError: '' }, {
        get: (state, key) => key in state ? state[key] : async () => {},
      });
    }`,
  }));
  await page.route('**/src/rtc/useRtcRoom.ts*', async (route) => {
    const original = await (await route.fetch()).text();
    const vuePath = original.match(/from ["']([^"']*\/vue\.js[^"']*)["']/)?.[1];
    const livekitPath = original.match(/from ["']([^"']*\/livekit-client\.js[^"']*)["']/)?.[1];
    if (!vuePath || !livekitPath) throw new Error('未找到 Vite Vue 或 LiveKit 模块');
    await route.fulfill({ contentType: 'text/javascript', body: `
import { ref, shallowRef, markRaw } from ${JSON.stringify(vuePath)};
import { LocalVideoTrack, RemoteAudioTrack, RemoteVideoTrack, RemoteTrackPublication, Track, TrackEvent, RoomEvent } from ${JSON.stringify(livekitPath)};
import { useScreenAnnotations } from '/src/rtc/screenAnnotations.ts';
import { createVoiceGroups } from '/src/rtc/voiceGroups.ts';
import { startRoomLatency } from '/src/rtc/roomLatency.ts';
export function useRtcRoom(options) {
  const revision = ref(0), status = ref('idle'), room = shallowRef(null), participants = shallowRef([]);
  const listening = ref(true), microphoneIntent = ref(false), microphoneEnabled = ref(false), busySources = ref([]);
  const remoteControlShares = ref({}), remoteControlActive = ref(null), remoteControlPending = ref(null);
  const remoteControlAvailable = ref({}), remoteControlRequest = ref(null);
  const controlApprovals = [];
  const inputs = [], annotationPackets = [];
  const annotationOwners = new Map();
  const annotations = markRaw(useScreenAnnotations({ room: () => room.value, localShare: () => {
    void revision.value;
    const publication = local.getTrackPublication(Track.Source.ScreenShare);
    return publication ? { sid: publication.trackSid } : null;
  }, avatar: options?.annotationAvatar }));
  let stopLatency;
  const makeRoom = () => {
    const callbacks = new Map();
    return markRaw({ engine: { pcManager: { publisher: { getStats: async () => reports.local || new Map() } } },
      localParticipant: local, remoteParticipants: new Map(friends.map((member) => [member.identity, member])), state: 'connected',
      on(name, callback) { const listeners = callbacks.get(name) || new Set(); listeners.add(callback); callbacks.set(name, listeners); return this; },
      off(name, callback) { callbacks.get(name)?.delete(callback); return this; },
      emit(name, ...args) { for (const callback of callbacks.get(name) || []) callback(...args); }
    });
  };
  const currentScreenShareQuality = ref('standard');
  const screenSources = new Map();
  const visibility = {}, quality = {}, reports = {};
  const shareAudioTracks = new Map();
  const musicIds = new Set();
  let shareAudioContext;
  const makeParticipant = (identity, name, isLocal = false) => {
    const canvas = document.createElement('canvas'); canvas.width = 320; canvas.height = 180;
    canvas.getContext('2d').fillRect(0, 0, 320, 180);
    const source = canvas.captureStream(0).getVideoTracks()[0];
    const video = isLocal ? new LocalVideoTrack(source, undefined, true) : new RemoteVideoTrack(source, 'share-' + identity,
      { getStats: async () => reports[identity] || new Map() });
    screenSources.set(identity, { canvas, source, video });
    const audio = { isLocal: false, getRTCStatsReport: async () => reports[identity] || new Map() };
    const publication = isLocal ? { track: video, trackSid: 'share-' + identity, isMuted: false } : new RemoteTrackPublication(Track.Kind.Video,
      { sid: 'share-' + identity, name: 'share', type: 1, source: 3, simulcast: true,
        layers: identity === 'D' ? [{ quality: 0, width: 640, height: 360 }, { quality: 1, width: 1920, height: 1080 }]
          : [{ quality: 0 }, { quality: 1 }, { quality: 2 }] }, true);
    if (!isLocal) {
      publication.setTrack(video);
      publication.on(TrackEvent.UpdateSettings, (settings) => {
        visibility[identity] = !settings.disabled; quality[identity] = settings.quality;
      });
    }
    return markRaw({ identity, name, attributes: {},
    isScreenShareEnabled: false, isMicrophoneEnabled: false, isSpeaking: false, audioLevel: 0,
    get audioTrackPublications() {
      const share = this.getTrackPublication(Track.Source.ScreenShareAudio);
      return new Map(share ? [['share-audio-' + identity, { ...share, source: Track.Source.ScreenShareAudio, isMuted: false }]] : []);
    },
    getTrackPublication(source) {
      if (source === 'screen_share_audio' && (this.isScreenShareEnabled || musicIds.has(identity)) && shareAudioTracks.has(identity)) {
        return { track: shareAudioTracks.get(identity), trackName: musicIds.has(identity) ? 'application-audio:netease' : 'share' };
      }
      if (source === 'microphone' && !isLocal && this.isMicrophoneEnabled) return { track: audio };
      return source === 'screen_share' && this.isScreenShareEnabled ? publication : undefined;
    }
  }); };
  const local = makeParticipant('user-viewing-user', '自己', true);
  local.publishData = async (payload, options) => {
    if (options?.topic === 'lycansync.latency.v1') return;
    annotationPackets.push({ message: JSON.parse(new TextDecoder().decode(payload)), options });
    for (const identity of options?.destinationIdentities ?? []) {
      const owner = annotationOwners.get(identity);
      if (owner) owner.annotations.receive(owner.room, local.identity, payload);
    }
  };
  const friends = ['A','B','C','D','E','F','G','H'].map((id) => makeParticipant(id, '成员' + id));
  window.__viewingTest = {
    holdMicrophoneStart: false,
    addShareAudio(ids, music = false) {
      shareAudioContext ??= new AudioContext();
      for (const id of ids) {
        shareAudioTracks.get(id)?.mediaStreamTrack.stop();
        if (music) musicIds.add(id);
        else musicIds.delete(id);
        const silent = shareAudioContext.createMediaStreamDestination().stream.getAudioTracks()[0];
        shareAudioTracks.set(id, new RemoteAudioTrack(silent, (music ? 'music-' : 'share-audio-') + id, { getStats: async () => new Map() }));
      }
      participants.value = [...participants.value];
      revision.value++;
    },
    shareVolumes() { return Object.fromEntries([...shareAudioTracks].map(([id, audio]) => [id, audio.getVolume()])); },
    requestControl(identity) { remoteControlRequest.value = { identity, requestId: identity + '-incoming' }; },
    controlApprovals() { return controlApprovals.slice(); },
    transport(identity, ms) {
      const participant = identity === 'local' ? local : friends.find(friend => friend.identity === identity);
      participant.connectionQuality = 'good';
      if (participant !== local) room.value.emit(RoomEvent.DataReceived, Uint8Array.of(ms >> 8, ms), participant, 1, 'lycansync.latency.v1');
      reports[identity] = new Map([
        ['audio', { id: 'audio', type: 'inbound-rtp', kind: 'audio', transportId: 'transport' }],
        ['video', { id: 'video', type: 'inbound-rtp', kind: 'video', frameWidth: 1280, frameHeight: 720, transportId: 'transport',
          get timestamp() { return performance.now(); }, get framesDecoded() { return Math.floor(performance.now() * .06); } }],
        ['transport', { id: 'transport', type: 'transport', selectedCandidatePairId: 'pair' }],
        ['pair', { id: 'pair', type: 'candidate-pair', state: 'succeeded', currentRoundTripTime: ms / 1000, responsesReceived: ms }],
      ]);
      revision.value++;
    },
    paint(width, height, color) {
      for (const identity of screenSources.keys()) this.paintShare(identity, width, height, color);
    },
    paintShare(identity, width, height, color, label) {
      const { canvas, source } = screenSources.get(identity);
      canvas.width = width; canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, width, height);
      if (label) {
        ctx.strokeStyle = '#bbcde260'; ctx.lineWidth = 2;
        ctx.strokeRect(8, 8, width - 16, height - 16);
        ctx.fillStyle = '#e5edf5'; ctx.textAlign = 'center';
        ctx.font = '600 ' + Math.round(Math.min(width, height) / 12) + 'px system-ui';
        ctx.fillText(label, width / 2, height / 2);
      }
      source.requestFrame();
    },
    async diagnostics() {
      const { createMediaDiagnosticsSampler } = await import('/src/diagnostics/mediaDiagnostics.ts');
      return createMediaDiagnosticsSampler().collect(room.value, participants.value);
    },
    async limitShare(identity, paused, quality) {
      const { limitScreenShareReceiving } = await import('/src/rtc/screenShareViewing.ts');
      const publication = friends.find(member => member.identity === identity).getTrackPublication('screen_share');
      limitScreenShareReceiving(publication, paused, quality);
    },
    sharing(ids) {
      for (const member of [local, ...friends]) member.isScreenShareEnabled = ids.includes(member.identity);
      revision.value++;
    },
    sharePaused(identity, paused) {
      const member = [local, ...friends].find(candidate => candidate.identity === identity);
      member.isScreenShareEnabled = true;
      const publication = member.getTrackPublication('screen_share');
      if (publication instanceof RemoteTrackPublication) {
        publication.updateInfo({ ...publication.trackInfo, muted: paused });
      } else {
        publication.isMuted = paused;
      }
      revision.value++;
    },
    microphones(ids) {
      for (const member of friends) member.isMicrophoneEnabled = ids.includes(member.identity);
      revision.value++;
    },
    setListening(id, enabled) {
      friends.find(member => member.identity === id).attributes['lycansync.listening'] = String(enabled);
      revision.value++;
    },
    control(identity) { remoteControlShares.value = { ...remoteControlShares.value, [identity]: { kind: 'monitor', shareSessionId: identity + '-share' } }; remoteControlAvailable.value = { ...remoteControlAvailable.value, [identity]: true }; revision.value++; },
    grant(identity) { remoteControlPending.value = null; remoteControlActive.value = { identity, shareSessionId: identity + '-share', controlSessionId: identity + '-control', trackSid: 'share-' + identity }; },
    inputEvents() { return inputs.slice(); },
    annotationPackets() { return annotationPackets.slice(); },
    authorizeAnnotationOwner(identity) {
      const ownerRoom = { localParticipant: { identity, publishData: async (payload, { destinationIdentities }) => {
        if (destinationIdentities.includes(local.identity)) annotations.receive(room.value, identity, payload);
      } }, remoteParticipants: new Map([[local.identity, local]]) };
      const owner = useScreenAnnotations({ room: () => ownerRoom, localShare: () => ({ sid: 'share-' + identity }) });
      annotationOwners.set(identity, { room: ownerRoom, annotations: owner });
      owner.updateLocalShare();
    },
    showMonitorInk(identity, visible) {
      annotationOwners.get(identity).annotations.setMonitorInkVisible(visible);
    },
    permitAnnotation(identity, allowed) {
      annotations.receive(room.value, identity, new TextEncoder().encode(JSON.stringify({
        type: 'permit', sid: 'share-' + identity, key: allowed ? 'permit-for-test' : null,
      })));
    },
    drawOnOwnShare(author, id, mode = 'keep', phase = 'complete') {
      annotations.updateLocalShare();
      const grant = annotationPackets.findLast(({ message }) => message.type === 'permit' && message.key)?.message;
      if (!grant) throw new Error('分享者未向观看者发放画笔权限');
      const points = id === 'first-line' ? [[300, 350], [650, 420]] : [[350, 640], [700, 570]];
      annotations.receive(room.value, author, new TextEncoder().encode(JSON.stringify({
        ...grant, type: 'stroke', id, points, color: '#75dda6', width: 8, mode, phase,
      })));
    },
    relayFirstAnnotation(owner, author, phase, tip) {
      const stroke = annotationPackets.find(({ message }) => message.type === 'stroke' && message.phase === 'complete')?.message;
      if (!stroke) throw new Error('测试未发送完整笔迹');
      const second = author === 'C';
      const sourcePoints = second ? stroke.points.map(([x, y]) => [Math.max(0, x - 170), Math.min(1000, y + 270)]) : stroke.points;
      const points = tip ? [...sourcePoints.slice(0, -1), tip] : sourcePoints;
      const color = second ? '#ff737e' : stroke.color;
      annotations.receive(room.value, owner, new TextEncoder().encode(JSON.stringify({ ...stroke, type: 'ink', author, phase, points, color })));
    },
    disconnected(identity) {
      participants.value = participants.value.filter((member) => member.identity !== identity);
      room.value.emit(RoomEvent.ParticipantDisconnected, friends.find((member) => member.identity === identity));
      revision.value++;
    },
    visibility() { return { ...visibility }; },
    quality() { return { ...quality }; },
    connection(value) { status.value = value; if (value === 'connected') room.value.emit(RoomEvent.Reconnected); },
    reorder() { participants.value = [local, ...friends.slice().reverse()]; revision.value++; }
  };
  window.addEventListener('pagehide', () => {
    for (const owner of annotationOwners.values()) owner.annotations.reset();
    shareAudioTracks.forEach(audio => audio.mediaStreamTrack.stop());
    void shareAudioContext?.close();
    for (const { video, source } of screenSources.values()) { video.stop(); source.stop(); }
  }, { once: true });
  return { revision, status, room, participants, notice: ref(''), busySources,
    voiceGroups: createVoiceGroups(local.identity, 'viewing-group-0', () => 'PA_viewing'),
    async startApplicationAudio() { throw new Error('此观看测试未模拟应用声音采集'); },
    async stopApplicationAudio() {},
    get screenShareActive() { void revision.value; return local.isScreenShareEnabled; },
    listening, microphoneIntent, microphoneEnabled,
    needsAudioPlayback: ref(false), remoteControlShares, remoteControlActive, remoteControlAvailable,
    remoteControlPresentations: ref({}), remoteControlRestoring: ref(false),
    screenShareAudioRestricted: ref(false),
    remoteControlPending, remoteControlRequest, remoteControlOwner: ref(null), annotations,
    remoteControlCleanupPending: ref(false), remoteControlGranting: ref(false),
    currentScreenShareQuality, currentCustomScreenShareQuality: options?.customScreenShareQuality,
    screenShareQualityBusy: ref(false), screenShareSourceBusy: ref(false),
    currentScreenShareAudioMode: ref('unavailable'),
    async join(_groupId, onConnected, _startedAt, _previous, audio) { room.value = makeRoom();
      stopLatency = startRoomLatency(room.value);
      listening.value = audio?.listening ?? true;
      microphoneIntent.value = audio?.microphone ?? true;
      local.isMicrophoneEnabled = microphoneEnabled.value = listening.value && microphoneIntent.value;
      participants.value = [local, ...friends]; status.value = 'connected'; revision.value++;
      onConnected?.(); return true; },
    async leave() { stopLatency();
      [local, ...friends].forEach((member) => member.isScreenShareEnabled = false);
      microphoneIntent.value = false; microphoneEnabled.value = false; local.isMicrophoneEnabled = false;
      room.value = null; participants.value = []; status.value = 'idle'; revision.value++; },
    async updateListeningState(enabled) {
      listening.value = enabled; microphoneEnabled.value = enabled && microphoneIntent.value;
      local.isMicrophoneEnabled = microphoneEnabled.value; revision.value++;
    },
    async enableAudioPlayback() {},
    setMicrophoneVoiceMode() {}, setPushToTalkHeld() {},
    setMicrophoneInputGain() {}, setMicrophoneProcessing() {}, setRemoteAudioSubscribed() {},
    async sendEntranceSound() {}, async toggleMedia(source, stopSource) {
      if (source !== Track.Source.Microphone || status.value !== 'connected') return;
      microphoneIntent.value = !microphoneEnabled.value && !busySources.value.includes(source);
      if (!microphoneIntent.value) window.__viewingTest.microphoneStopSource = stopSource;
      if (microphoneIntent.value && window.__viewingTest.holdMicrophoneStart) {
        busySources.value = [source];
        return;
      }
      busySources.value = [];
      if (microphoneIntent.value) listening.value = true;
      microphoneEnabled.value = listening.value && microphoneIntent.value;
      local.isMicrophoneEnabled = microphoneEnabled.value; revision.value++;
    },
    async setScreenShareQuality(value) { currentScreenShareQuality.value = value; return true; },
    async setScreenShareAudioEnabled() { return false; }, async changeScreenShareSource() { return false; },
    async requestRemoteControl(identity) { remoteControlPending.value = { identity, requestId: identity + '-request', phase: 'waiting' }; },
    discardQueuedRemotePointer() {},
    sendRemoteControlInput(input) { inputs.push(input); },
    async exitRemoteControl() { remoteControlActive.value = null; },
    async revokeRemoteControl() {}, async retryRemoteControlCleanup() {},
    async allowRemoteControl(sourceId, publicVideo) {
      controlApprovals.push({ sourceId, publicVideo });
      remoteControlRequest.value = null;
    },
    async rejectRemoteControl() { remoteControlRequest.value = null; }, async cancelPendingRemoteControl() { remoteControlPending.value = null; }, cancelPendingScreenShareSelection() {}
  };
}` });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /^观看测试，/ }).dblclick();
  await expect(page.getByTestId('participant-card')).toHaveCount(9);
  await expect(page.locator('.callbar-enter-active')).toHaveCount(0);
});

async function sharing(page: Page, ids: string[]) {
  await page.evaluate((identities) => (window as unknown as { __viewingTest: { sharing(ids: string[]): void } }).__viewingTest.sharing(identities), ids);
}

test('直接创建分组时不弹窗，连点只发送一次，失败后可在原组重试', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  const requests: unknown[] = [];
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/rtc/voice-groups', async route => {
    requests.push(route.request().postDataJSON());
    if (requests.length === 1) {
      await pending;
      return route.fulfill({ status: 409, json: { detail: '语音连接已变化，请重新加入。' } });
    }
    return route.fulfill({ json: { version: 1, groups: [{ id: 1, name: '分组2', restricted: false }],
      membership: { 'user-viewing-user': 1 } } });
  });
  const add = page.getByRole('button', { name: '创建并加入分组' });
  await add.dblclick();
  await expect(add).toBeDisabled();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect.poll(() => requests.length).toBe(1);
  expect(requests[0]).toEqual({ groupId: 'viewing-group-0', participantSid: 'PA_viewing',
    action: 'CREATE', teamId: 0, name: '', restricted: false });
  release();
  await expect(page.getByText('语音连接已变化，请重新加入。')).toBeVisible();
  await expect(page.getByTestId('participant-card')).toHaveCount(9);
  await expect(page.locator('.voice-tab-select')).toHaveCount(0);
  await add.click();
  await expect(page.getByRole('button', { name: '分组2', exact: true })).toHaveAttribute('aria-current', 'true');
  expect(requests).toHaveLength(2);

  const bar = page.getByTestId('callbar');
  const detail = bar.getByRole('status').locator('small');
  await expect(detail).toHaveText('观看测试 · 分组2');
  await page.getByRole('button', { name: /^另一群组，/ }).click();
  await expect(detail.getByRole('button')).toHaveText('观看测试');
  await expect(detail).toHaveText('观看测试 · 分组2');
  await bar.screenshot({ path: testInfo.outputPath('call-group-team.png'), animations: 'disabled' });
});

test('开麦立即提示准备中，底栏与成员卡保留闭麦图标', async ({ page }, testInfo) => {
  const bar = page.getByTestId('callbar');
  await bar.getByRole('button', { name: '关闭麦克风' }).click();
  await page.evaluate(() => {
    (window as unknown as { __viewingTest: { holdMicrophoneStart: boolean } }).__viewingTest.holdMicrophoneStart = true;
  });
  await bar.getByRole('button', { name: '开启麦克风' }).click();
  await expect(bar.getByText('正在准备麦克风…')).toBeVisible({ timeout: 500 });
  const card = page.getByTestId('participant-card').filter({ has: page.getByRole('button', { name: '开启自己的麦克风' }) });
  await expect(card.locator('.lucide-mic-off')).toBeVisible();
  await expect(bar.getByRole('button', { name: '关闭麦克风' }).locator('.lucide-mic-off')).toBeVisible();
  await bar.screenshot({ path: testInfo.outputPath('microphone-starting.png') });
  await bar.getByRole('button', { name: '关闭麦克风' }).click();
  await expect(bar.getByText('正在准备麦克风…')).toHaveCount(0);
  await expect(bar.getByRole('button', { name: '开启麦克风' })).toBeEnabled();
  const lastSource = () => page.evaluate(() =>
    (window as unknown as { __viewingTest: { microphoneStopSource: string } }).__viewingTest.microphoneStopSource);
  expect(await lastSource()).toBe('microphoneButton');
  await bar.getByRole('button', { name: '开启麦克风' }).click();
  await expect(bar.getByText('正在准备麦克风…')).toBeVisible({ timeout: 500 });
  await card.getByRole('button', { name: '开启自己的麦克风' }).click();
  await expect(bar.getByText('正在准备麦克风…')).toHaveCount(0);
  expect(await lastSource()).toBe('microphoneCard');
});

test('右侧栏收起后仍能使用语音面板、麦克风和共享预览', async ({ page }, testInfo) => {
  const callbar = page.getByTestId('callbar');
  const close = page.getByRole('button', { name: '收起右侧栏' });
  const open = page.getByRole('button', { name: '展开右侧栏' });
  const toggle = page.locator('.member-sidebar-toggle');
  const handle = page.locator('.viewing-fold');
  const directory = page.locator('#group-members-sidebar');
  const clip = { x: 0, y: 0, width: page.viewportSize()!.width, height: 375 };
  const symbolAlignment = () => toggle.locator('path').evaluate((path: SVGPathElement) => {
    const heading = path.closest('.chat-heading')!;
    const titleIcon = heading.querySelector('.chat-title svg')!.getBoundingClientRect();
    const bounds = path.getBBox();
    const matrix = path.getScreenCTM()!;
    const rightEdge = Math.max(bounds.x * matrix.a + matrix.e, (bounds.x + bounds.width) * matrix.a + matrix.e)
      + Math.abs(matrix.a) * Number.parseFloat(getComputedStyle(path).strokeWidth) / 2;
    const centerY = (bounds.y + bounds.height / 2) * matrix.d + matrix.f;
    return { rightGap: heading.getBoundingClientRect().right - rightEdge, centerOffset: centerY - titleIcon.top - titleIcon.height / 2 };
  });
  await page.getByRole('button', { name: '离开当前群组语音' }).click();
  await expect(page.getByTestId('participant-card')).toHaveCount(0);
  const idleBounds = (await close.boundingBox())!;
  await page.getByRole('button', { name: '加入当前群组语音' }).click();
  await expect(page.getByTestId('participant-card')).toHaveCount(9);
  const voiceBounds = (await toggle.boundingBox())!;
  expect(voiceBounds.x).toBeCloseTo(idleBounds.x);
  expect(voiceBounds.y).toBeCloseTo(idleBounds.y);
  await expect(toggle).toHaveAttribute('inert', '');
  await expect.poll(() => page.evaluate(({ x, y, width, height }) =>
    !!document.elementFromPoint(x + width / 2, y + height / 2)?.closest('.voice-panel'), voiceBounds)).toBe(true);
  await handle.hover({ position: { x: 10, y: 8 } });
  await expect.poll(() => handle.locator('path').evaluate((path: SVGPathElement) => path.getPointAtLength(path.getTotalLength() / 2).y)).toBeCloseTo(3);
  await page.screenshot({ path: testInfo.outputPath('voice-handle-hover.png'), clip });
  await handle.press('ArrowUp');
  await expect(toggle).not.toHaveAttribute('inert', '');
  await expect(close.locator('svg path')).not.toHaveAttribute('transform', /.+/);
  await close.hover();
  await expect(close).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(close).toHaveCSS('border-top-width', '0px');
  expect(await symbolAlignment()).toEqual({ rightGap: expect.closeTo(0), centerOffset: expect.closeTo(0) });
  const foldedBounds = (await close.boundingBox())!;
  expect(foldedBounds.x).toBeCloseTo(idleBounds.x);
  expect(foldedBounds.y).toBeCloseTo(idleBounds.y);
  await page.screenshot({ path: testInfo.outputPath('voice-members-folded.png'), clip });
  await close.click();
  await expect(directory).toBeHidden();
  await expect(open.locator('svg path')).toHaveAttribute('transform', 'translate(24 0) scale(-1 1)');
  await open.hover();
  await expect(open).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  expect(await symbolAlignment()).toEqual({ rightGap: expect.closeTo(0), centerOffset: expect.closeTo(0) });
  await page.screenshot({ path: testInfo.outputPath('voice-sidebar-expand-symbol.png'), clip });
  await handle.click();
  await expect(toggle).toHaveAttribute('inert', '');
  await expect(page.getByTestId('participant-card')).toHaveCount(9);
  await expect(callbar.getByText('语音已连接')).toBeVisible();
  await callbar.getByRole('button', { name: '关闭麦克风' }).click();
  await expect(callbar.getByRole('button', { name: '开启麦克风' })).toBeVisible();
  await callbar.getByRole('button', { name: '开启麦克风' }).click();
  await expect(callbar.getByRole('button', { name: '关闭麦克风' })).toBeVisible();
  await page.locator('.group-main').screenshot({ path: testInfo.outputPath('voice-sidebar-collapsed.png'), animations: 'disabled' });
  await sharing(page, ['A']);
  await page.getByRole('button', { name: '观看成员A的共享画面' }).click();
  await expect(page.locator('.viewing-tile')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await handle.press('ArrowUp');
  await open.click();
  await expect(directory).toBeVisible();
  await expect(callbar.getByText('语音已连接')).toBeVisible();
});

test('放大共享画面后，贴纸面板浮在观看区上方且每张贴纸都能点到', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await sharing(page, ['A']);
  await page.getByRole('button', { name: '观看成员A的共享画面' }).click();
  await page.getByRole('button', { name: '放大聚焦画面' }).click();
  await page.getByRole('button', { name: '贴纸', exact: true }).click();
  const menu = page.getByRole('group', { name: '选择贴纸' });
  const panel = (await page.locator('.voice-panel').boundingBox())!;
  expect((await menu.boundingBox())!.y).toBeLessThan(panel.y + panel.height);
  await page.screenshot({ path: testInfo.outputPath('sticker-over-share.png'), animations: 'disabled' });
  const covered = await menu.getByRole('button').evaluateAll(buttons => buttons.filter(button => {
    const { x, y, width, height } = button.getBoundingClientRect();
    return !button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  }).map(button => button.getAttribute('aria-label')));
  expect(covered).toEqual([]);
  await menu.getByRole('button', { name: '添加贴纸：收到' }).click();
  await expect(menu).toHaveCount(0);
  await expect(page.getByRole('button', { name: '移除贴纸：收到' })).toBeVisible();
});

test('观看端打开已暂停的共享时本地显示提示，并在同一轨道恢复真实画面', async ({ page }, testInfo) => {
  const sourcePaused = (paused: boolean) => page.evaluate((value) => {
    (window as unknown as { __viewingTest: { sharePaused(id: string, paused: boolean): void } }).__viewingTest.sharePaused('A', value);
  }, paused);
  const sendFrame = (color: string) => page.evaluate((value) => {
    (window as unknown as { __viewingTest: { paintShare(id: string, width: number, height: number, color: string): void } })
      .__viewingTest.paintShare('A', 320, 180, value);
  }, color);
  await sourcePaused(true);
  const member = page.getByTestId('participant-card').filter({ hasText: '成员A' });
  await expect(member.getByRole('status').filter({ hasText: '等待对方恢复画面' })).toBeVisible();
  await member.getByRole('button', { name: '观看成员A的共享画面' }).click();
  const player = page.locator('.viewing-tile');
  await expect(player.getByText('共享画面已暂停')).toBeVisible();
  const screenshot = testInfo.outputPath('share-paused.png');
  await player.screenshot({ path: screenshot });
  const video = player.locator('video');
  await expect(video).not.toHaveClass(/is-video-ready/);
  await sourcePaused(false);
  await sendFrame('#3aa475');
  await expect(player.getByText('共享画面已暂停')).toHaveCount(0);
  await expect(video).toHaveClass(/is-video-ready/);
  const trackId = () => video.evaluate(element => ((element as HTMLVideoElement).srcObject as MediaStream).getVideoTracks()[0].id);
  const originalTrackId = await trackId();
  await sourcePaused(true);
  await expect(player.getByText('等待对方恢复画面')).toBeVisible();
  await expect(video).not.toHaveClass(/is-video-ready/);
  await video.evaluate(async (element) => {
    const cachedFrame = new Promise<void>(resolve => (element as HTMLVideoElement).requestVideoFrameCallback(() => resolve()));
    (window as unknown as { __viewingTest: { sharePaused(id: string, paused: boolean): void } }).__viewingTest.sharePaused('A', false);
    await cachedFrame;
  });
  await expect(player.getByText('等待对方恢复画面')).toBeVisible();
  await expect(video).not.toHaveClass(/is-video-ready/);
  await sendFrame('#477ad1');
  await expect(player.getByText('共享画面已暂停')).toHaveCount(0);
  await expect(video).toHaveClass(/is-video-ready/);
  expect(await trackId()).toBe(originalTrackId);
});

test('群头像绿标只显示本人所在的语音群组', async ({ page }, testInfo) => {
  const first = page.getByRole('button', { name: /^观看测试，/ });
  const second = page.getByRole('button', { name: /^另一群组，/ });
  await page.route('**/api/rtc/room-summary*', route => route.fulfill({ json: { participantCount: 1,
    participants: [{ participantIdentity: 'other', displayName: '另一群的成员' }] } }));
  const badge = first.locator('.group-call-badge');
  await expect(badge).toHaveCSS('width', '20px');
  await expect(badge).toHaveCSS('bottom', '-6px');
  for (const width of [1440, 640, 420]) {
    await page.setViewportSize({ width, height: 900 });
    const badgeBox = (await badge.boundingBox())!;
    const avatar = (await first.boundingBox())!;
    const list = (await page.locator('.group-list').boundingBox())!;
    expect(badgeBox.y).toBeGreaterThanOrEqual(list.y);
    expect(badgeBox.y + badgeBox.height).toBeLessThanOrEqual(list.y + list.height);
    expect(badgeBox.x + badgeBox.width).toBeLessThanOrEqual(list.x + list.width);
    expect(badgeBox.y + badgeBox.height - avatar.y - avatar.height).toBe(4);
    expect(badgeBox.x + badgeBox.width - avatar.x - avatar.width).toBe(4);
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await second.click();
  await expect(second).toHaveAccessibleName(/当前有语音成员/);
  await expect(second.locator('.group-call-badge')).toHaveCount(0);
  await expect(badge).toBeVisible();
  const list = (await page.locator('.group-list').boundingBox())!;
  const lastAvatar = (await second.boundingBox())!;
  await page.screenshot({ path: testInfo.outputPath('voice-badge.png'), clip: {
    x: list.x, y: list.y, width: list.width, height: lastAvatar.y + lastAvatar.height + 8 - list.y,
  } });
  await first.click();
  await page.getByRole('button', { name: '离开当前群组语音' }).click();
  await expect(page.locator('.group-call-badge')).toHaveCount(0);
});

test('语音预览遮住聊天右栏按钮，切回普通群聊后恢复操作', async ({ page }, testInfo) => {
  await page.route('**/api/rtc/room-summary*', route => {
    const { searchParams } = new URL(route.request().url());
    const participants = searchParams.get('groupId') === groups[1].id
      ? [{ participantIdentity: 'other', displayName: '语音中的成员' }] : [];
    return route.fulfill({ json: { participantCount: participants.length, participants } });
  });
  const first = page.getByRole('button', { name: /^观看测试，/ });
  const second = page.getByRole('button', { name: /^另一群组，/ });
  const preview = page.getByRole('region', { name: '当前语音成员预览' });
  const toggle = page.locator('.member-sidebar-toggle');
  const voiceCount = page.getByTestId('room-summary-count');
  await page.getByRole('button', { name: '离开当前群组语音' }).click();
  await expect(page.locator('.voice-panel')).toHaveCount(0);
  for (const expanded of [true, false]) {
    await second.click();
    await expect(preview).toContainText('语音中的成员');
    await expect(voiceCount).toHaveText('1 人');
    expect(await voiceCount.evaluate(element => {
      const heading = element.closest('.voice-heading')!;
      return heading.getBoundingClientRect().right - element.getBoundingClientRect().right;
    })).toBeCloseTo(0);
    await expect(toggle).toHaveCSS('z-index', 'auto');
    await expect(toggle).toHaveAttribute('inert', '');
    const glyph = (await toggle.locator('svg').boundingBox())!;
    const point = { x: glyph.x + glyph.width / 2, y: glyph.y + glyph.height / 2 };
    await expect.poll(() => preview.evaluate((element, { x, y }) => element.contains(document.elementFromPoint(x, y)), point)).toBe(true);
    await page.mouse.click(point.x, point.y);
    await expect(toggle).toHaveAttribute('aria-expanded', String(expanded));
    // 滚动条监听跟随滚动进度，不会随面板过渡一起结束。
    await expect.poll(() => preview.evaluate(element => element.getAnimations().some(animation =>
      animation.timeline === document.timeline && animation.playState === 'running'))).toBe(false);
    await page.screenshot({ path: testInfo.outputPath(expanded ? 'voice-preview.png' : 'voice-preview-sidebar-closed.png'),
      clip: { x: 0, y: 0, width: page.viewportSize()!.width, height: 340 } });
    await first.click();
    await expect(preview).toHaveCount(0);
    await expect(toggle).not.toHaveAttribute('inert', '');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', String(!expanded));
  }
});

test('离房和切回群组先显示已知的语音成员，慢摘要在原处更新', async ({ page }) => {
  const preview = page.getByRole('region', { name: '当前语音成员预览' });
  const count = page.getByTestId('room-summary-count');
  const first = page.getByRole('button', { name: /^观看测试，/ });
  const second = page.getByRole('button', { name: /^另一群组，/ });
  await page.route('**/api/rtc/room-occupancies', route => route.fulfill({
    json: [{ groupId: groups[1].id, participantCount: 1 }],
  }));
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/rtc/room-summary*', async route => {
    const id = new URL(route.request().url()).searchParams.get('groupId');
    await held;
    const participants = id === groups[0].id
      ? [{ participantIdentity: 'user-viewing-user', displayName: '自己' }, { participantIdentity: 'A', displayName: '成员A' }]
      : [{ participantIdentity: 'other', displayName: '另一群的成员' }];
    await route.fulfill({ json: { participantCount: participants.length, participants } });
  });
  try {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.getByRole('button', { name: '离开当前群组语音' }).click();
    await expect(count).toHaveText('8 人');
    await expect(preview).toContainText('成员H');
    await expect(preview).not.toContainText('自己');
    await second.click();
    await expect(count).toHaveText('1 人');
    await expect(preview.locator('.voice-preview-member')).toHaveCount(0);
    await first.click();
    await expect(count).toHaveText('8 人');
    await expect(preview).toContainText('成员H');
    await preview.evaluate(el => el.setAttribute('data-before-refresh', ''));
  } finally { release(); }
  await expect(count).toHaveText('1 人');
  await expect(preview).toHaveAttribute('data-before-refresh', '');
  await expect(preview.locator('.voice-preview-member strong')).toHaveText(['成员A']);
});

test('有成员的语音预览与通话面板共用同一条过渡边界', async ({ page }, testInfo) => {
  const first = page.getByRole('button', { name: /^观看测试，/ });
  const second = page.getByRole('button', { name: /^另一群组，/ });
  const panel = page.locator('.voice-panel:not([inert])');
  await page.route('**/api/rtc/room-summary*', route => route.fulfill({ json: { participantCount: 2,
    participants: [{ participantIdentity: 'other', displayName: '语音中的成员' }, { participantIdentity: 'guest', displayName: '另一位成员' }] } }));
  await second.click();
  await expect(panel).toContainText('语音中的成员');
  await first.click();
  await expect(panel.locator('.viewing-fold')).toBeVisible();
  await panel.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
  const height = (await panel.boundingBox())!.height;
  await second.click();
  const sample = () => panel.evaluate(async element => {
    const animation = element.getAnimations().find(item => item.effect instanceof KeyframeEffect
      && item.effect.getKeyframes().some(frame => frame.height));
    if (!animation || !(animation.effect instanceof KeyframeEffect)) throw new Error('语音面板高度过渡未启动');
    animation.pause();
    animation.currentTime = 55;
    await new Promise(requestAnimationFrame);
    const frames = animation.effect.getKeyframes();
    return { from: parseFloat(String(frames[0]?.height)), to: parseFloat(String(frames.at(-1)?.height)),
      height: element.getBoundingClientRect().height, bottom: element.getBoundingClientRect().bottom,
      memberTop: document.querySelector('.members-directory')!.getBoundingClientRect().top };
  });
  const preview = await sample();
  expect(preview.from).toBeCloseTo(height, 0);
  expect(preview.to).toBeLessThan(preview.from);
  expect(preview.memberTop).toBeCloseTo(preview.bottom, 0);
  await page.screenshot({ path: testInfo.outputPath('voice-preview-mid-switch.png'), clip: {
    x: 0, y: 0, width: 1440, height: Math.ceil(preview.bottom + 48),
  } });
  await first.click();
  const call = await sample();
  expect(call.from).toBeCloseTo(preview.height, 0);
  expect(call.to).toBeCloseTo(height, 0);
  await panel.evaluate(element => element.getAnimations().forEach(animation => animation.play()));
});

test('聚焦和语音预览快速反向切换，面板起止边缘和手柄连续', async ({ page }, testInfo) => {
  const first = page.getByRole('button', { name: /^观看测试，/ });
  const second = page.getByRole('button', { name: /^另一群组，/ });
  const panel = page.locator('.voice-panel:not([inert])');
  await page.route('**/api/rtc/room-summary*', route => route.fulfill({ json: { participantCount: 2,
    participants: [{ participantIdentity: 'other', displayName: '语音中的成员' }, { participantIdentity: 'guest', displayName: '另一位成员' }] } }));
  await second.click();
  await expect(panel).toContainText('语音中的成员');
  await first.click();
  await sharing(page, ['A']);
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
  await panel.evaluate(element => Promise.allSettled(element.getAnimations({ subtree: true }).map(animation => animation.finished)));

  for (const name of ['另一群组', '观看测试', '另一群组', '观看测试']) {
    const { outgoing, start } = await page.evaluate(async name => {
      const current = () => document.querySelector<HTMLElement>('.voice-panel:not([inert])')!;
      const edges = (element: HTMLElement) => {
        const rect = element.getBoundingClientRect();
        return { top: rect.top, bottom: rect.bottom };
      };
      const outgoing = edges(current());
      Array.from(document.querySelectorAll<HTMLButtonElement>('.group-button'))
        .find(button => button.getAttribute('aria-label')?.startsWith(name + '，'))!.click();
      await new Promise(requestAnimationFrame);
      const incoming = current();
      const motion = incoming.getAnimations().find(animation => animation.effect instanceof KeyframeEffect
        && animation.effect.getKeyframes().some(frame => frame.height));
      if (!motion) throw new Error('切群面板没有接续动画');
      motion.pause();
      motion.currentTime = 0;
      const start = edges(incoming);
      motion.currentTime = 55;
      return { outgoing, start };
    }, name);
    expect(start.top).toBeCloseTo(outgoing.top, 0);
    expect(start.bottom).toBeCloseTo(outgoing.bottom, 0);
  }
  await page.evaluate(() => {
    const rtc = (window as unknown as { __viewingTest: { paintShare(id: string, width: number, height: number, color: string, label: string): void } }).__viewingTest;
    rtc.paintShare('A', 640, 360, '#304554', '成员 A · 模拟共享画面');
  });
  const bounds = (await panel.boundingBox())!;
  await page.screenshot({ path: testInfo.outputPath('voice-focus-mid-switch.png'), clip: {
    x: 0, y: 0, width: 1440, height: Math.ceil(bounds.y + bounds.height + 45),
  } });
  const finish = await panel.evaluate(element => {
    const motion = element.getAnimations().find(animation => animation.effect instanceof KeyframeEffect
      && animation.effect.getKeyframes().some(frame => frame.height))!;
    motion.currentTime = Number(motion.effect!.getTiming().duration) - .01;
    const before = element.getBoundingClientRect().bottom;
    motion.finish();
    return { before, after: element.getBoundingClientRect().bottom,
      handle: element.querySelector('.viewing-fold')!.getBoundingClientRect().bottom };
  });
  expect(finish.after).toBeCloseTo(finish.before, 0);
  expect(finish.handle).toBeCloseTo(finish.after, 0);
});

test('浏览其他群时只点底栏通话群名返回，当前群名保持普通文字', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  const bar = page.getByTestId('callbar');
  const status = bar.getByRole('status');
  const back = bar.getByRole('button', { name: /返回当前通话群组/ });
  const other = page.getByRole('button', { name: /^另一群组，/ });
  await expect(back).toHaveCount(0);
  await other.click();
  await expect(status.locator('small')).toHaveText('观看测试');
  await page.mouse.move(500, 400);
  await bar.screenshot({ path: testInfo.outputPath('call-group-return.png'), animations: 'disabled' });
  await expect(back).toHaveCount(1);
  await expect(back).toHaveText('观看测试');
  await back.hover();
  // 越过悬停提示的 300ms 延时，避免刚移入就检查导致误判。
  await page.waitForTimeout(450);
  await expect(page.getByRole('tooltip', { name: '返回当前通话群组' })).toHaveCount(0);
  await expect(back).not.toHaveAttribute('title');
  const bounds = (await bar.boundingBox())!;
  await page.screenshot({ path: testInfo.outputPath('call-group-hover.png'), animations: 'disabled',
    clip: { ...bounds, y: bounds.y - 32, height: bounds.height + 32 } });
  await back.click();
  await expect(back).toHaveCount(0);
  await expect(status.locator('small')).toHaveText('观看测试');
  await expect(bar).toContainText('语音已连接');
  await page.setViewportSize({ width: 420, height: 820 });
  await other.click();
  await back.focus();
  await page.keyboard.press('Enter');
  await expect(back).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^观看测试，/ })).toHaveClass(/is-selected/);
});

test('本机切群只保留取消与切换，沿用确认时的闭麦和收听选择', { tag: '@voice-switch' }, async ({ page }, testInfo) => {
  const bar = page.getByTestId('callbar');
  const other = page.getByRole('button', { name: /^另一群组，/ });
  await page.route('**/api/rtc/voice-session', route => route.fulfill({ json: {
    state: 'ACTIVE', version: 1, groupId: groups[0]!.id, currentDevice: true,
  } }));
  await other.dblclick();
  const confirmation = page.locator('.switch-confirm');
  await expect(confirmation).toBeVisible();
  await confirmation.screenshot({ path: testInfo.outputPath('switch-local.png'), animations: 'disabled' });
  await expect(confirmation.getByRole('button')).toHaveText(['取消', '切换']);
  await bar.getByRole('button', { name: '关闭麦克风' }).click();
  await bar.getByRole('button', { name: '停止接收声音' }).click();
  await confirmation.getByRole('button', { name: '切换', exact: true }).click();
  await expect(confirmation).toHaveCount(0);
  await expect(bar).not.toContainText('观看测试');
  await expect(bar).toContainText('另一群组');
  await bar.getByRole('button', { name: '开始接收声音' }).click();
  await expect(bar.getByRole('button', { name: '开启麦克风' })).toBeEnabled();
});

test('切换语音确认条有进退过渡，取消保留当前通话', async ({ page }, testInfo) => {
  const second = page.getByRole('button', { name: /^另一群组，/ });
  await page.route('**/api/rtc/room-summary*', route => route.fulfill({ json: { participantCount: 1,
    participants: [{ participantIdentity: 'other', displayName: '语音中的成员' }] } }));
  await second.dblclick();
  const confirmation = page.locator('.switch-confirm');
  const transition = confirmation.locator('xpath=../..');
  await expect(transition).toHaveClass(/layout-reveal-enter-active/);
  await expect(transition).not.toHaveClass(/layout-reveal-enter-active/);
  await page.screenshot({ path: testInfo.outputPath('switch-confirm.png'), clip: { x: 0, y: 0, width: 1440, height: 285 } });
  await confirmation.getByRole('button', { name: '取消' }).click();
  await expect(transition).toHaveClass(/layout-reveal-leave-active/);
  await expect(transition).toHaveAttribute('inert', '');
  await expect(confirmation).toHaveCount(0);
  await expect(page.getByTestId('callbar')).toContainText('观看测试');
});

test('语音人数读取失败与切换确认共用提示条，确认优先', async ({ page }, testInfo) => {
  const second = page.getByRole('button', { name: /^另一群组，/ });
  await page.route('**/api/rtc/room-summary*', route => route.fulfill({ status: 503 }));
  await second.click();
  const feedback = page.locator('.group-feedback-bar');
  await expect(feedback).toHaveText('暂时无法查询当前语音成员');
  await expect(feedback).toHaveRole('status');
  await expect(feedback.locator('xpath=../..')).not.toHaveClass(/layout-reveal-enter-active/);
  await page.screenshot({ path: testInfo.outputPath('voice-summary-bar.png'), clip: { x: 0, y: 0, width: 1280, height: 215 } });
  await second.dblclick();
  await expect(feedback).toHaveCount(1);
  await expect(feedback).toHaveRole('alert');
  await expect(feedback.locator('span')).toHaveText('切换到“另一群组”？当前共享将停止。');
  await feedback.getByRole('button', { name: '取消' }).click();
  await expect(feedback).toHaveText('暂时无法查询当前语音成员');
});

test('成员卡片保留底部麦克风，闭麦时可预调并在画面右下角显示状态', async ({ page }, testInfo) => {
  await sharing(page, ['B']);
  await page.evaluate(() => {
    const rtc = (window as unknown as { __viewingTest: {
      microphones(ids: string[]): void; setListening(id: string, enabled: boolean): void; addShareAudio(ids: string[]): void;
      paint(width: number, height: number, color: string): void;
    } }).__viewingTest;
    rtc.microphones(['A', 'D']);
    rtc.setListening('C', false);
    rtc.addShareAudio(['B']);
    rtc.paint(320, 180, '#8c9ea8');
  });
  const cards = page.getByTestId('participant-card');
  const card = (id: string) => cards.filter({ hasText: '成员' + id });
  await expect(card('A').locator('.member-audio-status')).toHaveCount(0);
  const status = card('B').locator('.participant-media').getByRole('img', { name: '麦克风已关闭' });
  await expect(status).toBeVisible();
  await expect(status).toHaveCSS('pointer-events', 'none');
  await expect(card('B').getByRole('button', { name: '静音这路共享声音' })).toBeEnabled();
  const centers = await card('B').evaluate(element => {
    const centerX = (selector: string) => {
      const { x, width } = element.querySelector(selector)!.getBoundingClientRect();
      return x + width / 2;
    };
    return [centerX('.member-audio-status'), centerX('.member-audio-status svg'), centerX('.member-volume-anchor:last-child button svg')];
  });
  expect(Math.max(...centers) - Math.min(...centers)).toBeLessThan(0.5);
  await expect(card('C').locator('.participant-media').getByRole('img', { name: '已停止接收声音' })).toBeVisible();
  const mic = card('B').getByRole('button', { name: '成员B已闭麦，点击取消收听' });
  await expect(mic).toBeEnabled();
  await mic.press('ArrowUp');
  await expect(mic).toHaveAttribute('aria-description', /105%/);
  const memberSlider = card('B').getByRole('slider', { name: '成员B的语音音量' });
  await expect(memberSlider).toHaveAttribute('aria-valuetext', '105%');
  const sliderBounds = await memberSlider.boundingBox();
  await memberSlider.fill('0.05');
  expect(await memberSlider.boundingBox()).toEqual(sliderBounds);
  await memberSlider.fill('1.05');
  await expect(mic).toHaveCSS('color', await card('B').locator('.member-signal').evaluate(el => getComputedStyle(el).color));
  await expect(card('C').getByRole('button', { name: '成员C已闭麦，点击取消收听' })).toBeEnabled();
  await card('D').getByRole('button', { name: /点击取消收听/ }).click();
  await expect(card('D').getByRole('button', { name: /点击恢复收听/ })).toBeEnabled();
  await expect(card('D').locator('.member-audio-status')).toHaveCount(0);
  await expect(cards.first().getByRole('button', { name: '停止接收所有成员声音' })).toBeEnabled();
  await page.mouse.move(0, 0);
  await card('B').screenshot({ path: testInfo.outputPath('aligned-card.png') });
  const first = (await cards.first().boundingBox())!, last = (await card('D').boundingBox())!;
  await page.screenshot({ path: testInfo.outputPath('member-card-states.png'),
    clip: { x: first.x, y: first.y, width: last.x + last.width - first.x, height: first.height } });
  const position = await mic.boundingBox();
  await page.evaluate(() => (window as unknown as { __viewingTest: { microphones(ids: string[]): void } }).__viewingTest.microphones(['A', 'B', 'D']));
  const reopened = card('B').getByRole('button', { name: /点击取消收听/ });
  await expect(reopened).toBeEnabled();
  await expect(card('B').locator('.member-audio-status')).toHaveCount(0);
  expect(await reopened.boundingBox()).toEqual(position);
  await expect(reopened).toHaveAttribute('aria-description', /105%/);
});

test('经过成员音量按钮不抢滚轮，窗口失焦后停留仍有展开动画', async ({ page }) => {
  await sharing(page, ['B']);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const card = page.getByTestId('participant-card').filter({ hasText: '成员B' });
  const button = card.getByRole('button', { name: /点击取消收听/ });
  const rail = card.locator('.volume-rail');
  const initial = await button.getAttribute('aria-description');
  await button.hover();
  const passed = await button.evaluate(element => element.dispatchEvent(new WheelEvent('wheel',
    { deltaY: 100, bubbles: false, cancelable: true })));
  expect(passed).toBe(true);
  expect(await rail.count()).toBe(0);
  await page.mouse.move(0, 0);
  await page.waitForTimeout(320);
  await expect(rail).toHaveCount(0);
  await expect(button).toHaveAttribute('aria-description', initial!);
  await card.evaluate(element => {
    element.addEventListener('transitionrun', event => {
      if ((event.target as HTMLElement).matches('.volume-rail-surface') && (event as TransitionEvent).propertyName === 'clip-path') {
        element.setAttribute('data-rail-animated', 'true');
      }
    });
    window.dispatchEvent(new Event('blur'));
  });
  await expect(page.locator('html')).toHaveClass(/is-restoring-layout/);
  await button.hover();
  await expect(rail).toBeVisible();
  await expect(card).toHaveAttribute('data-rail-animated', 'true');
  await expect(rail).toHaveCSS('opacity', '1');
  await page.mouse.wheel(0, 100);
  await expect(button).not.toHaveAttribute('aria-description', initial!);
  await button.press('Escape');
  await expect(rail).toHaveCount(0);
  await page.mouse.move(0, 0);
  await button.hover();
  await button.press('ArrowUp');
  await button.press('Escape');
  await page.waitForTimeout(350);
  await expect(rail).toHaveCount(0);
});

test('成员卡片的两路音量向上展开，同距离拖动保持相同比例', async ({ page }, testInfo) => {
  await sharing(page, ['B']);
  await page.evaluate(() => (window as unknown as { __viewingTest: { addShareAudio(ids: string[]): void } }).__viewingTest.addShareAudio(['B']));
  const card = page.getByTestId('participant-card').filter({ hasText: '成员B' });
  // 入房时卡片和语音面板都在移动，先固定调音前的位置基准。
  await expect.poll(() => card.evaluate(element => document.getAnimations().some(animation =>
    animation.timeline === document.timeline && animation.playState === 'running'
    && (animation.effect as KeyframeEffect)?.target?.contains(element)))).toBe(false);
  const cardBounds = await card.boundingBox();
  const channels = [
    { button: '静音这路共享声音', muted: '恢复这路共享声音', slider: '成员B的媒体音量', file: 'shared-volume-up.png', max: 1, dragged: '0.725' },
    { button: /点击取消收听/, muted: /点击恢复收听/, slider: '成员B的语音音量', file: 'voice-volume-up.png', max: 2, dragged: '1.45' },
  ];
  for (const channel of channels) {
    const trigger = card.getByRole('button', { name: channel.button });
    const slider = card.getByRole('slider', { name: channel.slider });
    await trigger.hover();
    await expect(slider).toBeVisible();
    await expect(card.locator('.volume-rail-enter-active')).toHaveCount(0);
    const icon = (await trigger.locator('.member-volume-icon').boundingBox())!;
    const track = (await slider.boundingBox())!;
    const x = track.x + track.width / 2, y = Math.round(track.y + track.height / 2);
    expect(track.y + track.height).toBeLessThan(icon.y);
    expect(track.height).toBe(44);
    expect(Math.abs(x - icon.x - icon.width / 2)).toBeLessThan(1);
    await page.mouse.click(x, y);
    await expect(slider).toHaveValue(String(channel.max / 2));
    await page.mouse.down();
    await page.mouse.move(x, y - 8, { steps: 8 });
    await page.mouse.up();
    await expect(slider).toHaveValue(channel.dragged);
    await trigger.click();
    await expect(slider).toHaveValue('0');
    await expect(card.locator('.volume-rail-thumb')).toHaveClass(/is-animated/);
    await card.getByRole('button', { name: channel.muted }).click();
    await expect(slider).toHaveValue(channel.dragged);
    const after = (await card.boundingBox())!;
    for (const dimension of ['x', 'y', 'width', 'height'] as const) {
      expect(Math.abs(after[dimension] - cardBounds![dimension])).toBeLessThan(1);
    }
    await card.screenshot({ path: testInfo.outputPath(channel.file), animations: 'disabled' });
    await slider.press('Escape');
    await expect(slider).toHaveCount(0);
    await expect(trigger).toBeFocused();
  }
});

test('未设置媒体音量时，伴奏默认 60%，聚焦默认 50%，共享背景默认 25%', async ({ page }, testInfo) => {
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '语音与音频', exact: true }).click();
  await page.getByRole('button', { name: '展开媒体声音' }).click();
  const media = page.locator('.media-sound-settings');
  await expect(media.getByRole('slider', { name: '伴奏音量' })).toHaveAttribute('aria-valuetext', '60%');
  await expect(media.getByRole('slider', { name: '共享背景音量' })).toHaveAttribute('aria-valuetext', '25%');
  await expect(media.getByRole('slider', { name: '聚焦画面音量' })).toHaveAttribute('aria-valuetext', '50%');
  await expect(media.getByRole('combobox', { name: '聚焦时的背景声音' })).toHaveValue('reduce');
  await media.screenshot({ path: testInfo.outputPath('media-defaults.png'), animations: 'disabled' });
});

test('同一成员切换伴奏和共享时只显示当前音量，各自记住调节和静音', async ({ page }) => {
  const switchAudio = (music: boolean) => page.evaluate(isMusic =>
    (window as unknown as { __viewingTest: { addShareAudio(ids: string[], music: boolean): void } }).__viewingTest.addShareAudio(['A'], isMusic), music);
  const gain = () => page.evaluate(() =>
    (window as unknown as { __viewingTest: { shareVolumes(): Record<string, number> } }).__viewingTest.shareVolumes().A);
  const card = page.getByTestId('participant-card').filter({ hasText: '成员A' });
  const music = card.getByRole('button', { name: '静音这路伴奏' });
  const share = card.getByRole('button', { name: '静音这路共享声音' });
  await switchAudio(true);
  await expect.poll(gain).toBeCloseTo(0.6);
  await expect(share).toHaveCount(0);
  await music.press('ArrowDown');
  await expect.poll(gain).toBeCloseTo(0.585);
  await music.click();
  await expect.poll(gain).toBe(0);
  await sharing(page, ['A']);
  await switchAudio(false);
  await expect.poll(gain).toBeCloseTo(0.25);
  await share.press('ArrowDown');
  await expect.poll(gain).toBeCloseTo(0.24375);
  await share.hover();
  await page.mouse.down();
  await switchAudio(true);
  await expect(share).toHaveCount(0);
  await page.mouse.move(10, 10);
  await page.mouse.up();
  await expect.poll(gain).toBe(0);
  await card.getByRole('button', { name: '恢复这路伴奏' }).click();
  await expect.poll(gain).toBeCloseTo(0.585);
  await switchAudio(false);
  await expect.poll(gain).toBeCloseTo(0.24375);

  await switchAudio(true);
  await sharing(page, ['B']);
  await page.evaluate(() => (window as unknown as { __viewingTest: { addShareAudio(ids: string[]): void } }).__viewingTest.addShareAudio(['B']));
  const mixedMusic = 0.6 * 0.975 * 1.8 / (1 + 0.975);
  await expect.poll(gain).toBeCloseTo(mixedMusic, 6);
  await page.getByRole('button', { name: '观看成员B的共享画面', exact: true }).click();
  await expect.poll(gain).toBeCloseTo(mixedMusic / 4, 6);
  await page.getByRole('button', { name: '收起共享画面', exact: true }).click();
  await expect.poll(gain).toBeCloseTo(mixedMusic, 6);
});

test('聊天和网格混合背景声音，聚焦和独立窗口降低其他媒体声音', async ({ page }, testInfo) => {
  await sharing(page, ['A', 'B', 'C']);
  await page.evaluate(() => (window as unknown as { __viewingTest: { addShareAudio(ids: string[]): void } }).__viewingTest.addShareAudio(['A', 'B', 'C']));
  const volumes = () => page.evaluate(() =>
    (window as unknown as { __viewingTest: { shareVolumes(): Record<string, number> } }).__viewingTest.shareVolumes());
  const sound = (name: string) => page.getByTestId('participant-card').filter({ hasText: name }).getByRole('button', { name: '静音这路共享声音' });
  await expect.poll(volumes).toEqual({ A: expect.closeTo(0.15, 6), B: expect.closeTo(0.15, 6), C: expect.closeTo(0.15, 6) });
  await sound('成员B').press('ArrowUp');
  await expect.poll(volumes).toMatchObject({ B: expect.closeTo(0.15, 6) });
  await sound('成员B').press('ArrowDown');
  await expect(sound('成员B')).toHaveAttribute('aria-description', '当前音量 98%');
  await sound('成员B').press('ArrowDown');
  await sound('成员C').click();
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
  await expect.poll(volumes).toEqual({ A: 0.5, B: expect.closeTo(0.0548077, 6), C: 0 });
  await page.locator('.viewing-surface').first().hover();
  const focusedSound = page.locator('.viewing-action-buttons').getByRole('button', { name: '静音这路共享声音' });
  const slider = page.locator('.viewing-actions').getByRole('slider', { name: '成员A的媒体音量' });
  await focusedSound.hover();
  await expect(slider).toHaveAttribute('aria-orientation', 'vertical');
  await slider.hover();
  await page.mouse.wheel(0, 80);
  await expect(slider).toHaveValue('0.975');
  await expect.poll(volumes).toMatchObject({ A: expect.closeTo(0.4875, 6) });
  const track = (await slider.boundingBox())!, icon = (await focusedSound.locator('.member-volume-icon').boundingBox())!;
  expect(track.y + track.height).toBeLessThanOrEqual(icon.y);
  expect(Math.abs(track.x + track.width / 2 - icon.x - icon.width / 2)).toBeLessThan(1);
  await page.mouse.move(track.x + track.width / 2, track.y + 6);
  await page.mouse.down();
  await page.mouse.move(track.x + track.width / 2, track.y + track.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect(slider).toHaveAttribute('aria-valuetext', '50%');
  await expect.poll(volumes).toMatchObject({ A: expect.closeTo(0.25, 6) });
  await page.locator('.viewing-stage').screenshot({ path: testInfo.outputPath('focused-volume.png') });
  const previous = page.getByRole('button', { name: '上一个共享画面' });
  await previous.click(); // C 已单独静音。
  await expect.poll(volumes).toEqual({ A: 0.125, B: expect.closeTo(0.2375, 6), C: 0 });
  await previous.click();
  await expect.poll(volumes).toEqual({ A: expect.closeTo(0.03125, 6), B: expect.closeTo(0.475, 6), C: 0 });
  await previous.click(); // 回到 A，恢复刚设的 50%。
  await expect.poll(volumes).toEqual({ A: expect.closeTo(0.25, 6), B: expect.closeTo(0.059375, 6), C: 0 });
  await expect(page.locator('.viewing-tile')).toHaveCount(1);
  await page.setViewportSize({ width: 440, height: 800 });
  await page.locator('.viewing-surface').first().hover();
  await focusedSound.hover();
  await expect.poll(async () => {
    const bounds = await slider.boundingBox(), fold = await page.locator('.viewing-expand-members').boundingBox();
    return !!bounds && !!fold && bounds.x >= fold.x + fold.width;
  }).toBe(true);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.locator('.viewing-surface').first().hover();
  await focusedSound.hover();
  await slider.press('End');
  await page.getByRole('button', { name: '查看全部共享画面', exact: true }).click();
  const backgroundMix = { A: expect.closeTo(0.2307692, 6), B: expect.closeTo(0.2192308, 6), C: 0 };
  const focusedMix = { A: expect.closeTo(0.0576923, 6), B: expect.closeTo(0.475, 6), C: 0 };
  await expect.poll(volumes).toEqual(backgroundMix);
  await page.getByRole('button', { name: '聚焦成员B', exact: true }).click();
  await expect.poll(volumes).toEqual(focusedMix);
  const popup = page.waitForEvent('popup');
  await page.locator('.viewing-tile:not(.view-tile-leave-active) .viewing-surface').hover();
  await page.getByRole('button', { name: '弹出观看区', exact: true }).click();
  const viewer = await popup;
  await viewer.locator('.viewing-surface').hover();
  await expect.poll(volumes).toEqual(focusedMix);
  await viewer.getByRole('button', { name: '查看全部共享画面', exact: true }).click();
  await expect.poll(volumes).toEqual(backgroundMix);
  await viewer.close();
  await expect.poll(volumes).toEqual(focusedMix);
  await page.getByRole('button', { name: '收起共享画面', exact: true }).click();
  await expect.poll(volumes).toEqual(backgroundMix);

  await page.reload();
  await page.getByRole('button', { name: /^观看测试，/ }).dblclick();
  await sharing(page, ['A', 'B', 'C']);
  await page.evaluate(() => (window as unknown as { __viewingTest: { addShareAudio(ids: string[]): void } }).__viewingTest.addShareAudio(['A', 'B', 'C']));
  await expect.poll(volumes).toEqual(backgroundMix);
});

test('重连后可立即聚焦，三路缩略图分批恢复；再次断线取消旧计时', async ({ page }) => {
  await sharing(page, ['A', 'B', 'C']);
  await page.evaluate(() =>
    (window as unknown as { __viewingTest: { addShareAudio(ids: string[]): void } }).__viewingTest.addShareAudio(['A', 'B']));
  const volumes = () => page.evaluate(() =>
    (window as unknown as { __viewingTest: { shareVolumes(): Record<string, number> } }).__viewingTest.shareVolumes());
  const visibility = () => page.evaluate(() =>
    (window as unknown as { __viewingTest: { visibility(): Record<string, boolean> } }).__viewingTest.visibility());
  const connection = (status: string) => page.evaluate(value =>
    (window as unknown as { __viewingTest: { connection(value: string): void } }).__viewingTest.connection(value), status);
  await expect.poll(visibility).toMatchObject({ A: true, B: true, C: true });
  await expect.poll(volumes).toEqual({ A: expect.closeTo(0.225, 6), B: expect.closeTo(0.225, 6) });
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1_000));
  await connection('reconnecting');
  await expect.poll(visibility).toMatchObject({ A: false, B: false, C: false });
  await connection('connected');
  await page.clock.runFor(1_100);
  await expect.poll(visibility).toMatchObject({ A: true, B: false, C: false });
  await page.clock.runFor(1_500);
  await connection('reconnecting');
  await connection('connected');
  await page.clock.runFor(600);
  await expect.poll(visibility).toMatchObject({ A: false, B: false, C: false });
  await expect.poll(volumes).toEqual({ A: expect.closeTo(0.225, 6), B: expect.closeTo(0.225, 6) });
  await page.getByRole('button', { name: '观看成员C的共享画面', exact: true }).click();
  await page.clock.runFor(200);
  await expect.poll(visibility).toMatchObject({ A: false, B: false, C: true });
  await page.clock.runFor(600);
  await expect.poll(visibility).toMatchObject({ A: true, B: false, C: true });
  await page.clock.runFor(2_000);
  await expect.poll(visibility).toMatchObject({ A: true, B: true, C: true });
});

test('重连时优先恢复屏内卡片，退出后重新入房不继承恢复队列', async ({ page }) => {
  await sharing(page, ['A', 'H']);
  await page.getByRole('button', { name: '观看成员H的共享画面', exact: true }).scrollIntoViewIfNeeded();
  const visibility = () => page.evaluate(() =>
    (window as unknown as { __viewingTest: { visibility(): Record<string, boolean> } }).__viewingTest.visibility());
  const connection = (status: string) => page.evaluate(value =>
    (window as unknown as { __viewingTest: { connection(value: string): void } }).__viewingTest.connection(value), status);
  await expect.poll(visibility).toMatchObject({ A: false, H: true });
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1_000));
  await connection('reconnecting');
  await expect.poll(visibility).toMatchObject({ A: false, H: false });
  await connection('connected');
  await page.clock.runFor(1_100);
  await expect.poll(visibility).toMatchObject({ A: false, H: true });
  await page.getByRole('button', { name: '离开当前群组语音' }).click();
  await page.getByRole('button', { name: /^观看测试，/ }).dblclick();
  await sharing(page, ['A']);
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).scrollIntoViewIfNeeded();
  await expect.poll(visibility).toMatchObject({ A: true });
});

test('弱网暂停提示只替换次要预览，点击仍能主动观看并可恢复预览', async ({ page }, testInfo) => {
  await sharing(page, ['A', 'B']);
  const card = page.getByRole('button', { name: '观看成员B的共享画面', exact: true });
  const limit = (paused: boolean) => page.evaluate(value =>
    (window as unknown as { __viewingTest: { limitShare(identity: string, paused: boolean): Promise<void> } })
      .__viewingTest.limitShare('B', value), paused);
  await expect(card.locator('video')).toHaveCount(1);
  await limit(true);
  await expect(card.getByText('网络波动，已暂停预览')).toBeVisible();
  await expect(card.locator('video')).toHaveCount(1);
  await page.screenshot({ path: testInfo.outputPath('paused-preview.png') });
  await card.click();
  await expect(page.locator('.viewing-stage').getByTestId('viewer-screen').filter({ visible: true })).toHaveCount(1);
  await limit(false);
  await expect(page.getByText('网络波动，已暂停预览')).toHaveCount(0);
});

test('聚焦边缘按网格顺序循环切换并保留观看布局', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1100, height: 760 });
  await sharing(page, ['A', 'B', 'C']);
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
  const stage = page.locator('.viewing-stage');
  const caption = stage.locator('.viewing-tile:not([inert]) .viewing-caption > span').first();
  const previous = stage.getByRole('button', { name: '上一个共享画面' });
  const next = stage.getByRole('button', { name: '下一个共享画面' });
  await stage.hover();
  await expect(previous).toHaveCSS('opacity', '0');
  const height = await stage.evaluate(el => el.clientHeight);
  await previous.hover();
  await expect(previous).toHaveCSS('opacity', '1');
  await expect(next).toHaveCSS('opacity', '0');
  await expect(caption).toHaveText('成员A');
  const stageSize = await stage.evaluate(el => ({ width: el.clientWidth, height: el.clientHeight }));
  const paint = (id: string, color: string) => stage.locator('.viewing-tile:not([inert]) video').evaluate((video: HTMLVideoElement, frame) => {
    const rtc = (window as unknown as { __viewingTest: { paintShare(id: string, width: number, height: number, color: string, label: string): void } }).__viewingTest;
    return new Promise<void>(resolve => {
      video.requestVideoFrameCallback(() => resolve());
      rtc.paintShare(frame.id, frame.width, frame.height, frame.color, `成员${frame.id} · 模拟共享画面`);
    });
  }, { ...stageSize, id, color });
  await paint('A', '#89a2b2');
  await page.screenshot({ path: testInfo.outputPath('focus-left.png') });
  await previous.click();
  await expect(caption).toHaveText('成员C');
  await previous.click();
  await expect(caption).toHaveText('成员B');
  await next.click();
  await expect(caption).toHaveText('成员C');
  await expect(next).toHaveCSS('opacity', '1');
  await expect(previous).toHaveCSS('opacity', '0');
  await paint('C', '#51664f');
  await page.screenshot({ path: testInfo.outputPath('focus-right.png') });
  await next.click();
  await expect(caption).toHaveText('成员A');
  expect(await stage.evaluate(el => el.clientHeight)).toBe(height);
  await expect(page.locator('.viewing-members-panel')).toBeVisible();
  await sharing(page, ['A', 'C']);
  await previous.click();
  await expect(caption).toHaveText('成员C');
  await next.click();
  await expect(caption).toHaveText('成员A');
  await stage.hover();
  await expect(stage.locator('.viewing-tile')).toHaveCount(1);
  await stage.getByRole('button', { name: '占满窗口' }).click();
  await previous.click();
  await expect(caption).toHaveText('成员C');
  await expect(page.locator('.call-viewing-panel')).toHaveClass(/is-expanded/);
  await expect(stage.locator('.viewing-tile')).toHaveCount(1);
  await stage.hover();
  const popup = page.waitForEvent('popup');
  await stage.getByRole('button', { name: '弹出观看区' }).click();
  const viewer = await popup;
  await viewer.getByRole('button', { name: '下一个共享画面' }).click();
  await expect(viewer.locator('.viewing-tile:not([inert]) .viewing-caption > span').first()).toHaveText('成员A');
  await viewer.locator('.viewing-stage').hover();
  await expect(viewer.locator('.viewing-tile')).toHaveCount(1);
  await viewer.getByRole('button', { name: '返回主界面' }).click();
  await stage.hover();
  await expect(stage.locator('.viewing-tile')).toHaveCount(1);
  await stage.getByRole('button', { name: '查看全部共享画面' }).click();
  await expect(previous).toHaveCount(0);
  await stage.getByRole('button', { name: '聚焦成员A' }).click();
  await sharing(page, ['A']);
  await expect(next).toHaveCount(0);
  await expect(previous).toHaveCount(0);
});

test('群菜单与通话菜单从各自按钮展开，Esc 立即退回入口', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  for (const label of ['群组菜单', '麦克风选项', '收听选项', '共享选项']) {
    const trigger = page.getByRole('button', { name: label, exact: true });
    const frame = await trigger.evaluate(async (button: HTMLButtonElement) => {
      button.focus();
      button.click();
      await new Promise(requestAnimationFrame);
      const menu = button.nextElementSibling!;
      const motion = menu.getAnimations().find(a => a instanceof CSSAnimation && a.animationName === 'surface-in');
      return { duration: motion?.effect?.getTiming().duration, start: getComputedStyle(menu).getPropertyValue('--surface-offset').trim() };
    });
    expect(frame).toEqual({ duration: 120, start: label === '群组菜单' ? '0 -4px' : '0 4px' });
    await page.keyboard.press('Escape');
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect(trigger).toBeFocused();
  }
});

test('共享从可见缩略图展开，中途退出不保留旧视频和动画', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await sharing(page, ['A', 'B']);
  const trigger = page.getByRole('button', { name: '观看成员A的共享画面', exact: true });
  await expect(trigger.locator('video')).toHaveClass(/is-video-ready/);
  const result = await trigger.evaluate(async (button: HTMLElement) => {
    button.click();
    await new Promise(requestAnimationFrame);
    const video = document.querySelector('.viewing-tile video')!;
    const motion = video.getAnimations().find(a => (a.effect as KeyframeEffect).getKeyframes().some(k => k.scale));
    const duration = motion?.effect?.getTiming().duration;
    document.querySelector<HTMLButtonElement>('[aria-label="退出观看"]')!.click();
    await new Promise(requestAnimationFrame);
    return { duration, connected: video.isConnected, state: motion?.playState };
  });
  expect(result).toEqual({ duration: 210, connected: false, state: 'idle' });
  await expect(trigger).toBeVisible();
});

test('从缩略图进入聚焦只提升选中的实际订阅，退出后恢复低层', async ({ page }) => {
  await sharing(page, ['A', 'B']);
  const quality = () => page.evaluate(() =>
    (window as unknown as { __viewingTest: { quality(): Record<string, number> } }).__viewingTest.quality());
  // 数值来自固定 SDK 的 UpdateSettings 信令，LOW = 0，HIGH = 2。
  await expect.poll(quality).toMatchObject({ A: 0, B: 0 });
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
  await expect.poll(quality).toMatchObject({ A: 2, B: 0 });
  const surface = page.locator('.viewing-grid.is-focus .viewing-surface');
  await expect(surface).toHaveCSS('animation-name', 'viewing-picture-in');
  await surface.hover();
  await page.getByRole('button', { name: '退出观看', exact: true }).click();
  await expect.poll(quality).toMatchObject({ A: 0, B: 0 });
  const preview = page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).locator('video.is-video-ready');
  await expect(preview).toHaveCSS('animation-name', 'viewing-picture-in');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(preview).toHaveCSS('animation-name', 'none');
});

test('窄网格保留刚聚焦画面的中层，其余画面维持低层', async ({ page }) => {
  await page.setViewportSize({ width: 1060, height: 820 });
  await sharing(page, ['A', 'B', 'C', 'D']);
  const quality = () => page.evaluate(() =>
    (window as unknown as { __viewingTest: { quality(): Record<string, number> } }).__viewingTest.quality());
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
  await expect.poll(quality).toMatchObject({ A: 2, B: 0 });
  const stage = page.locator('.viewing-stage');
  await stage.hover();
  await stage.getByRole('button', { name: '查看全部共享画面', exact: true }).click();
  await expect.poll(quality).toMatchObject({ A: 1, B: 0, C: 0, D: 0 });
  const limit = (quality?: number) => page.evaluate(quality =>
    (window as unknown as { __viewingTest: { limitShare(id: string, paused: boolean, quality?: number): Promise<void> } })
      .__viewingTest.limitShare('A', false, quality), quality);
  await limit(1);
  await expect.poll(quality).toMatchObject({ A: 0, B: 0, C: 0, D: 0 });
  await stage.getByRole('button', { name: '聚焦成员A', exact: true }).click();
  await expect.poll(quality).toMatchObject({ A: 1 });
  await stage.hover();
  await stage.getByRole('button', { name: '查看全部共享画面', exact: true }).click();
  await expect.poll(quality).toMatchObject({ A: 0 });
  await limit();
  await expect.poll(quality).toMatchObject({ A: 1, B: 0, C: 0, D: 0 });
  await stage.getByRole('button', { name: '聚焦成员B', exact: true }).click();
  await expect.poll(quality).toMatchObject({ B: 2 });
  await stage.hover();
  await stage.getByRole('button', { name: '查看全部共享画面', exact: true }).click();
  await expect.poll(quality).toMatchObject({ A: 0, B: 1, C: 0, D: 0 });
  await stage.getByRole('button', { name: '聚焦成员D', exact: true }).click();
  await expect.poll(quality).toMatchObject({ D: 2 });
  await stage.hover();
  await stage.getByRole('button', { name: '查看全部共享画面', exact: true }).click();
  await expect.poll(quality).toMatchObject({ A: 0, B: 0, C: 0, D: 0 });
});

test('观看状态使用实际往返延迟，滚轮进网格且网格选中一路后放大', async ({ page }, testInfo) => {
  const memberSignal = (name: string) => page.getByTestId('participant-card').filter({ hasText: name }).locator('.member-signal .signal-bars');
  const tooltip = page.getByRole('tooltip');
  async function captureSignal(name: string) {
    await expect(tooltip).toBeVisible();
    await page.evaluate(() => Promise.all(document.getAnimations().filter(animation =>
      (animation.effect as KeyframeEffect)?.target?.matches('.hover-hint')).map(animation => animation.finished)));
    const bounds = (await tooltip.boundingBox())!;
    await page.screenshot({ path: testInfo.outputPath(name), clip: {
      x: Math.max(0, bounds.x - 165), y: Math.max(0, bounds.y - 36), width: bounds.width + 185, height: bounds.height + 72,
    } });
  }
  const audioOnly = memberSignal('成员C');
  await audioOnly.hover();
  await expect(tooltip).toContainText('延迟：暂无数据');
  await page.evaluate(() => (window as unknown as { __viewingTest: { transport(id: string, ms: number): void } }).__viewingTest.transport('C', 32));
  await expect(tooltip).toContainText('连接质量：良好 延迟：32 ms');
  await expect(tooltip).not.toContainText('画面');
  await captureSignal('voice-member.png');
  await page.mouse.move(2, 2);
  await expect(tooltip).toHaveCount(0);
  await page.keyboard.press('Tab');
  await audioOnly.focus();
  await expect(audioOnly).toHaveAccessibleDescription(/延迟：32 ms/);
  await audioOnly.blur();
  const latency = page.locator('.callbar .latency');
  await page.evaluate(() => (window as unknown as { __viewingTest: { transport(id: string, ms: number): void } }).__viewingTest.transport('local', 38));
  await expect(latency).toHaveText('38 ms');
  await page.locator('.callbar .signal-bars').hover();
  await expect(tooltip).toHaveText('连接质量：良好 延迟：38 ms');
  await captureSignal('voice-self.png');
  await sharing(page, ['A', 'B']);
  await page.evaluate(() => (window as unknown as { __viewingTest: { microphones(ids: string[]): void } }).__viewingTest.microphones([]));
  await page.evaluate(() => {
    const room = (window as unknown as { __viewingTest: { control(id: string): void; addShareAudio(ids: string[]): void } }).__viewingTest;
    room.control('A');
    room.addShareAudio(['A']);
  });
  await page.getByRole('button', { name: '观看成员A的共享画面' }).click();
  const connection = page.locator('.viewing-tile .viewing-connection');
  await expect(connection).not.toHaveAttribute('title');
  await expect(latency).toHaveText('38 ms');
  await expect(connection.locator('.latency')).toHaveCount(0);
  const cardSignal = page.locator('.participant-card.is-card .participant-name .member-signal').first();
  const bounds = await cardSignal.boundingBox();
  expect(bounds!.width).toBe(bounds!.height);
  await page.locator('.viewing-surface').hover();
  await connection.locator('.signal-bars').hover();
  const initialWidth = (await connection.boundingBox())!.width;
  for (const ms of [9, 100]) {
    await page.evaluate(value => (window as unknown as { __viewingTest: { transport(id: string, ms: number): void } }).__viewingTest.transport('A', value), ms);
    await expect(connection.locator('.signal-bars')).toHaveAccessibleDescription(new RegExp('延迟：' + ms + ' ms'));
    await expect(latency).toHaveText('38 ms');
    expect((await connection.boundingBox())!.width).toBe(initialWidth);
    await expect(cardSignal.locator('i')).toHaveCount(3);
    await expect(cardSignal.locator('.lit')).toHaveCount(2);
    await expect(page.locator('.viewing-tile .signal-bars .lit')).toHaveCount(2);
  }
  await expect(page.getByRole('tooltip')).toContainText('连接质量：良好 延迟：100 ms');
  await expect(page.getByRole('tooltip')).toContainText('画面：1280×720 · 60 fps');
  await page.screenshot({ path: testInfo.outputPath('focus-network.png') });
  await memberSignal('成员A').hover();
  await expect(memberSignal('成员A')).toHaveAccessibleDescription(/连接质量：良好.*延迟：100 ms.*画面：1280×720 · 60 fps/s);
  await page.locator('.viewing-surface').hover();
  await page.mouse.wheel(0, 120);
  await expect(page.locator('.viewing-tile')).toHaveCount(2);
  await page.getByRole('button', { name: '聚焦成员B' }).click();
  await expect(page.locator('.viewing-tile')).toHaveCount(1);
  await expect(page.getByRole('region', { name: '语音成员', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '占满窗口' }).click();
  await expect(page.getByRole('button', { name: '展开成员' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: '展开成员' })).toBeVisible();
});

test('Esc 在画面外也逐层退出占满窗口、聚焦和网格，长按不连退', async ({ page }) => {
  await sharing(page, ['A', 'B']);
  const input = page.getByRole('textbox', { name: '消息内容' });
  const panel = page.locator('#inline-call-view');
  const tiles = panel.locator('.viewing-tile:not([inert])');
  for (const count of [1, 2]) {
    await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
    await input.fill('继续聊天');
    if (count === 2) await panel.locator('.viewing-stage').dispatchEvent('wheel', { deltaY: 120 });
    await expect(tiles).toHaveCount(count);
    await expect(input).toBeFocused();
    await input.dispatchEvent('keydown', { key: 'Escape', isComposing: true });
    await expect(tiles).toHaveCount(count);
    await tiles.first().hover();
    await tiles.first().getByRole('button', { name: '占满窗口' }).click();
    await expect(panel).toHaveClass(/is-expanded/);
    await page.locator(':focus').blur();
    await page.keyboard.down('Escape');
    await expect(panel).not.toHaveClass(/is-expanded/);
    await page.keyboard.down('Escape');
    await page.keyboard.up('Escape');
    await expect(tiles).toHaveCount(count);
    await input.focus();
    await page.keyboard.press('Escape');
    await expect(tiles).toHaveCount(0);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('继续聊天');
  }
});

test('Esc 先取消回复、修改和菜单操作，保留聚焦画面和原草稿', async ({ page }) => {
  await page.route('**/api/groups/viewing-group-0/messages**', route => route.fulfill({ json: {
    messages: [{ id: 'own', senderUserId: user.id, senderNickname: user.nickname, type: 'TEXT',
      content: '之前的消息', createdAt: '2026-10-10T00:00:00Z', attachment: null }],
    hasMore: false, replySupported: true, editCursor: 0, deletionCursor: 0,
  } }));
  await page.reload();
  await page.getByRole('button', { name: /^观看测试，/ }).dblclick();
  await sharing(page, ['A']);
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
  const input = page.getByRole('textbox', { name: '消息内容' });
  const tile = page.locator('.viewing-tile:not([inert])');
  await input.fill('原草稿');
  for (const action of ['回复', '修改']) {
    await page.getByText('之前的消息', { exact: true }).hover();
    if (action === '修改') await page.locator('[data-message-id="own"]').getByRole('button', { name: '更多', exact: true }).click();
    await page.getByRole('button', { name: new RegExp('^' + action + '.*消息$') }).click();
    const cancel = page.getByRole('button', { name: '取消' + action });
    await expect(input).toBeFocused();
    await input.dispatchEvent('keydown', { key: 'Escape', isComposing: true });
    await expect(cancel).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(cancel).toHaveCount(0);
    await expect(input).toHaveValue('原草稿');
    await expect(tile).toBeVisible();
  }
  const menu = page.getByRole('button', { name: '个人菜单', exact: true });
  await menu.click();
  await expect(menu).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await expect(menu).toBeFocused();
  await expect(tile).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(tile).toHaveCount(0);
});

test('Esc 取消群组拖动或拒绝远控请求时不收起观看', async ({ page }) => {
  await sharing(page, ['A']);
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
  const tile = page.locator('.viewing-tile:not([inert])');
  const target = (await page.getByRole('button', { name: /^另一群组，/ }).boundingBox())!;
  await page.getByRole('button', { name: /^观看测试，/ }).hover();
  await page.mouse.down();
  await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2);
  await expect(page.locator('.group-list')).toHaveClass(/is-sorting/);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(page.locator('.group-list')).not.toHaveClass(/is-sorting/);
  await expect(tile).toBeVisible();

  await page.evaluate(() => (window as unknown as { __viewingTest: { requestControl(id: string): void } }).__viewingTest.requestControl('A'));
  const dialog = page.getByRole('dialog', { name: /申请远程控制/ });
  await expect(dialog).toBeVisible();
  await page.locator(':focus').blur();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await expect(tile).toBeVisible();
  await dialog.getByRole('button', { name: '拒绝', exact: true }).press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(tile).toBeVisible();
});

test('整体收起和展开保留成员、聚焦或网格布局以及聊天草稿', async ({ page }, testInfo) => {
  await sharing(page, ['A', 'B']);
  const input = page.getByRole('textbox', { name: '消息内容' });
  await input.fill('继续聊天');
  const members = page.getByRole('region', { name: '语音成员', exact: true });
  const handle = page.locator('.viewing-fold');
  for (const mode of ['成员', '聚焦', '网格']) {
    if (mode === '聚焦') {
      await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
    }
    if (mode === '网格') await page.getByRole('button', { name: '查看全部共享画面', exact: true }).click();
    if (mode !== '成员') {
      await handle.click();
      await expect(members).toBeVisible();
      await expect(page.locator('.viewing-stage')).toHaveCSS('height', '0px');
    }
    await handle.press('ArrowUp');
    await expect(members).toHaveCount(0);
    await expect(page.locator('.viewing-stage')).toHaveCSS('height', '0px');
    await input.press('Escape');
    await expect(page.getByTestId('callbar')).toBeVisible();
    await expect(input).toHaveValue('继续聊天');
    if (mode === '聚焦') await page.screenshot({ path: testInfo.outputPath('view-folded.png') });
    await handle.click();
    await expect(members).toBeVisible();
    await expect(page.locator('.viewing-stage')).toHaveCSS('height', '0px');
    if (mode !== '成员') await handle.click();
    if (mode === '网格') await expect(page.getByRole('button', { name: '聚焦成员B', exact: true })).toBeVisible();
    else await expect(members).toBeVisible();
    if (mode === '聚焦') {
      await expect(page.getByRole('button', { name: '查看全部共享画面', exact: true })).toBeVisible();
      await expect.poll(() => page.locator('.voice-panel').evaluate(element => element.getAnimations({ subtree: true }).length)).toBe(0);
      await page.screenshot({ path: testInfo.outputPath('view-expanded.png') });
    }
  }
});

test('群头像短暂停留不弹标签，停满 300 毫秒才显示', async ({ page }) => {
  const avatar = page.getByRole('button', { name: /^观看测试，/ });
  const hint = page.getByRole('tooltip');
  await page.clock.install({ time: new Date('2026-11-20T12:00:00Z') });
  await page.clock.pauseAt(new Date('2026-11-20T12:00:01Z'));
  const anchor = avatar.locator('..');
  await anchor.dispatchEvent('pointerenter', { pointerType: 'mouse' });
  await page.clock.runFor(250);
  expect(await hint.count()).toBe(0);
  await anchor.dispatchEvent('pointerleave');
  await page.clock.runFor(100);
  expect(await hint.count()).toBe(0);
  await anchor.dispatchEvent('pointerenter', { pointerType: 'mouse' });
  await page.clock.runFor(300);
  await expect(hint).toHaveCount(1);
});

test('群头像提示在右侧进退，显示通话状态且不重复系统提示', async ({ page }) => {
  const joined = page.getByRole('button', { name: /^观看测试，/ });
  const other = page.getByRole('button', { name: /^另一群组，/ });
  await expect(joined).not.toHaveAttribute('title');
  await page.mouse.move(500, 400);
  await joined.hover();
  const hint = page.getByRole('tooltip');
  await expect(hint).toHaveText('观看测试 · 语音中');
  await expect.poll(() => hint.evaluate(element => getComputedStyle(element).opacity)).toBe('1');
  const anchor = (await joined.boundingBox())!, bounds = (await hint.boundingBox())!;
  const rail = (await page.locator('.group-rail').boundingBox())!;
  expect(bounds.x - rail.x - rail.width).toBeCloseTo(10, 0);
  expect(Math.abs(bounds.y + bounds.height / 2 - anchor.y - anchor.height / 2)).toBeLessThan(1);
  expect(await joined.getAttribute('aria-describedby')).toBe(await hint.getAttribute('id'));
  await page.screenshot({ path: test.info().outputPath('group-hover-hint.png') });
  const leaveFrames = await joined.evaluate(async element => {
    element.parentElement!.dispatchEvent(new PointerEvent('pointerleave'));
    const samples: { opacity: number; x: number }[] = [];
    for (let i = 0; i < 15; i++) {
      await new Promise(requestAnimationFrame);
      const hint = document.querySelector('[role="tooltip"]');
      if (!hint) break;
      const style = getComputedStyle(hint);
      samples.push({ opacity: Number(style.opacity), x: style.transform === 'none' ? 0 : new DOMMatrix(style.transform).m41 });
    }
    return samples;
  });
  expect(leaveFrames.some(frame => frame.opacity > 0 && frame.opacity < 1 && frame.x < 0)).toBe(true);
  await other.hover();
  await expect(hint).toHaveText('另一群组');
  await other.click();
  await expect(hint).toHaveCount(0);
  await expect(page.locator('.group-header')).toContainText('另一群组');
  await page.mouse.move(500, 400);
  await page.keyboard.press('Tab');
  await joined.focus();
  await expect(hint).toHaveText('观看测试 · 语音中');
  await page.keyboard.press('Escape');
  await expect(hint).toHaveCount(0);
  await joined.hover();
  await expect(hint).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(hint).toHaveCount(0);
});

test('成员卡片短按静音、拖动调节后与底部收听面板同步', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.evaluate(() => (window as unknown as { __viewingTest: { microphones(ids: string[]): void } }).__viewingTest.microphones(['A']));
  const local = page.getByTestId('participant-card').first();
  const microphone = local.getByRole('button', { name: '关闭自己的麦克风', exact: true });
  const previous = await page.evaluate(() => JSON.stringify(localStorage));
  await microphone.hover();
  await microphone.dispatchEvent('wheel', { deltaY: -100 });
  await microphone.dispatchEvent('pointerdown', { button: 0, pointerId: 1, clientY: 200 });
  await microphone.dispatchEvent('pointermove', { pointerId: 1, clientY: 100 });
  await microphone.dispatchEvent('pointerup', { pointerId: 1, clientY: 100 });
  expect(await page.evaluate(() => JSON.stringify(localStorage))).toBe(previous);
  await expect(page.locator('.participant-volume-popover, .participant-volume-dragger')).toHaveCount(0);
  await microphone.click();
  await expect(local.getByRole('button', { name: '开启自己的麦克风', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '收听选项', exact: true }).click();
  await page.getByRole('button', { name: '成员音量', exact: true }).click();
  const volume = page.getByRole('slider', { name: '成员A接收音量', exact: true });
  await volume.fill('2');
  await expect(volume).toHaveValue('2');
  await page.keyboard.press('Escape');
  await expect(volume).toBeHidden();
  await expect(page.getByRole('button', { name: '成员音量', exact: true })).toBeFocused();
  await page.getByRole('button', { name: '收听选项', exact: true }).click();
  const remote = page.getByTestId('participant-card').filter({ hasText: '成员A' });
  await remote.getByRole('button', { name: /点击取消收听/ }).click();
  await remote.getByRole('button', { name: /点击恢复收听/ }).click();
  const voice = remote.getByRole('button', { name: /点击取消收听/ });
  await voice.hover();
  const box = (await voice.boundingBox())!;
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  const control = remote.locator('.volume-rail');
  await expect(control).toHaveCSS('opacity', '1');
  await expect(voice).toHaveAttribute('aria-description', /200%/);
  await page.mouse.move(x, y + 42);
  await expect(voice).toHaveAttribute('aria-description', /100%/);
  await page.mouse.up();
  await expect(control).toHaveCount(0);
  await expect(voice).toHaveAttribute('aria-pressed', 'false');
  await voice.hover();
  await expect(control).toHaveCSS('opacity', '1');
  const strip = remote.locator('xpath=ancestor::*[contains(@class,"horizontal-viewport")][1]');
  const beforeWheel = await strip.evaluate(element => element.scrollLeft);
  await page.mouse.wheel(0, -100);
  await expect(voice).toHaveAttribute('aria-description', /105%/);
  await page.mouse.wheel(0, 100);
  await expect(voice).toHaveAttribute('aria-description', /100%/);
  await page.mouse.move(0, 0);
  await expect(control).toHaveCount(0);
  expect(await strip.evaluate(element => element.scrollLeft)).toBe(beforeWheel);
  await page.getByRole('button', { name: '收听选项', exact: true }).click();
  await page.getByRole('button', { name: '成员音量', exact: true }).click();
  await expect(volume).toHaveValue('1');
  const submenu = page.getByRole('region', { name: '成员音量', exact: true });
  const parent = page.getByRole('region', { name: '收听选项', exact: true });
  await expect(volume).toBeFocused();
  await expect(submenu).toHaveCSS('opacity', '1');
  const parentBounds = (await parent.boundingBox())!;
  expect((await submenu.boundingBox())!.x).toBeGreaterThan(parentBounds.x + parentBounds.width);
  await page.screenshot({ path: test.info().outputPath('member-volume-panel.png') });
  await page.setViewportSize({ width: 480, height: 600 });
  await expect(parent).toBeHidden();
  const back = submenu.getByRole('button', { name: '返回收听选项' });
  await expect(back).toBeInViewport();
  await page.screenshot({ path: test.info().outputPath('member-volume-compact.png') });
  await submenu.getByRole('slider').last().scrollIntoViewIfNeeded();
  await expect(submenu.getByRole('slider').last()).toBeInViewport();
  await back.click();
  await expect(parent.getByRole('button', { name: '成员音量', exact: true })).toBeFocused();
});

test('后台暂时不可测量时保留观看尺寸，切回后原位显示且不重建视频', async ({ page }) => {
  await sharing(page, ['A']);
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
  const panel = page.locator('.call-viewing-panel');
  const tile = page.locator('.viewing-tile');
  const video = await tile.locator('video').elementHandle();
  await expect.poll(() => panel.evaluate(element => element.getAnimations({ subtree: true }).length)).toBe(0);
  const samples = await panel.evaluate(async element => {
    const panel = element as HTMLElement;
    const tile = panel.querySelector<HTMLElement>('.viewing-tile')!;
    const before = { width: tile.style.width, height: tile.style.height };
    const frame = () => new Promise(requestAnimationFrame);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    panel.style.display = 'none';
    for (let i = 0; i < 5; i++) await frame();
    const hidden = { width: tile.style.width, height: tile.style.height };
    panel.style.removeProperty('display');
    Reflect.deleteProperty(document, 'visibilityState');
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
    const restored = [];
    for (let i = 0; i < 18; i++) {
      await frame();
      restored.push({ width: tile.getBoundingClientRect().width, height: tile.getBoundingClientRect().height });
    }
    return { before, hidden, restored };
  });
  expect(samples.hidden).toEqual(samples.before);
  for (const bounds of samples.restored) {
    expect(bounds.width).toBeCloseTo(Number.parseFloat(samples.before.width), 0);
    expect(bounds.height).toBeCloseTo(Number.parseFloat(samples.before.height), 0);
  }
  expect(await video!.evaluate(element => element === document.querySelector('.viewing-tile video'))).toBe(true);
  await expect(tile).toHaveCSS('transition-property', 'width, height');
  const resized = await panel.evaluate(async element => {
    const panel = element as HTMLElement;
    const tile = panel.querySelector<HTMLElement>('.viewing-tile')!;
    const frame = () => new Promise(requestAnimationFrame);
    window.dispatchEvent(new Event('blur'));
    panel.style.display = 'none';
    panel.style.width = `${panel.parentElement!.clientWidth - 120}px`;
    await frame();
    panel.style.removeProperty('display');
    window.dispatchEvent(new Event('focus'));
    const frames = [];
    for (let i = 0; i < 18; i++) {
      await frame();
      frames.push({ width: tile.getBoundingClientRect().width,
        moving: tile.getAnimations().some(animation => animation.playState === 'running') });
    }
    return { frames, target: Number.parseFloat(tile.style.width) };
  });
  expect(resized.target).toBeLessThan(Number.parseFloat(samples.before.width));
  expect(resized.frames.every(frame => !frame.moving)).toBe(true);
  for (const frame of resized.frames.slice(2)) expect(frame.width).toBeCloseTo(resized.target, 0);
});

for (const viewport of [{ width: 1440, height: 1000 }, { width: 960, height: 760 }]) {
  test(`单画面聚焦与网格垂直居中连续伸缩，快速反向不补动：${viewport.width}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await sharing(page, ['A']);
    await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
    const tile = page.locator('.viewing-tile');
    const video = await tile.locator('video').elementHandle();
    await expect.poll(() => page.locator('.voice-panel').evaluate(element => element.getAnimations({ subtree: true }).length)).toBe(0);
    for (const reverse of [false, false, true]) {
      const samples = await tile.evaluate(async (element, reverse) => {
        const surface = element.querySelector<HTMLElement>('.viewing-action-buttons button')!;
        const frame = () => new Promise(requestAnimationFrame);
        const read = () => {
          const rect = element.getBoundingClientRect();
          const stage = element.closest('.viewing-stage')!.getBoundingClientRect();
          return { width: rect.width, height: rect.height, top: rect.top + rect.height / 2 - stage.top - stage.height / 2,
            center: rect.left + rect.width / 2 - stage.left - stage.width / 2 };
        };
        const samples = [read()];
        surface.click();
        for (let i = 0; i < 30; i++) {
          await frame();
          samples.push(read());
          if (reverse && i === 4) surface.click();
        }
        await Promise.allSettled(element.getAnimations().map(animation => animation.finished));
        samples.push(read());
        return samples;
      }, reverse);
      for (const sample of samples) {
        expect(Math.abs(sample.center)).toBeLessThanOrEqual(1);
        expect(Math.abs(sample.top)).toBeLessThanOrEqual(1);
      }
      if (reverse) {
        expect(samples.at(-1)!.width).toBeCloseTo(samples[0]!.width, 0);
        expect(samples.at(-1)!.height).toBeCloseTo(samples[0]!.height, 0);
      } else {
        for (const dimension of ['width', 'height'] as const) {
          const direction = Math.sign(samples.at(-1)![dimension] - samples[0]![dimension]);
          for (let i = 1; i < samples.length; i++) {
            expect((samples[i]![dimension] - samples[i - 1]![dimension]) * direction).toBeGreaterThanOrEqual(-1);
          }
        }
      }
    }
    expect(await video!.evaluate(element => element === document.querySelector('.viewing-tile video'))).toBe(true);
  });
}

test('横向浏览渐变跟随滚动位置，键盘滚动遵循减少动态效果设置', async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 900 });
  const strip = page.getByRole('region', { name: '语音成员', exact: true });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(strip).toHaveClass(/can-scroll-right/);
  await expect(page.locator('.scroll-arrow')).toHaveCount(0);
  await strip.focus();
  const immediate = await strip.evaluate(element => {
    element.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    return Math.abs(element.scrollLeft - element.clientWidth * 0.75);
  });
  expect(immediate).toBeLessThanOrEqual(1);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect(strip).toHaveClass(/can-scroll-left/);
  const motion = await strip.evaluate(async element => {
    const before = element.scrollLeft;
    element.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    const immediate = element.scrollLeft;
    await new Promise(resolve => setTimeout(resolve, 50));
    return { before, immediate, during: element.scrollLeft };
  });
  expect(motion.immediate).toBe(motion.before);
  expect(motion.during).toBeGreaterThan(0);
  expect(motion.during).toBeLessThan(motion.before);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await strip.press('ArrowLeft');
  await expect.poll(() => strip.evaluate(element => element.scrollLeft)).toBe(0);
  await strip.evaluate(element => { element.scrollLeft = element.scrollWidth; });
  await expect(strip).toHaveClass(/can-scroll-left/);
  await expect(strip).not.toHaveClass(/can-scroll-right/);
  await expect(strip).toHaveCSS('mask-image', /linear-gradient/);
  await expect(page.locator('.message-list')).toHaveCSS('mask-image', 'none');
});

test('聚焦卡片只隐藏重复预览，按可用空间居中且不干扰后续手动滚动', async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 900 });
  await sharing(page, ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']);
  const strip = page.getByRole('region', { name: '语音成员', exact: true });
  const card = page.locator('[data-scroll-key="D"]');
  await card.getByRole('button', { name: '观看成员D的共享画面', exact: true }).click();
  await page.mouse.move(950, 850);
  await expect(card.locator('video')).toHaveCount(0);
  await expect(card.getByRole('status')).toHaveText('已聚焦');
  await expect(card.getByRole('status')).toBeVisible();
  expect(await card.locator('.participant-media').evaluate(el => getComputedStyle(el, '::after').content)).toBe('none');
  await expect(page.locator('.viewing-tile video')).toHaveCount(1);
  const mainVideo = await page.locator('.viewing-tile video').elementHandle();
  await expect.poll(() => strip.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    const card = element.querySelector('[data-scroll-key="D"]')!.getBoundingClientRect();
    return Math.abs(card.left + card.width / 2 - bounds.left - element.clientWidth / 2);
  })).toBeLessThan(2);
  await expect.poll(() => page.evaluate(() => (window as unknown as {
    __viewingTest: { visibility(): Record<string, boolean> }
  }).__viewingTest.visibility().D)).toBe(true);
  await strip.evaluate(element => { element.scrollLeft = 0; });
  await sharing(page, ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']);
  expect(await strip.evaluate(element => element.scrollLeft)).toBe(0);
  expect(await mainVideo!.evaluate(element => element.isConnected)).toBe(true);
  await page.getByRole('button', { name: '观看成员H的共享画面', exact: true }).click();
  await expect.poll(() => strip.evaluate(element => element.scrollWidth - element.clientWidth - element.scrollLeft)).toBeLessThan(2);
  await page.getByRole('button', { name: '观看成员H的共享画面', exact: true }).click();
  await expect(page.locator('.viewing-tile')).toHaveCount(1);
  await page.locator('.viewing-tile').hover();
  await page.getByRole('button', { name: '退出观看', exact: true }).click();
  await expect(page.locator('.viewing-tile')).toHaveCount(0);
  await expect(page.locator('[data-scroll-key="H"] video')).toHaveCount(1);
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
  await expect.poll(() => strip.evaluate(element => element.scrollLeft)).toBe(0);
  await expect(page.getByRole('button', { name: '查看全部共享画面', exact: true })).toHaveAttribute('title', '点击查看全部共享画面');
  await page.getByRole('button', { name: '查看全部共享画面', exact: true }).click();
  await expect(page.locator('.viewing-tile')).toHaveCount(8);
});

test('聚焦时双向滚轮进入网格，切换惯性不滚动网格', async ({ page }) => {
  await page.setViewportSize({ width: 650, height: 680 });
  await sharing(page, ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']);
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
  const stage = page.locator('.viewing-stage');
  const grid = stage.getByRole('region', { name: '共享画面网格' });
  const tile = stage.getByRole('button', { name: '放大聚焦画面' });
  const first = stage.getByRole('button', { name: '聚焦成员A', exact: true });
  await tile.hover();
  await stage.dispatchEvent('wheel', { deltaX: 120, deltaY: -10, bubbles: true, cancelable: true });
  await stage.dispatchEvent('wheel', { deltaY: -120, ctrlKey: true, bubbles: true, cancelable: true });
  await expect(tile).toBeVisible();

  const consumed = await tile.evaluate(async element => {
    const dispatchWheel = (target: Element, deltaY: number) => {
      const event = new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true });
      return !target.dispatchEvent(event);
    };
    const scrollArea = element.closest('.viewing-grid')!;
    const switched = dispatchWheel(element, -120);
    await Promise.resolve();
    return [switched, ...[-60, 100, -30, 80].map(deltaY => dispatchWheel(scrollArea, deltaY))];
  });
  expect(consumed).toEqual([true, true, true, true, true]);
  await expect(first).toBeVisible();
  expect(await grid.evaluate(element => element.scrollLeft)).toBe(0);
  await expect(grid).toHaveClass(/can-scroll-right/);

  // 模拟松开滚轮，超过切换手势的 160ms 惯性窗口后再发起一次新滚动。
  await page.waitForTimeout(180);
  await grid.hover();
  await page.mouse.wheel(0, 140);
  await expect.poll(() => grid.evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
  await first.click();
  await tile.hover();
  await page.mouse.wheel(0, 120);
  await expect(first).toBeVisible();
});

test('滚轮连续输入平滑累积，反向滚动和无溢出成员栏不产生额外位移', async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 900 });
  const strip = page.getByRole('region', { name: '语音成员', exact: true });
  const samples = await strip.evaluate(async element => {
    for (let i = 0; i < 3; i++) element.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true }));
    const immediate = element.scrollLeft;
    await new Promise(resolve => setTimeout(resolve, 50));
    return { immediate, during: element.scrollLeft };
  });
  expect(samples.immediate).toBe(0);
  expect(samples.during).toBeGreaterThan(0);
  expect(samples.during).toBeLessThan(300);
  await expect.poll(() => strip.evaluate(element => element.scrollLeft)).toBe(300);
  await strip.evaluate(element => {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true }));
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: 50, bubbles: true, cancelable: true }));
  });
  await expect.poll(() => strip.evaluate(element => element.scrollLeft)).toBe(250);
  await page.setViewportSize({ width: 3000, height: 1000 });
  await expect.poll(() => strip.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await sharing(page, ['A']);
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
  await expect.poll(() => strip.evaluate(element => element.scrollLeft)).toBe(0);
});

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test(`连贯布局保留同一视频，快速切换和减少动态效果不延迟退出：${reducedMotion}`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion });
    const memberStrip = await page.locator('.viewing-member-strip').elementHandle();
    await sharing(page, ['A', 'B']);
    await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
    await expect(page.locator('.viewing-tile')).toHaveCount(1);
    const video = await page.locator('.viewing-tile video').elementHandle();
    for (let step = 0; step < 2; step++) {
      await expect(page.locator('.viewing-tile:not(.view-tile-leave-active) .viewing-surface').first()).toBeEnabled();
      const excess = await page.locator('.viewing-tile:not(.view-tile-leave-active) .viewing-surface').first().evaluate(async (element) => {
        element.closest('.viewing-tile')!.querySelector<HTMLButtonElement>('.viewing-action-buttons button')!.click();
        await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
        const started = performance.now();
        let maximum = 0;
        await new Promise<void>((resolve) => {
          function measure() {
            for (const tile of document.querySelectorAll('.viewing-tile:not(.view-tile-leave-active)')) {
              const bounds = tile.getBoundingClientRect();
              const media = tile.querySelector('.participant-media')!.getBoundingClientRect();
              maximum = Math.max(maximum, media.height - bounds.height, media.width - bounds.width);
            }
            if (performance.now() - started < 250) requestAnimationFrame(measure);
            else resolve();
          }
          measure();
        });
        return maximum;
      });
      expect(excess).toBeLessThanOrEqual(1);
    }
    expect(await video!.evaluate(element => element.isConnected && element === document.querySelector('.viewing-tile video'))).toBe(true);
    await page.locator('.viewing-tile:not(.view-tile-leave-active) .viewing-surface').hover();
    await page.getByRole('button', { name: '收起成员', exact: true }).click();
    expect(await page.locator('.layout-reveal-leave-active').evaluateAll(elements =>
      elements.every(element => (element as HTMLElement).inert))).toBe(true);
    await page.locator('.viewing-tile:not(.view-tile-leave-active) .viewing-surface').hover();
    await page.getByRole('button', { name: '展开成员', exact: true }).click();
    await expect(page.getByRole('region', { name: '语音成员', exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: '语音成员', exact: true })).toHaveCount(1);
    if (reducedMotion === 'reduce') {
      await expect(page.locator('.viewing-stage')).toHaveCSS('transition-duration', '0s');
      await expect(page.locator('.group-header-region')).toHaveCSS('visibility', 'hidden');
    }
    await page.locator('.viewing-tile:not(.view-tile-leave-active) .viewing-surface').hover();
    await page.getByRole('button', { name: '退出观看', exact: true }).click();
    // 空间可以继续收起，已退出的主视频不能为退场动画继续持有。
    await expect(page.locator('.viewing-tile')).toHaveCount(0);
    expect(await video!.evaluate(element => element.isConnected)).toBe(false);
    await expect(page.locator('.group-header')).toBeVisible();
    expect(await memberStrip!.evaluate(element => element.isConnected
      && element === document.querySelector('.viewing-member-strip'))).toBe(true);
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await expect(page.getByRole('main', { name: '设置', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '返回应用', exact: true }).click();
    await expect(page.getByTestId('callbar')).toBeVisible();
  });
}

test('主动诊断记录返回应用后继续，离房结束并导出匿名报告', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await sharing(page, ['A', 'B']);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '客户端', exact: true }).click();
  const report = page.locator('.diagnostic-report-settings');
  await report.getByRole('button', { name: '展开诊断选项', exact: true }).click();
  await report.getByRole('textbox', { name: /问题说明/ }).fill('合成界面回归');
  await report.getByRole('button', { name: '开始记录', exact: true }).click();
  await expect(report.getByRole('status')).toContainText('记录中');
  await expect(report.getByRole('status')).not.toContainText('0 份统计');
  await report.getByRole('combobox', { name: '问题类型' }).selectOption('video-stutter');
  await report.getByRole('button', { name: '标记刚才的问题' }).click();
  await expect(report).toContainText('最近标记：');
  await page.getByRole('button', { name: '返回应用', exact: true }).click();
  await page.waitForTimeout(2200);
  await page.getByRole('button', { name: '离开语音', exact: true }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '客户端', exact: true }).click();
  await report.getByRole('button', { name: '展开诊断选项', exact: true }).click();
  await expect(report.getByRole('status')).toContainText('记录已结束');
  await expect(report.getByRole('textbox', { name: /问题说明/ })).toHaveValue('合成界面回归');
  await expect(report.getByRole('group', { name: '日志保存位置' })).toHaveCount(0);
  const downloading = page.waitForEvent('download');
  await report.getByRole('button', { name: '导出全部报告', exact: true }).click();
  const download = await downloading;
  const path = await download.path();
  if (!path) throw new Error('未取得测试报告下载');
  const text = await readFile(path, 'utf8');
  const result = JSON.parse(text);
  expect(result.kind).toBe('lycansync-diagnostics');
  expect(result.stopReason).toBe('roomChanged');
  expect(result.samples.length).toBeGreaterThan(1);
  expect(result.notes).toBe('合成界面回归');
  expect(result.schemaVersion).toBe(15);
  expect(result.samples.some((sample: { streams: { viewing: { inactiveViews: number } | null }[] }) =>
    sample.streams.some(stream => stream.viewing && stream.viewing.inactiveViews > 0))).toBe(true);
  expect(result.problemMarkers).toEqual([{ time: expect.any(String), category: 'video-stutter', recording: true }]);
  expect(text).not.toContain('user-viewing-user');
  expect(text).not.toContain('成员A');
  await page.route('**/api/diagnostics/reports', route => route.fulfill({ status: 204 }));
  const [localCopy, uploaded] = await Promise.all([
    page.waitForEvent('download'),
    page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/api/diagnostics/reports')),
    report.getByRole('button', { name: '上传最新日志', exact: true }).click(),
  ]);
  const copyPath = await localCopy.path();
  const compressed = uploaded.postDataBuffer();
  if (!copyPath || !compressed) throw new Error('缺少本地副本或上传内容');
  expect(gunzipSync(compressed).toString('utf8')).toBe(await readFile(copyPath, 'utf8'));
  await expect(report).toContainText('日志已上传给服主');
  expect(pageErrors).toEqual([]);
});



async function openWatching(page: Page) {
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
  await page.getByRole('button', { name: '查看全部共享画面', exact: true }).click();
  const popup = page.waitForEvent('popup');
  await page.locator('.viewing-tile').first().hover();
  await page.getByRole('button', { name: '弹出观看区', exact: true }).first().click();
  const viewer = await popup;
  await expect(viewer.getByRole('region', { name: '多人观看窗口' })).toBeVisible();
  return viewer;
}

test('主窗口暂停刷新时，小窗展开成员和只看卡片都能显示完整成员栏', async ({ page }, testInfo) => {
  await sharing(page, ['A']);
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
  const popup = page.waitForEvent('popup');
  await page.getByRole('button', { name: '弹出观看区' }).click();
  const viewer = await popup;
  await viewer.setViewportSize({ width: 960, height: 540 });
  const members = viewer.locator('.is-detached > .layout-reveal');
  await expect(members).toBeAttached();
  await expect(members).toBeHidden();
  // 模拟主窗口最小化后浏览器暂停它的动画帧，小窗仍正常刷新。
  await page.evaluate(() => { window.requestAnimationFrame = () => 0; });
  await viewer.mouse.move(480, 530);
  await viewer.getByRole('button', { name: '展开成员', exact: true }).click();
  await expect(members).toHaveCSS('opacity', '1', { timeout: 3000 });
  await expect(members.getByTestId('participant-card').first()).toBeInViewport({ ratio: 0.99 });
  await viewer.getByRole('button', { name: '收起成员', exact: true }).click();
  await expect(members).toBeHidden({ timeout: 3000 });
  await viewer.getByRole('button', { name: '收起共享画面', exact: true }).click();
  await viewer.setViewportSize({ width: 960, height: 240 });
  await expect(viewer.locator('.viewing-stage')).toHaveCSS('opacity', '0');
  await expect(members).toHaveCSS('opacity', '1');
  await expect(members.getByTestId('participant-card').first()).toBeInViewport({ ratio: 0.99 });
  await viewer.screenshot({ path: testInfo.outputPath('cards-only.png') });
});

async function mockWatchingWindow(context: ReturnType<Page['context']>) {
  // 模拟桌面桥；弹出页、窗口登记、真实控件和视频布局沿用正式实现。
  await context.route(url => url.pathname === '/viewer.html', async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace('<head>', `<head><script>
      const state = { visible: true, focused: true, pinned: true, maximized: false };
      const listeners = new Set();
      for (const event of ['blur', 'focus']) window.addEventListener(event, () => {
        state.focused = event === 'focus';
        listeners.forEach(listener => listener(state));
      });
      window.lycanViewerWindow = {
        ready: async () => state,
        setOpacity: async value => {
          document.body.dataset.opacity = String(value);
          if (value > 40 && value < 100) document.body.dataset.faded = 'true';
        },
        setEnhancedPin: async enabled => {
          document.body.dataset.enhanced = String(enabled);
          return { requested: true, pinned: state.pinned };
        },
        onState: listener => { listeners.add(listener); return () => listeners.delete(listener); },
        onDisarm: () => () => {},
        layout: async (mode, aspect) => {
          document.body.dataset.layout = mode;
          document.body.dataset.aspect = String(aspect);
        },
        toggleMaximize: async () => {
          state.maximized = !state.maximized;
          listeners.forEach(listener => listener(state));
        },
        move: async (x, y) => { document.body.dataset.moved = x + ',' + y; },
      };
    </script>`);
    await route.fulfill({ response, body });
  });
}

test('独立观看窗只响应本窗 Esc，先关设置再收起网格，主窗保留原布局', async ({ page, context }) => {
  await mockWatchingWindow(context);
  await sharing(page, ['A', 'B']);
  const viewer = await openWatching(page);
  const tiles = viewer.locator('.viewing-tile:not([inert])');
  await expect(tiles).toHaveCount(2);
  await page.getByRole('textbox', { name: '消息内容' }).press('Escape');
  await expect(tiles).toHaveCount(2);
  await viewer.mouse.move(24, 15);
  const settings = viewer.getByRole('button', { name: '观看窗口设置' });
  await settings.click();
  await viewer.getByRole('slider', { name: '窗口不透明度' }).press('Escape');
  await expect(settings).toBeFocused();
  await expect(tiles).toHaveCount(2);
  await viewer.keyboard.press('Escape');
  await expect(viewer.locator('.call-viewing-panel')).toHaveClass(/is-cards-only/);
  await viewer.keyboard.press('Escape');
  await expect(viewer.getByRole('region', { name: '语音成员' })).toBeVisible();
  await viewer.close();
  await expect(page.locator('.viewing-tile:not([inert])')).toHaveCount(2);
});

test('观看窗口设置支持滑条预览、进出渐变、重新打开和恢复默认', async ({ page, context }, testInfo) => {
  await mockWatchingWindow(context);
  await sharing(page, ['A']);
  await page.evaluate(() => {
    (window as unknown as { __viewingTest: { paintShare(id: string, w: number, h: number, color: string, label: string): void } })
      .__viewingTest.paintShare('A', 640, 360, '#304b62', '成员 A · 模拟共享画面');
  });
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
  async function openWindow() {
    const popup = page.waitForEvent('popup');
    await page.getByRole('button', { name: '弹出观看区' }).click();
    const viewer = await popup;
    await viewer.setViewportSize({ width: 320, height: 180 });
    await expect(viewer.locator('.watching-titlebar')).toBeAttached();
    await viewer.mouse.move(24, 15);
    await viewer.getByRole('button', { name: '观看窗口设置' }).click();
    return viewer;
  }
  const viewer = await openWindow();
  const slider = viewer.getByRole('slider', { name: '窗口不透明度' });
  const body = viewer.locator('body');
  await expect(slider).toHaveValue('100');
  await viewer.mouse.move(-5, -5);
  await viewer.evaluate(() => window.dispatchEvent(new Event('blur')));
  await expect(viewer.getByRole('button', { name: '观看窗口设置' })).toHaveAttribute('aria-expanded', 'true');
  await viewer.evaluate(() => window.dispatchEvent(new Event('focus')));
  const box = (await slider.boundingBox())!;
  await viewer.mouse.move(box.x + 1, box.y + box.height / 2);
  await viewer.mouse.down();
  await expect(body).toHaveAttribute('data-opacity', '40');
  await viewer.mouse.up();
  await expect(body).toHaveAttribute('data-opacity', '100');
  await expect(body).toHaveAttribute('data-faded', 'true');
  const enhanced = viewer.getByRole('checkbox', { name: '增强置顶' });
  await expect(enhanced).not.toBeChecked();
  await expectPassiveToggleRow(enhanced);
  await enhanced.click();
  await expect(enhanced).toBeChecked();
  await expect(body).toHaveAttribute('data-enhanced', 'true');
  await expect(viewer.getByRole('button', { name: '恢复默认设置' })).toBeInViewport({ ratio: 1 });
  await viewer.screenshot({ path: testInfo.outputPath('settings.png'), animations: 'disabled' });
  await slider.press('Escape');
  await expect(slider).toBeHidden();
  await viewer.mouse.move(-5, -5);
  await expect(body).toHaveAttribute('data-opacity', '40');
  await viewer.mouse.move(120, 90);
  await viewer.mouse.move(-5, -5);
  await viewer.mouse.move(120, 90);
  await expect(body).toHaveAttribute('data-opacity', '100');
  await viewer.emulateMedia({ reducedMotion: 'reduce' });
  await viewer.evaluate(() => { delete document.body.dataset.faded; });
  await viewer.mouse.move(-5, -5);
  await expect(body).toHaveAttribute('data-opacity', '40');
  await expect(body).not.toHaveAttribute('data-faded', 'true');
  await viewer.close();
  const reopened = await openWindow();
  await expect(reopened.getByRole('slider', { name: '窗口不透明度' })).toHaveValue('40');
  await expect(reopened.getByRole('checkbox', { name: '增强置顶' })).toBeChecked();
  await expect(reopened.locator('body')).toHaveAttribute('data-enhanced', 'true');
  await reopened.setViewportSize({ width: 180, height: 320 });
  await expect.poll(() => reopened.locator('.viewing-stage video').boundingBox()).toEqual({ x: 0, y: 0, width: 180, height: 320 });
  const reset = reopened.getByRole('button', { name: '恢复默认设置' });
  await expect(reset).toBeInViewport({ ratio: 1 });
  await reopened.screenshot({ path: testInfo.outputPath('portrait-settings.png'), animations: 'disabled' });
  await reset.click();
  await expect(reopened.getByRole('checkbox', { name: '增强置顶' })).not.toBeChecked();
  await expect(reopened.locator('body')).toHaveAttribute('data-enhanced', 'false');
  await expect(reopened.getByRole('slider', { name: '窗口不透明度' })).toHaveValue('100');
  await reopened.mouse.click(90, 225);
  await expect(reset).toBeHidden();
});

test('迷你窗口保留单画面和音量，切换成员后恢复聚焦', async ({ page, context }, testInfo) => {
  await mockWatchingWindow(context);
  await sharing(page, ['A', 'B']);
  await page.evaluate(() => {
    const rtc = (window as unknown as { __viewingTest: {
      addShareAudio(ids: string[]): void;
      authorizeAnnotationOwner(id: string): void;
      paintShare(id: string, width: number, height: number, color: string, label: string): void;
    } }).__viewingTest;
    rtc.addShareAudio(['A']);
    rtc.authorizeAnnotationOwner('A');
    rtc.paintShare('A', 640, 360, '#304b62', '成员 A · 模拟共享画面');
    rtc.paintShare('B', 360, 640, '#3d5146', '成员 B · 竖屏画面');
  });
  const quality = () => page.evaluate(() =>
    (window as unknown as { __viewingTest: { quality(): Record<string, number> } }).__viewingTest.quality());
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
  await expect.poll(quality).toMatchObject({ A: 2 });
  const popup = page.waitForEvent('popup');
  await page.getByRole('button', { name: '弹出观看区' }).click();
  const viewer = await popup;
  const body = viewer.locator('body');
  await expect(body).toHaveAttribute('data-layout', 'single');
  await expect(body).toHaveAttribute('data-aspect', String(16 / 9));
  await viewer.setViewportSize({ width: 320, height: 180 });
  await expect.poll(() => viewer.locator('.viewing-stage video').boundingBox()).toEqual({ x: 0, y: 0, width: 320, height: 180 });
  await viewer.mouse.move(160, 90);
  await expect(viewer.locator('.watching-titlebar')).toHaveCSS('opacity', '1');
  await expect(viewer.locator('.viewing-actions')).toHaveCSS('opacity', '1');
  await expect(viewer.getByRole('button', { name: '静音这路共享声音' })).toBeInViewport();
  await expect(viewer.getByRole('button', { name: '开启画笔' })).toHaveCount(0);
  await expect(viewer.getByRole('button', { name: '查看全部共享画面' })).toHaveCount(0);
  await expect.poll(quality).toMatchObject({ A: 2 });
  await viewer.screenshot({ path: testInfo.outputPath('mini.png'), animations: 'disabled' });
  await viewer.getByRole('button', { name: '查看成员卡片' }).click();
  await expect(body).toHaveAttribute('data-layout', 'cards');
  await viewer.setViewportSize({ width: 480, height: 240 });
  const cards = viewer.getByRole('region', { name: '语音成员', exact: true });
  await expect(cards).toBeInViewport({ ratio: 0.95 });
  await viewer.screenshot({ path: testInfo.outputPath('cards.png'), animations: 'disabled' });
  await cards.getByRole('button', { name: '观看成员B的共享画面', exact: true }).click();
  await expect(body).toHaveAttribute('data-layout', 'single');
  await expect(body).toHaveAttribute('data-aspect', String(9 / 16));
  await viewer.setViewportSize({ width: 180, height: 320 });
  await expect(viewer.locator('.viewing-caption')).toContainText('成员B');
  await expect.poll(() => viewer.locator('.viewing-stage video').boundingBox()).toEqual({ x: 0, y: 0, width: 180, height: 320 });
  await expect.poll(quality).toMatchObject({ B: 2 });
  await viewer.mouse.move(90, 303);
  await expect(viewer.locator('.viewing-actions')).toHaveCSS('opacity', '1');
  await expect(viewer.getByRole('button', { name: '放大观看窗口' })).toBeInViewport();
  await viewer.screenshot({ path: testInfo.outputPath('portrait.png'), animations: 'disabled' });
  await viewer.locator('.viewing-surface').dblclick();
  await expect(body).toHaveAttribute('data-layout', 'toggle');
  await viewer.setViewportSize({ width: 960, height: 540 });
  await expect(viewer.getByRole('button', { name: '查看全部共享画面' })).toBeAttached();
});

test('观看小窗整幅移入同步滑出上下栏，拖动不聚焦，关闭恢复主窗口成员栏', async ({ page, context }) => {
  await mockWatchingWindow(context);
  await sharing(page, ['A', 'B']);
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
  const popup = page.waitForEvent('popup');
  await page.getByRole('button', { name: '弹出观看区' }).click();
  const viewer = await popup;
  await viewer.setViewportSize({ width: 480, height: 270 });
  const title = viewer.locator('.watching-titlebar'), actions = viewer.locator('.viewing-actions');
  await expect(title).toBeAttached();
  await viewer.mouse.move(-5, -5);
  await expect(title).toHaveCSS('opacity', '0');
  await expect(actions).toHaveCSS('opacity', '0');
  await expect(viewer.locator('.viewing-members-panel')).toBeHidden();
  await expect.poll(() => viewer.locator('.viewing-stage video').boundingBox()).toEqual({ x: 0, y: 0, width: 480, height: 270 });
  const leave = await actions.evaluate(el => getComputedStyle(el).transition);
  await expect(title).toHaveCSS('transition', leave);
  await expect(title).toHaveCSS('transition-delay', '0.36s, 0.36s');
  await viewer.evaluate(() => window.dispatchEvent(new Event('blur')));
  await viewer.mouse.move(240, 135);
  await expect(title).toHaveCSS('opacity', '1');
  await expect(actions).toHaveCSS('opacity', '1');
  await expect(title).toHaveCSS('transition', await actions.evaluate(el => getComputedStyle(el).transition));
  await expect(actions).toHaveCSS('transition-duration', '0.12s, 0.12s');
  await expect(actions).toHaveCSS('transition-delay', '0s');
  await viewer.evaluate(() => window.dispatchEvent(new Event('focus')));
  await viewer.getByRole('button', { name: '最大化窗口' }).click();
  await viewer.mouse.move(240, 14);
  await viewer.getByRole('button', { name: '还原窗口' }).click();
  await viewer.mouse.move(220, 205);
  await expect(actions).toHaveCSS('opacity', '1');
  await expect(title).toHaveCSS('opacity', '1');
  await expect(actions).toHaveCSS('height', '34px');
  await viewer.setViewportSize({ width: 960, height: 540 });
  await viewer.mouse.move(480, 270);
  await expect(title).toHaveCSS('opacity', '1');
  await expect(actions).toHaveCSS('opacity', '1');
  await viewer.mouse.move(-5, -5);
  await expect(actions).toHaveCSS('opacity', '0');
  await expect(title).toHaveCSS('opacity', '0');
  await viewer.emulateMedia({ reducedMotion: 'reduce' });
  await viewer.mouse.move(480, 270);
  for (const bar of [title, actions]) {
    await expect(bar).toHaveCSS('transition-duration', '0s');
    await expect(bar).toHaveCSS('opacity', '1');
  }
  await viewer.setViewportSize({ width: 480, height: 270 });
  await viewer.mouse.move(240, 135);
  await viewer.getByRole('button', { name: '查看全部共享画面' }).click();
  const tiles = viewer.locator('.viewing-tile:not([inert])');
  await expect(tiles).toHaveCount(2);
  await viewer.mouse.move(120, 135);
  await viewer.mouse.down();
  await viewer.mouse.move(150, 150);
  await viewer.mouse.up();
  await expect(viewer.locator('body')).toHaveAttribute('data-moved', '120,135');
  await expect(tiles).toHaveCount(2);
  await viewer.getByRole('button', { name: '聚焦成员B' }).click();
  await expect(tiles).toHaveCount(1);
  await viewer.mouse.move(240, 14);
  await viewer.getByRole('button', { name: '关闭窗口' }).click();
  await expect.poll(() => viewer.isClosed()).toBe(true);
  await expect(page.locator('.viewing-caption')).toContainText('成员A');
  await expect(page.locator('.viewing-members-panel')).toBeVisible();
});

test('观看小窗伴奏按钮复用主界面样式，菜单在当前窗口打开和关闭', { tag: '@viewer-accompaniment' }, async ({ page }) => {
  await sharing(page, ['A', 'B']);
  const viewer = await openWatching(page);
  await viewer.getByRole('button', { name: '聚焦成员A', exact: true }).click();
  const surface = viewer.getByRole('button', { name: '放大聚焦画面', exact: true });
  await surface.hover();
  const members = viewer.locator('.viewing-expand-members');
  if (await members.getAttribute('aria-expanded') === 'false') await members.click();
  const badge = viewer.getByRole('button', { name: '播放伴奏', exact: true });
  await badge.locator('..').hover();
  await expect(badge).toHaveCSS('position', 'absolute');
  await expect(badge).toHaveCSS('font-size', '12px');
  await badge.click();
  const menu = viewer.getByRole('region', { name: '伴奏来源' });
  await expect(menu).toBeVisible();
  await expect(menu).toHaveCSS('position', 'fixed');
  await expect(menu.getByRole('button', { name: '测试音乐', exact: true })).toBeEnabled();
  await expect(page.getByRole('region', { name: '伴奏来源' })).toHaveCount(0);
  await viewer.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(badge).toBeFocused();
  await badge.click();
  await expect(menu).toBeVisible();
  await surface.click({ position: { x: 12, y: 12 } });
  await expect(menu).toHaveCount(0);
  if (await members.getAttribute('aria-expanded') === 'false') await members.click();
  await badge.press('Escape');
  await expect(viewer.locator('.call-viewing-panel')).toHaveClass(/is-cards-only/);
});

test('暂停提示在成员卡片、窄网格和聚焦画面使用同一套样式并调整字号', async ({ page }, testInfo) => {
  await sharing(page, ['A', 'B', 'C', 'D']);
  await page.evaluate(() => {
    (window as unknown as { __viewingTest: { sharePaused(id: string, paused: boolean): void } }).__viewingTest.sharePaused('A', true);
  });
  const member = page.getByTestId('participant-card').filter({ hasText: '成员A' });
  const card = member.locator('.share-pause-placeholder');
  await expect(card).toBeVisible();
  const readTitleSize = (hint: typeof card) => hint.getByText('共享画面已暂停', { exact: true })
    .evaluate(title => Number.parseFloat(getComputedStyle(title).fontSize));
  const cardFont = await readTitleSize(card);
  const background = await card.evaluate(element => getComputedStyle(element).backgroundImage);
  expect(background).not.toBe('none');
  await member.screenshot({ path: testInfo.outputPath('pause-member-card.png') });

  const viewer = await openWatching(page);
  await viewer.emulateMedia({ reducedMotion: 'reduce' });
  await viewer.setViewportSize({ width: 760, height: 520 });
  const tiles = viewer.locator('.viewing-tile:not([inert])');
  await expect(tiles).toHaveCount(4);
  const tile = tiles.filter({ hasText: '等待对方恢复画面' });
  const hint = tile.locator('.share-pause-placeholder');
  await expect(hint).toBeVisible();
  const gridFont = await readTitleSize(hint);
  await expect(hint).toHaveCSS('background-image', background);
  expect(gridFont).toBeGreaterThan(cardFont);
  expect(await hint.evaluate(element => element.scrollHeight <= element.clientHeight)).toBe(true);
  await viewer.locator('.viewing-grid').screenshot({ path: testInfo.outputPath('pause-narrow-grid.png') });

  await viewer.setViewportSize({ width: 1280, height: 800 });
  await tile.getByRole('button', { name: '聚焦成员A' }).click();
  await expect(tiles).toHaveCount(1);
  await expect.poll(() => readTitleSize(hint)).toBeGreaterThan(gridFont);
  await expect(hint).toHaveCSS('background-image', background);
  expect(await hint.evaluate(element => element.scrollHeight <= element.clientHeight)).toBe(true);
  await tile.screenshot({ path: testInfo.outputPath('pause-large-focus.png') });
  await viewer.close();
});

test('混合宽高比等格排列，主窗过渡和小窗直接聚焦均保留视频', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1412, height: 1000 });
  const sources = [
    { id: 'A', width: 640, height: 360, color: '#253e57' },
    { id: 'B', width: 640, height: 400, color: '#393d5a' },
    { id: 'C', width: 480, height: 360, color: '#415443' },
    { id: 'D', width: 270, height: 480, color: '#4e3f52' },
  ];
  const paint = (selected: typeof sources) => page.evaluate(items => {
    const rtc = (window as unknown as { __viewingTest: { paintShare(id: string, width: number, height: number, color: string, label: string): void } }).__viewingTest;
    for (const item of items) rtc.paintShare(item.id, item.width, item.height, item.color, `成员 ${item.id} · ${item.width} × ${item.height}`);
  }, selected);
  const tiles = (window: Page) => window.locator('.viewing-grid > .viewing-tile:not([inert])');
  const geometry = (window: Page) => tiles(window).evaluateAll(cards => cards.map(card => {
    const { x, y, width, height } = card.getBoundingClientRect();
    return { x, y, width, height };
  }));
  async function checkGrid(window: Page, count: 3 | 4, singleColumn = false) {
    await expect(tiles(window)).toHaveCount(count);
    await expect.poll(() => tiles(window).locator('video').evaluateAll(videos => videos.map(video => {
      const media = video as HTMLVideoElement;
      return [media.videoWidth, media.videoHeight, getComputedStyle(media).objectFit];
    }))).toEqual(sources.slice(0, count).map(item => [item.width, item.height, 'contain']));
    await expect.poll(async () => {
      const rects = await geometry(window);
      const [a, b, c, d] = rects;
      if (!a || !b || !c || !a.width || !a.height) return false;
      if (!rects.every(rect => Math.abs(rect.width - a.width) < 1 && Math.abs(rect.height - a.height) < 1)) return false;
      if (singleColumn) return rects.every(rect => Math.abs(rect.x - a.x) < 1) && b.y > a.y && c.y > b.y;
      return Math.abs(a.y - b.y) < 1 && c.y > a.y
        && (d ? Math.abs(c.x - a.x) < 1 && Math.abs(d.x - b.x) < 1 : Math.abs(c.x - (a.x + b.x) / 2) < 1);
    }).toBe(true);
    const name = `grid-${window === page ? 'inline' : 'detached'}-${singleColumn ? 'narrow-' : ''}${count}`;
    await window.locator('.viewing-stage').screenshot({ path: testInfo.outputPath(`${name}.png`), animations: 'disabled' });
  }
  async function checkMotion(window: Page, expanded = false) {
    await expect(window.locator('html')).not.toHaveClass(/is-restoring-layout/);
    const target = tiles(window).nth(1);
    const { retained, moved, resized } = await target.evaluate(async tile => {
      const video = tile.querySelector('video');
      tile.querySelector<HTMLElement>('.viewing-surface')!.click();
      await new Promise(requestAnimationFrame);
      const frames = tile.getAnimations().flatMap(animation => (animation.effect as KeyframeEffect | null)?.getKeyframes() ?? []);
      return { moved: frames.some(frame => frame.translate), resized: frames.some(frame => frame.translate && frame.width),
        retained: tile.querySelector('video') === video && video?.isConnected };
    });
    expect(moved).toBe(window === page);
    expect(retained).toBe(true);
    if (expanded) expect(resized).toBe(true);
    await expect(tiles(window)).toHaveCount(1);
    await tiles(window).locator('.viewing-surface').hover();
    await window.getByRole('button', { name: '查看全部共享画面', exact: true }).click();
    await expect(tiles(window)).toHaveCount(4);
  }
  await sharing(page, ['A', 'B', 'C']);
  await paint(sources.slice(0, 3));
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
  await page.getByRole('button', { name: '查看全部共享画面', exact: true }).click();
  await checkGrid(page, 3);
  await sharing(page, ['A', 'B', 'C', 'D']);
  await paint(sources.slice(3));
  await checkGrid(page, 4);
  const before = await geometry(page);
  await paint([{ ...sources[1]!, width: 840, height: 360 }]);
  await expect.poll(() => tiles(page).nth(1).locator('video').evaluate((video: HTMLVideoElement) => video.videoWidth)).toBe(840);
  expect(await geometry(page)).toEqual(before);
  await paint(sources.slice(1, 2));
  await checkMotion(page);
  await tiles(page).first().locator('.viewing-surface').hover();
  await tiles(page).first().getByRole('button', { name: '占满窗口' }).click();
  await expect(page.locator('.call-viewing-panel.is-expanded')).toBeVisible();
  await expect.poll(() => page.locator('.call-viewing-panel.is-expanded').evaluate(element => element.getAnimations({ subtree: true }).length)).toBe(0);
  await checkMotion(page, true);
  await page.keyboard.press('Escape');
  await expect(page.locator('.call-viewing-panel.is-expanded')).toHaveCount(0);

  await tiles(page).first().locator('.viewing-surface').hover();
  const popup = page.waitForEvent('popup');
  await tiles(page).first().getByRole('button', { name: '弹出观看区' }).click();
  const viewer = await popup;
  await viewer.setViewportSize({ width: 1412, height: 820 });
  await viewer.bringToFront();
  await checkGrid(viewer, 4);
  await checkMotion(viewer);
  await sharing(page, ['A', 'B', 'C']);
  await checkGrid(viewer, 3);
  await viewer.setViewportSize({ width: 760, height: 680 });
  await checkGrid(viewer, 3, true);
});

test('网格与弹出卸载重复视频，顶部收回保留卡片实例和语音连接', async ({ page }) => {
  await sharing(page, ['A', 'B']);
  const card = await page.locator('[data-scroll-key="A"]').elementHandle();
  const restoreTimes: number[] = [];
  for (let round = 0; round < 3; round++) {
    const viewer = await openWatching(page);
    await expect(page.locator('.voice-panel video')).toHaveCount(0);
    await expect(page.locator('.viewing-members-panel')).toBeHidden();
    await expect.poll(() => page.locator('.voice-panel').evaluate(element => element.getBoundingClientRect().height)).toBe(0);
    await expect(viewer.locator('video')).toHaveCount(2);
    const elapsed = await page.getByRole('button', { name: '收回画面', exact: true }).evaluate(async element => {
      const start = performance.now();
      (element as HTMLButtonElement).click();
      while (performance.now() - start < 2000) {
        await new Promise(requestAnimationFrame);
        const videos = [...document.querySelectorAll<HTMLVideoElement>('.viewing-tile video')];
        if (videos.length === 2 && videos.every(video => video.readyState >= 2 && !video.paused)) return performance.now() - start;
      }
      throw new Error('恢复观看未及时出现可播放画面');
    });
    restoreTimes.push(elapsed);
    await expect.poll(() => viewer.isClosed()).toBe(true);
    await expect(page.locator('.viewing-tile video')).toHaveCount(2);
    await expect(page.locator('.viewing-member-strip video')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '离开语音', exact: true })).toBeVisible();
    await page.locator('.viewing-tile').first().hover();
    await page.getByRole('button', { name: '退出观看', exact: true }).first().click();
    await expect(page.locator('.viewing-member-strip video')).toHaveCount(2);
    expect(await card!.evaluate(element => element.isConnected)).toBe(true);
  }
  console.log('合成双画面连续收回首帧耗时(ms):', restoreTimes.map(value => Math.round(value)));
});

test('主窗口失焦后聚焦和占满窗口仍整幅触发信息栏，重新聚焦不中断滑出', async ({ page }) => {
  await sharing(page, ['A']);
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
  const panel = page.locator('#inline-call-view');
  const bar = panel.locator('.viewing-actions');
  const surface = panel.locator('.viewing-surface');
  await surface.hover();
  await expect(bar).toHaveCSS('opacity', '1');
  const enter = await bar.evaluate(el => getComputedStyle(el).transition);
  await page.mouse.move(2, 2);
  await expect(bar).toHaveCSS('opacity', '0');
  const leave = await bar.evaluate(el => getComputedStyle(el).transition);
  for (const expanded of [false, true]) {
    if (expanded) {
      await surface.hover();
      await bar.getByRole('button', { name: '占满窗口', exact: true }).click();
      await expect(panel).toHaveClass(/is-expanded/);
      await page.mouse.move(2, 2);
      await expect(bar).toHaveCSS('opacity', '0');
    }
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await expect(page.locator('html')).toHaveClass(/is-restoring-layout/);
    await surface.hover();
    await expect(bar).toHaveCSS('transition', enter);
    await expect(bar).toHaveCSS('opacity', '1');
    await page.mouse.move(2, 2);
    expect(await bar.evaluate(el => {
      const transition = getComputedStyle(el).transition;
      const sliding = el.getAnimations().find(a => (a as CSSTransition).transitionProperty === 'transform');
      window.dispatchEvent(new Event('focus'));
      return { transition, playing: sliding?.playState };
    })).toEqual({ transition: leave, playing: 'running' });
    await expect(bar).toHaveCSS('opacity', '0');
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await surface.hover();
  await expect(bar).toHaveCSS('transition-duration', '0s');
});

test('占满窗口与恢复均有纵向画面过渡，不替换视频元素', async ({ page }) => {
  await sharing(page, ['A']);
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
  const video = await page.locator('.viewing-tile video').elementHandle();
  await expect.poll(() => page.locator('.voice-panel').evaluate(element => element.getAnimations({ subtree: true }).length)).toBe(0);
  for (const label of ['占满窗口', '恢复观看布局']) {
    const samples = await page.locator('.call-viewing-panel').evaluate(async (panel, label) => {
      const stage = panel.querySelector('.viewing-stage')!;
      const read = () => stage.getBoundingClientRect().height;
      const heights = [read()];
      (panel.querySelector(`[aria-label="${label}"]`) as HTMLButtonElement).click();
      for (let i = 0; i < 24; i++) { await new Promise(requestAnimationFrame); heights.push(read()); }
      return heights;
    }, label);
    const first = samples[0]!, last = samples.at(-1)!;
    expect(Math.abs(last - first)).toBeGreaterThan(40);
    expect(samples.some(height => height > Math.min(first, last) + 5 && height < Math.max(first, last) - 5)).toBe(true);
    const direction = Math.sign(last - first);
    for (let i = 1; i < samples.length; i++) expect((samples[i]! - samples[i - 1]!) * direction).toBeGreaterThanOrEqual(-2);
    expect(await video!.evaluate(element => element.isConnected)).toBe(true);
  }
});

test('矮窗横竖混排时，竖屏卡片按钮留在本卡且能实际点击', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 960, height: 600 });
  await sharing(page, ['A', 'B', 'C']);
  await page.getByRole('button', { name: '观看成员A的共享画面' }).click();
  await page.getByRole('button', { name: '查看全部共享画面' }).click();
  const tile = page.locator('.viewing-tile').filter({ has: page.getByRole('button', { name: '聚焦成员B' }) });
  await tile.locator('video').evaluate(video => {
    Object.defineProperties(video, { videoWidth: { value: 360 }, videoHeight: { value: 640 } });
    video.dispatchEvent(new Event('resize'));
  });
  const handle = page.getByRole('button', { name: '收起共享画面' });
  for (const targetHeight of [132, 64]) {
    const stage = page.locator('.viewing-stage');
    for (let i = 0; i < 30 && await stage.evaluate(el => el.clientHeight) > targetHeight; i++) await handle.press('ArrowUp');
    expect(await stage.evaluate(el => el.clientHeight)).toBeLessThanOrEqual(targetHeight);
    await tile.hover();
    const bounds = await tile.evaluate(el => {
      const card = el.getBoundingClientRect();
      const viewport = el.closest('.horizontal-viewport')!.getBoundingClientRect();
      const buttons = [...el.querySelectorAll('.viewing-action-buttons button')];
      return { width: card.width, buttons: buttons.map(button => {
        const box = button.getBoundingClientRect();
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        return { inside: box.left >= Math.max(card.left, viewport.left) - 0.5 && box.right <= Math.min(card.right, viewport.right) + 0.5
          && box.top >= Math.max(card.top, viewport.top) - 0.5 && box.bottom <= Math.min(card.bottom, viewport.bottom) + 0.5,
          clickable: button.contains(hit) };
      }) };
    });
    expect(bounds.width).toBeLessThanOrEqual(Math.floor(targetHeight * 16 / 9));
    expect(bounds.buttons).toEqual(Array(4).fill({ inside: true, clickable: true }));
  }
  await tile.getByRole('button', { name: '占满窗口' }).click();
  await expect(page.locator('.call-viewing-panel')).toHaveClass(/is-expanded/);
});

test('观看小窗缩到最小时，竖向音量滑条不遮挡状态和画笔', async ({ page }, testInfo) => {
  await sharing(page, ['A', 'B']);
  await page.evaluate(() => {
    const rtc = (window as unknown as { __viewingTest: {
      addShareAudio(ids: string[]): void; authorizeAnnotationOwner(id: string): void;
    } }).__viewingTest;
    rtc.addShareAudio(['A']);
    rtc.authorizeAnnotationOwner('A');
  });
  const viewer = await openWatching(page);
  await viewer.getByRole('button', { name: '聚焦成员A', exact: true }).click();
  const tile = viewer.locator('.viewing-grid.is-focus .viewing-tile:not([inert])');
  const volume = tile.getByRole('button', { name: '静音这路共享声音' });
  const brush = tile.getByRole('button', { name: '开启画笔', exact: true });
  await expect(brush).toBeVisible();
  const buttonPositions = () => tile.locator('.viewing-actions button').evaluateAll(buttons => buttons.map(button => {
    const { x, y, width, height } = button.getBoundingClientRect();
    return { x, y, width, height };
  }));
  for (const width of [680, 392, 480]) {
    await viewer.setViewportSize({ width, height: 480 });
    await viewer.emulateMedia({ reducedMotion: width === 392 ? 'reduce' : 'no-preference' });
    if (width === 480) {
      await page.evaluate(() => (window as unknown as { __viewingTest: { control(id: string): void } }).__viewingTest.control('A'));
      await expect(tile.getByRole('button', { name: '请求远程控制', exact: true })).toBeAttached();
    }
    await tile.locator('.viewing-surface').hover();
    await expect(tile.locator('.viewing-actions')).toHaveCSS('opacity', '1');
    await expect(volume).toHaveCSS('height', '24px');
    await expect(volume).toHaveCSS('margin', '0px');
    const before = await buttonPositions();
    await volume.hover();
    await expect(tile.getByRole('slider', { name: '成员A的媒体音量' })).toHaveAttribute('aria-orientation', 'vertical');
    await expect.poll(buttonPositions).toEqual(before);
    await expect.poll(() => tile.evaluate(element => {
      const bounds = (selector: string) => element.querySelector(selector)!.getBoundingClientRect();
      const caption = bounds('.viewing-caption');
      const members = bounds('.viewing-expand-members');
      const slider = bounds('.volume-rail');
      const brushBounds = bounds('.annotation-brush-tool');
      const buttons = bounds('.viewing-action-buttons');
      const bar = bounds('.viewing-actions');
      return Math.min(members.left - caption.right, brushBounds.left - members.right,
        slider.left - brushBounds.right, bar.right - buttons.right);
    })).toBeGreaterThanOrEqual(4);
    await brush.click();
    const exitBrush = tile.getByRole('button', { name: '退出绘制', exact: true });
    await expect(exitBrush).toHaveAttribute('aria-pressed', 'true');
    await expect(tile.locator('.annotation-brush-tools')).toHaveCSS('animation-name', width === 392 ? 'none' : 'brush-tools-in');
    await expect(tile.locator('.viewing-actions')).toHaveCSS('height', '34px');
    await tile.locator('.viewing-actions').screenshot({ path: testInfo.outputPath(`drawing-toolbar-${width}.png`), animations: 'disabled' });
    let right = 0;
    for (const button of (await buttonPositions()).sort((a, b) => a.x - b.x)) {
      expect(button.x).toBeGreaterThanOrEqual(right);
      right = button.x + button.width;
    }
    expect(right).toBeLessThanOrEqual(width);
    if (width === 480) {
      await tile.locator('.viewing-surface').hover();
      await viewer.keyboard.press('Escape');
      await expect(tile.locator('.viewing-surface')).toBeFocused();
      await expect(tile.locator('.viewing-actions')).toHaveCSS('opacity', '1');
    } else await exitBrush.click();
    await expect(viewer.locator('.viewing-stage .horizontal-viewport')).toHaveCSS('mask-image', 'none');
  }
  await viewer.screenshot({ path: testInfo.outputPath('480px-viewing-toolbar.png'), clip: { x: 0, y: 360, width: 480, height: 120 }, animations: 'disabled' });
  await tile.getByRole('button', { name: '返回主界面', exact: true }).click();
  await expect.poll(() => viewer.isClosed()).toBe(true);
});

test('矮窗保留聚焦，且能收起到成员卡片再换一路', async ({ page }) => {
  await sharing(page, ['A', 'B', 'C']);
  await page.evaluate(() => {
    const rtc = (window as unknown as { __viewingTest: {
      paintShare(id: string, width: number, height: number, color: string, label: string): void;
    } }).__viewingTest;
    rtc.paintShare('A', 640, 360, '#304b62', '成员 A · 模拟共享画面');
    rtc.paintShare('B', 640, 360, '#3d5146', '成员 B · 模拟共享画面');
    rtc.paintShare('C', 640, 360, '#504257', '成员 C · 模拟共享画面');
  });
  const viewer = await openWatching(page);
  const resize = (height: number) => viewer.setViewportSize({ width: 760, height });
  const tiles = viewer.locator('.viewing-tile:not([inert])');
  const cards = viewer.getByRole('region', { name: '语音成员', exact: true });
  await resize(460);
  await expect(tiles).toHaveCount(3);
  await sharing(page, ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']);
  await viewer.evaluate(() => {
    const panel = document.querySelector('.is-detached')!;
    const measure = new MutationObserver(() => {
      if (!panel.classList.contains('is-cards-only')) return;
      const clip = panel.querySelector('.layout-reveal-inner')!.getBoundingClientRect();
      const card = panel.querySelector('.viewing-member-strip .participant-card')!.getBoundingClientRect();
      const visible = Math.min(clip.bottom, card.bottom, innerHeight) - Math.max(clip.top, card.top, 0);
      document.body.dataset.cardsReadyOnCollapse = String(visible >= card.height * .9 && card.height > 0);
      measure.disconnect();
    });
    measure.observe(panel, { attributes: true, attributeFilter: ['class'] });
  });
  await viewer.setViewportSize({ width: 480, height: 208 });
  await expect(viewer.locator('body')).toHaveAttribute('data-cards-ready-on-collapse', 'true');
  await expect(tiles).toHaveCount(0);
  await expect(cards.getByTestId('participant-card')).toHaveCount(9);
  await expect(cards).toHaveCSS('--fade-right', '28px');
  expect(await cards.evaluate(element => getComputedStyle(element).maskImage)).toContain('linear-gradient');
  await expect(cards.getByLabel('成员A的共享画面', { exact: true })).toBeVisible();
  await expect(cards.getByRole('button', { name: '观看成员A的共享画面', exact: true })).toBeVisible();
  await expect(viewer.locator('.viewing-fold')).toHaveCount(0);
  await expect(viewer.getByRole('button', { name: '返回主界面', exact: true })).toHaveCount(0);
  await expect.poll(() => cards.getByTestId('participant-card').first().evaluate(card => {
    const rect = card.getBoundingClientRect();
    const panel = card.closest('.is-detached')!.getBoundingClientRect();
    return Math.abs((rect.top + rect.bottom - panel.top - panel.bottom) / 2);
  })).toBeLessThan(1);
  await viewer.setViewportSize({ width: 480, height: 240 });
  await expect(tiles).toHaveCount(0);
  await sharing(page, ['A', 'B', 'C']);
  await resize(460);
  await expect(tiles).toHaveCount(3);
  await viewer.getByRole('button', { name: '聚焦成员B', exact: true }).click();
  await expect(tiles.locator('.viewing-caption').first()).toContainText('成员B');
  await resize(480);
  await viewer.evaluate(() => {
    const reveal = document.querySelector('.is-detached > .layout-reveal')!;
    const measure = new MutationObserver(() => {
      if (!reveal.getAnimations().length) return;
      const clip = reveal.querySelector('.layout-reveal-inner')!.getBoundingClientRect();
      const card = reveal.querySelector('.participant-card')!.getBoundingClientRect();
      document.body.dataset.fullMemberCard = String(card.height > 150 && card.bottom <= Math.min(innerHeight, clip.bottom) + 1);
      document.body.dataset.stageHeightAtMemberEnter = String(reveal.previousElementSibling!.getBoundingClientRect().height);
      measure.disconnect();
    });
    measure.observe(reveal, { attributes: true, attributeFilter: ['style'] });
  });
  await viewer.getByRole('button', { name: '放大聚焦画面', exact: true }).hover();
  await viewer.getByRole('button', { name: '展开成员', exact: true }).click();
  await expect(viewer.locator('body')).toHaveAttribute('data-full-member-card', 'true');
  await expect.poll(() => viewer.locator('.viewing-stage').evaluate(stage =>
    Number(document.body.dataset.stageHeightAtMemberEnter) - stage.getBoundingClientRect().height)).toBeGreaterThan(120);
  await resize(380);
  await expect(cards).toBeHidden();
  await expect(viewer.locator('.viewing-stage')).toHaveCSS('height', '380px');
  await resize(444);
  await expect(cards).toBeHidden();
  await resize(460);
  await expect(cards).toBeVisible();
  await resize(240);
  await expect(tiles).toHaveCount(1);
  await expect(tiles.locator('.viewing-caption')).toContainText('成员B');
  await expect(viewer.locator('.viewing-stage')).toHaveCSS('height', '240px');
  await resize(460);
  await expect(tiles.locator('.viewing-caption').first()).toContainText('成员B');
  await viewer.evaluate(() => {
    window.resizeTo = (_, height) => { document.body.dataset.requestedWindowHeight = String(height); };
  });
  await viewer.getByRole('button', { name: '放大聚焦画面', exact: true }).hover();
  await viewer.getByRole('button', { name: '收起共享画面', exact: true }).click();
  await expect(viewer.locator('body')).toHaveAttribute('data-requested-window-height', '240');
  await resize(240);
  await expect(viewer.locator('.is-detached')).toHaveClass(/is-cards-only/);
  const selectA = cards.getByRole('button', { name: '观看成员A的共享画面', exact: true });
  await selectA.click();
  await expect(viewer.locator('.viewing-grid.is-focus .viewing-caption').first()).toContainText('成员A');
  expect(viewer.viewportSize()?.height).toBe(240);
  await viewer.getByRole('button', { name: '放大聚焦画面', exact: true }).hover();
  await viewer.getByRole('button', { name: '收起共享画面', exact: true }).click();
  await expect(viewer.locator('.is-detached')).toHaveClass(/is-cards-only/);
  await expect(viewer.getByRole('button', { name: '返回主界面', exact: true })).toHaveCount(0);
  await resize(460);
  await expect(tiles.locator('.viewing-caption')).toContainText('成员A');
  await viewer.close();
  await expect.poll(() => viewer.isClosed()).toBe(true);
});

test('小窗网格适应扁窗、最小窗和竖窗，所有画面都留在窗口内', async ({ page }) => {
  await sharing(page, ['A', 'B', 'C', 'D']);
  await page.evaluate(() => {
    const rtc = (window as unknown as { __viewingTest: {
      paintShare(id: string, width: number, height: number, color: string): void;
    } }).__viewingTest;
    rtc.paintShare('A', 960, 270, '#304b62');
    rtc.paintShare('B', 240, 640, '#3d5146');
  });
  const viewer = await openWatching(page);
  const stage = viewer.locator('.viewing-stage');
  await viewer.setViewportSize({ width: 480, height: 144 });
  await expect(viewer.locator('.is-detached')).toHaveClass(/is-cards-only/);
  for (const [width, height, expectedRows] of [[880, 520, 2], [880, 240, 1], [1320, 208, 1], [480, 208, 2], [480, 568, 4], [480, 1100, 4], [880, 520, 2]]) {
    await viewer.setViewportSize({ width: width!, height: height! });
    await expect.poll(() => stage.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      const tiles = [...element.querySelectorAll('.viewing-tile:not([inert])')].map(tile => tile.getBoundingClientRect());
      return {
        count: tiles.length,
        rows: new Set(tiles.map(tile => Math.round(tile.top))).size,
        allFit: tiles.every(tile => tile.left >= bounds.left - 1 && tile.right <= bounds.right + 1
          && tile.top >= bounds.top - 1 && tile.bottom <= bounds.bottom + 1),
      };
    })).toEqual({ count: 4, rows: expectedRows, allFit: true });
    await expect(stage.getByLabel('成员A的共享画面', { exact: true })).toHaveCSS('object-fit', 'contain');
    await expect(stage.getByLabel('成员B的共享画面', { exact: true })).toHaveCSS('object-fit', 'contain');
  }
});

test('小窗网格仅在换列时短暂移动画面，缩放尺寸保持跟手', async ({ page }) => {
  await sharing(page, ['A', 'B', 'C', 'D']);
  const viewer = await openWatching(page);
  const grid = viewer.locator('.viewing-grid');
  await viewer.setViewportSize({ width: 760, height: 240 });
  await expect(grid).toHaveCSS('width', '420px');
  await grid.evaluate(async element => {
    await Promise.all(element.getAnimations({ subtree: true }).map(animation => animation.finished.catch(() => {})));
  });
  await viewer.locator('.viewing-stage').evaluate(element => element.style.setProperty('--motion-feedback-duration', '800ms'));
  await viewer.setViewportSize({ width: 880, height: 240 });
  await expect(grid).toHaveCSS('width', '880px');
  const movingTiles = () => grid.evaluate(element => element.getAnimations({ subtree: true }).flatMap(animation => {
    // 弹出窗会接收主文档创建的节点，不能按当前 Window 的构造函数判定。
    const effect = animation.effect as KeyframeEffect | null;
    const tile = effect?.target as HTMLElement | null;
    return tile?.matches('.viewing-tile') && effect?.getKeyframes()[0]?.translate ? [tile.offsetWidth] : [];
  }));
  await expect.poll(movingTiles).toEqual([214, 214, 214, 214]);
  await viewer.setViewportSize({ width: 920, height: 240 });
  await expect(grid).toHaveCSS('width', '920px');
  await expect.poll(movingTiles).toEqual([224, 224, 224, 224]);
  await viewer.emulateMedia({ reducedMotion: 'reduce' });
  await expect.poll(movingTiles).toEqual([]);
  await viewer.setViewportSize({ width: 760, height: 240 });
  await expect(grid).toHaveCSS('width', '420px');
  expect(await movingTiles()).toEqual([]);
});

test('小窗网格底部按画面显示操作和状态，中央不遮挡', async ({ page }) => {
  await sharing(page, ['A', 'B', 'C', 'D']);
  const viewer = await openWatching(page);
  const tile = viewer.locator('.viewing-tile:not([inert])').first();
  const actions = tile.locator('.viewing-actions');
  for (const width of [880, 1100]) {
    await viewer.setViewportSize({ width, height: 240 });
    await tile.locator('.viewing-surface').hover();
    await expect(viewer.locator('.viewing-actions').nth(1)).toHaveCSS('opacity', '0');
    await expect(actions).toHaveCSS('opacity', '1');
    await expect.poll(() => tile.evaluate(element => {
      const tileBounds = element.getBoundingClientRect();
      const buttons = element.querySelector('.viewing-action-buttons')!.getBoundingClientRect();
      const caption = element.querySelector('.viewing-caption')!.getBoundingClientRect();
      return [tileBounds.bottom - buttons.bottom, tileBounds.right - buttons.right, tileBounds.bottom - caption.bottom]
        .map(Math.round);
    })).toEqual([5, 4, 5]);
    await viewer.mouse.move(1, 1);
    await expect(actions).toHaveCSS('opacity', '0');
  }
  await tile.locator('.viewing-surface').hover();
  const focusIcon = tile.getByRole('button', { name: '返回聚焦画面' }).locator('svg');
  await expect(focusIcon).toHaveClass(/lucide-rectangle-horizontal/);
  await expect(tile.getByRole('button', { name: '占满窗口' })).toHaveCount(0);
  await tile.getByRole('button', { name: '返回聚焦画面' }).click();
  await expect(viewer.locator('.viewing-grid.is-focus')).toBeVisible();
});

test('小窗点击聚焦时直接对齐画面区域，视频保持同一节点', async ({ page }) => {
  await sharing(page, ['A', 'B', 'C', 'D']);
  const viewer = await openWatching(page);
  await viewer.setViewportSize({ width: 900, height: 520 });
  const surface = viewer.getByRole('button', { name: '聚焦成员C', exact: true });
  const result = await surface.evaluate(async element => {
    const tile = element.closest<HTMLElement>('.viewing-tile')!;
    const stage = tile.closest<HTMLElement>('.viewing-stage')!;
    const video = tile.querySelector('video');
    (element as HTMLElement).click();
    let deviation = 0;
    const owner = stage.ownerDocument.defaultView!;
    await new Promise<void>(resolve => {
      const start = owner.performance.now();
      function sample() {
        const frame = stage.getBoundingClientRect();
        const picture = tile.getBoundingClientRect();
        deviation = Math.max(deviation, Math.abs(frame.left - picture.left), Math.abs(frame.right - picture.right));
        if (owner.performance.now() - start < 240) owner.requestAnimationFrame(sample);
        else resolve();
      }
      owner.requestAnimationFrame(sample);
    });
    return { deviation, sameVideo: video !== null && video === tile.querySelector('video') };
  });
  expect(result.sameVideo).toBe(true);
  expect(result.deviation).toBeLessThanOrEqual(1);
});

test('单画面占满观看窗，宽窄画面网格不越界，本地弹出预览持续更新', async ({ page }) => {
  const paint = (width: number, height: number, color: string) => page.evaluate(({ width, height, color }) =>
    (window as unknown as { __viewingTest: { paint(width: number, height: number, color: string): void } }).__viewingTest
      .paint(width, height, color), { width, height, color });
  await sharing(page, ['A']);
  const viewer = await openWatching(page);
  for (const [width, height] of [[640, 180], [160, 240], [320, 180]]) {
    await paint(width, height, '#20d060');
    await expect.poll(() => viewer.locator('.viewing-tile video').evaluate((element: HTMLVideoElement) =>
      [element.videoWidth, element.videoHeight])).toEqual([width, height]);
    await expect.poll(() => viewer.locator('.viewing-stage').evaluate(stage => {
      const outer = stage.getBoundingClientRect(), tile = stage.querySelector('.viewing-tile')!.getBoundingClientRect();
      return Math.max(Math.abs(outer.width - tile.width), Math.abs(outer.height - tile.height),
        Math.abs(outer.top - tile.top), Math.abs(outer.left - tile.left));
    })).toBeLessThan(1);
    await sharing(page, ['A', 'B', 'C', 'D', 'E']);
    await expect(viewer.locator('.viewing-tile')).toHaveCount(5);
    await expect.poll(() => viewer.locator('.viewing-stage').evaluate(stage => {
      const outer = stage.getBoundingClientRect();
      return Math.max(...Array.from(stage.querySelectorAll('.viewing-tile'), tile => {
        const bounds = tile.getBoundingClientRect();
        return Math.max(outer.left - bounds.left, bounds.right - outer.right, outer.top - bounds.top, bounds.bottom - outer.bottom);
      }));
    })).toBeLessThan(2);
    await sharing(page, ['A']);
    await expect(viewer.locator('.viewing-tile')).toHaveCount(1);
  }
  await sharing(page, ['user-viewing-user']);
  await expect(viewer.locator('.viewing-tile')).toHaveCount(1);
  for (const [color, expected] of [['#e02040', [224, 32, 64]], ['#20d060', [32, 208, 96]]] as const) {
    await paint(320, 180, color);
    await expect.poll(() => viewer.locator('.viewing-tile video').evaluate((element: HTMLVideoElement) => {
      if (element.readyState < 2) return [];
      const canvas = element.ownerDocument.createElement('canvas'); canvas.width = canvas.height = 1;
      const context = canvas.getContext('2d')!; context.drawImage(element, 0, 0, 1, 1);
      return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);
    })).toEqual([...expected]);
  }
  await viewer.locator('.viewing-tile').hover();
  await viewer.getByRole('button', { name: '返回主界面', exact: true }).click();
  await page.locator('.viewing-tile').hover();
  await page.getByRole('button', { name: '占满窗口', exact: true }).click();
  await expect.poll(() => page.locator('.viewing-stage').evaluate(stage => {
    const outer = stage.getBoundingClientRect(), tile = stage.querySelector('.viewing-tile')!.getBoundingClientRect();
    return Math.max(Math.abs(outer.width - tile.width), Math.abs(outer.height - tile.height));
  })).toBeLessThan(1);
});

test('默认仅小预览，网格和聚焦使用原比例，整体弹出后返回保留群聊草稿', async ({ page, context }) => {
  const errors: string[] = [];
  context.on('page', child => child.on('pageerror', error => errors.push(error.message)));
  page.on('pageerror', error => errors.push(error.message));
  await sharing(page, ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']);
  expect(context.pages()).toHaveLength(1);
  await expect(page.locator('.group-header')).toBeVisible();
  await expect(page.getByRole('region', { name: '共享观看区' })).toHaveCount(0);
  const input = page.getByRole('textbox', { name: '消息内容' });
  await input.fill('稍后继续写');
  const original = await input.elementHandle();
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
  await expect(page.locator('.group-header')).toBeHidden();
  await page.getByRole('button', { name: '查看全部共享画面', exact: true }).click();
  await expect(page.locator('.viewing-tile')).toHaveCount(8);
  await page.getByRole('button', { name: '聚焦成员A', exact: true }).click();
  await page.getByRole('button', { name: '展开成员', exact: true }).click();
  await expect(page.locator('.viewing-tile')).toHaveCount(1);
  // 同一布局帧内比较，避免高度过渡期间两次独立测量跨帧。
  await expect.poll(() => page.locator('.viewing-stage').evaluate(stage => {
    const frame = stage.querySelector('.participant-media')!.getBoundingClientRect();
    const bounds = stage.getBoundingClientRect();
    return Math.max(Math.abs(frame.width - bounds.width), Math.abs(frame.height - bounds.height));
  })).toBeLessThan(1);
  await expect(page.locator('.viewing-tile video')).toHaveCSS('object-fit', 'contain');
  await input.focus();
  await input.hover();
  await expect(page.locator('.viewing-actions')).toHaveCSS('opacity', '0');
  await page.locator('.viewing-tile:not(.view-tile-leave-active) .viewing-surface').hover();
  await expect(page.locator('.viewing-actions')).toHaveCSS('opacity', '1');
  expect(await page.locator('.viewing-action-buttons button').evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label'))))
    .toEqual(['查看全部共享画面', '占满窗口', '弹出观看区', '退出观看']);
  const membersToggle = page.getByRole('button', { name: '收起成员', exact: true });
  const center = (box: { x: number; width: number }) => box.x + box.width / 2;
  expect(Math.abs(center((await membersToggle.boundingBox())!) - center((await page.locator('.viewing-actions').boundingBox())!))).toBeLessThan(1);
  await expect(page.getByRole('button', { name: '单路全屏', exact: true })).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('focus-video-and-members.png') });
  const windowSize = await page.evaluate(() => [innerWidth, innerHeight, outerWidth, outerHeight]);
  await page.getByRole('button', { name: '占满窗口', exact: true }).click();
  await expect(page.locator('.call-viewing-panel')).toHaveClass(/is-expanded/);
  await expect(page.locator('.viewing-members-panel')).not.toBeVisible();
  expect(await page.evaluate(() => [innerWidth, innerHeight, outerWidth, outerHeight])).toEqual(windowSize);
  expect(await page.evaluate(() => Boolean(document.fullscreenElement))).toBe(false);
  const expanded = await page.locator('.viewing-stage').boundingBox();
  expect(expanded!.x).toBe(0);
  expect(expanded!.width).toBe(windowSize[0]);
  expect(expanded!.y + expanded!.height).toBe(windowSize[1]);
  await page.keyboard.press('Escape');
  await expect(page.locator('.call-viewing-panel')).not.toHaveClass(/is-expanded/);
  // 占满窗口主动覆盖底栏；恢复后必须可以真实点击，不能用强制点击掩盖遮挡。
  await page.getByRole('button', { name: '共享选项', exact: true }).click({ trial: true });
  await expect(page.locator('.viewing-members-panel')).toHaveCount(1);
  await page.getByRole('button', { name: '查看全部共享画面', exact: true }).click();
  const popup = page.waitForEvent('popup');
  await page.locator('.viewing-tile').first().hover();
  await page.getByRole('button', { name: '弹出观看区', exact: true }).first().click();
  const viewer = await popup;
  await expect(viewer.locator('.viewing-tile')).toHaveCount(8);
  await expect(viewer.locator('.viewing-grid')).toHaveCSS('display', 'grid');
  await expect(viewer.getByRole('region', { name: '语音成员', exact: true })).toHaveCount(0);
  await expect(page.locator('.viewing-tile')).toHaveCount(0);
  await expect(page.locator('.group-header')).toBeVisible();
  await expect(page.locator('.viewing-members-panel')).toBeHidden();
  await expect(page.locator('.voice-panel video')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '收回画面', exact: true })).toBeVisible();
  expect(context.pages()).toHaveLength(2);
  await expect(viewer.locator('.viewing-tile')).toHaveCount(8);
  await viewer.getByRole('button', { name: '聚焦成员B', exact: true }).click();
  await expect(viewer.locator('.viewing-tile')).toHaveCount(1);
  await expect(viewer.getByRole('region', { name: '语音成员', exact: true })).toHaveCount(0);
  await viewer.getByRole('button', { name: '展开成员' }).click();
  await expect(viewer.getByRole('region', { name: '语音成员', exact: true })).toBeInViewport({ ratio: 0.95 });
  await viewer.locator('.viewing-surface').hover();
  await viewer.getByRole('button', { name: '查看全部共享画面', exact: true }).click();
  expect(await viewer.locator('audio').count()).toBe(0);
  await viewer.locator('.viewing-tile').first().hover();
  await viewer.getByRole('button', { name: '返回主界面', exact: true }).first().click();
  await expect.poll(() => viewer.isClosed()).toBe(true);
  await expect(page.locator('.viewing-tile')).toHaveCount(8);
  const secondPopup = page.waitForEvent('popup');
  await page.locator('.viewing-tile').first().hover();
  await page.getByRole('button', { name: '弹出观看区', exact: true }).first().click();
  const secondViewer = await secondPopup;
  await secondViewer.getByRole('button', { name: '聚焦成员B', exact: true }).click();
  await secondViewer.close();
  await expect(page.locator('.viewing-tile')).toHaveCount(8);
  await expect(page.locator('.group-header')).toBeHidden();
  await sharing(page, ['A']);
  await expect(page.locator('.viewing-tile')).toHaveCount(1);
  for (const width of [1440, 640]) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(async () => {
      const tile = await page.locator('.viewing-tile').boundingBox();
      const stage = await page.locator('.viewing-stage').boundingBox();
      return Math.abs(tile!.x + tile!.width / 2 - stage!.x - stage!.width / 2);
    }).toBeLessThan(1);
  }
  await page.locator('.viewing-tile').hover();
  await page.getByRole('button', { name: '退出观看', exact: true }).click();
  await expect(page.locator('.group-header')).toBeVisible();
  await expect(input).toHaveValue('稍后继续写');
  expect(await original!.evaluate(node => node.isConnected)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('restored-header.png') });
  expect(errors).toEqual([]);
});

test('观看窗在设置和预览别群时保留；网格跟随当前共享，离房关闭', async ({ page }) => {
  await sharing(page, ['A', 'B']);
  const viewer = await openWatching(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(viewer.locator('.viewing-tile')).toHaveCount(2);
  await expect.poll(() => page.evaluate(async () => {
    const sample = await (window as unknown as { __viewingTest: { diagnostics(): Promise<{
      streams: { identity: string; playbackFrames: number | null; viewing: { visibleViews: number; inactiveViews: number } | null }[];
    }> } }).__viewingTest.diagnostics();
    return sample.streams.filter(stream => ['A', 'B'].includes(stream.identity)).every(stream =>
      stream.playbackFrames !== null && stream.viewing?.visibleViews === 1 && stream.viewing.inactiveViews === 0);
  })).toBe(true);
  await page.getByRole('button', { name: '返回应用', exact: true }).click();
  await page.getByRole('button', { name: /^另一群组，/ }).click();
  await expect(viewer.locator('.viewing-tile')).toHaveCount(2);
  await page.getByRole('button', { name: '返回当前通话群组' }).click();
  await sharing(page, ['B']);
  await expect(viewer.locator('.viewing-tile')).toHaveCount(1);
  await sharing(page, ['A', 'B']);
  await expect(viewer.locator('.viewing-tile')).toHaveCount(2);
  await page.getByRole('button', { name: '离开语音', exact: true }).click();
  await expect.poll(() => viewer.isClosed()).toBe(true);
});

test('统一卡片尺寸，点击切换与成员折叠记忆，横向拖动不误触', async ({ page }) => {
  const card = page.getByTestId('participant-card').nth(1);
  const before = await card.boundingBox();
  const beforeMeta = await card.locator('.participant-meta').boundingBox();
  await sharing(page, ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']);
  const after = await card.boundingBox();
  const afterMeta = await card.locator('.participant-meta').boundingBox();
  expect(Math.abs(before!.width - after!.width)).toBeLessThan(1);
  expect(Math.abs(before!.height - after!.height)).toBeLessThan(1);
  expect(Math.abs(beforeMeta!.height - afterMeta!.height)).toBeLessThan(1);
  await expect(page.getByRole('button', { name: '展开网格', exact: true })).toHaveCount(0);
  await page.setViewportSize({ width: 960, height: 900 });
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
  const strip = page.getByRole('region', { name: '语音成员', exact: true });
  await expect(card).toHaveCSS('width', '220px');
  await expect.poll(() => strip.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
  await expect.poll(() => page.evaluate(() => document.getAnimations().some(animation =>
    animation.timeline === document.timeline && animation.playState === 'running'))).toBe(false);
  const bounds = await strip.boundingBox();
  await page.mouse.move(bounds!.x + bounds!.width / 2, bounds!.y + 30);
  await page.mouse.down();
  await page.mouse.move(bounds!.x + bounds!.width / 2 - 80, bounds!.y + 30, { steps: 5 });
  await page.mouse.up();
  await expect(page.locator('.viewing-tile')).toHaveCount(1);
  await strip.evaluate(element => { element.scrollLeft = 0; });
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
  await expect(page.locator('.viewing-tile')).toHaveCount(1);
  await page.locator('.viewing-tile').hover();
  await page.getByRole('button', { name: '退出观看', exact: true }).click();
  await expect(page.getByRole('region', { name: '共享观看区' })).toHaveCount(0);
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
  await page.locator('.viewing-tile').hover();
  await page.getByRole('button', { name: '收起成员', exact: true }).click();
  await expect(strip).toHaveCount(0);
  await expect(page.locator('.viewing-members-panel')).not.toBeVisible();
  const foldedPanel = await page.getByRole('region', { name: '共享观看区' }).boundingBox();
  const foldedStage = await page.locator('.viewing-stage').boundingBox();
  expect(Math.abs(foldedPanel!.height - foldedStage!.height)).toBeLessThan(1);
  await page.locator('.viewing-tile:not(.view-tile-leave-active) .viewing-surface').hover();
  const expand = await page.getByRole('button', { name: '展开成员', exact: true }).boundingBox();
  expect(Math.abs(expand!.x + expand!.width / 2 - foldedStage!.x - foldedStage!.width / 2)).toBeLessThan(1);
  await page.screenshot({ path: test.info().outputPath('focus-members-collapsed.png') });
  await page.getByRole('button', { name: '查看全部共享画面', exact: true }).click();
  await expect(page.locator('.viewing-tile')).toHaveCount(8);
  await expect(strip).toHaveCount(0);
  await page.getByRole('button', { name: '聚焦成员B', exact: true }).click();
  await expect(page.getByRole('button', { name: '展开成员', exact: true })).toBeVisible();
  await expect(strip).toHaveCount(0);
  await page.locator('.viewing-tile:not(.view-tile-leave-active) .viewing-surface').hover();
  await page.getByRole('button', { name: '展开成员', exact: true }).click();
  await expect(strip).toBeVisible();
  await page.locator('.viewing-tile:not(.view-tile-leave-active) .viewing-surface').hover();
  await page.getByRole('button', { name: '查看全部共享画面', exact: true }).click();
  const handle = page.getByRole('button', { name: '收起共享画面' });
  await expect(handle).toBeVisible();
  for (const width of [960, 640, 420]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.getByRole('textbox', { name: '消息内容' })).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(page.getByRole('region', { name: '共享画面网格' })).toHaveCSS('scrollbar-width', 'none');
  }
  await page.locator('.viewing-tile').first().hover();
  await page.getByRole('button', { name: '退出观看', exact: true }).first().click();
  await expect(page.getByRole('region', { name: '共享观看区' })).toHaveCount(0);
});

test('常驻成员栏保留搜索与王冠，语音覆盖聊天顶部，个人名片边界对齐', async ({ page }) => {
  const directory = page.getByRole('complementary', { name: '群组成员', exact: true });
  const searchButton = directory.getByRole('button', { name: '搜索群组成员' });
  await expect(directory).toBeVisible();
  await expect(directory.getByRole('img', { name: '群主' })).toHaveCount(1);
  await expect(directory.locator('.group-member-row')).toHaveCount(9);
  await searchButton.click();
  await directory.getByRole('searchbox').fill('成员A');
  await expect(directory.locator('.group-member-row')).toHaveCount(1);
  await directory.getByRole('searchbox').press('Escape');
  await expect(searchButton).toBeFocused();
  await expect(directory.getByRole('searchbox')).toHaveCount(0);
  await expect(directory.locator('.group-member-row')).toHaveCount(9);
  await expect(page.getByRole('button', { name: '查看全部群组成员' })).toHaveCount(0);
  const input = page.getByRole('textbox', { name: '消息内容' });
  await input.fill('保留这条草稿');
  const original = await input.elementHandle();
  for (const width of [1440, 960, 640, 420, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    if (width === 420) {
      await page.getByRole('button', { name: '群成员和设置' }).click();
      await expect(directory.getByRole('img', { name: '群主' })).toBeInViewport();
      await expect(page.getByRole('button', { name: '设置', exact: true })).toBeInViewport();
      const members = await directory.boundingBox();
      const personal = await page.locator('[aria-label="个人状态与设置"]').boundingBox();
      expect(members!.x).toBeCloseTo(personal!.x, 0);
      expect(members!.width).toBeCloseTo(personal!.width, 0);
      await page.getByRole('button', { name: '返回群聊' }).click();
      await expect(input).toHaveValue('保留这条草稿');
      await expect(input).toBeInViewport();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      continue;
    }
    await expect.poll(() => directory.evaluate(element => {
      const members = element.getBoundingClientRect();
      const voice = document.querySelector('[aria-label="当前语音成员"]')!.getBoundingClientRect();
      const chat = document.querySelector('[aria-label="观看测试群聊"]')!.getBoundingClientRect();
      const personal = document.querySelector('[aria-label="个人状态与设置"]')!.getBoundingClientRect();
      const differences = [members.top - voice.bottom, voice.top - chat.top, members.left - chat.right,
        members.left - personal.left, members.width - personal.width, voice.right - members.right];
      return Math.max(...differences.map(Math.abs));
    })).toBeLessThanOrEqual(1);
    await expect(input).toBeInViewport();
    await expect(page.getByRole('button', { name: '设置', exact: true })).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole('button', { name: '离开语音', exact: true }).click();
  await expect(page.getByRole('region', { name: '当前语音成员', exact: true })).toHaveCount(0);
  await expect.poll(async () => {
    const header = await page.locator('.group-header').boundingBox();
    const members = await directory.boundingBox();
    return Math.abs(members!.y - header!.y - header!.height);
  }).toBeLessThanOrEqual(1);
  await expect(input).toHaveValue('保留这条草稿');
  expect(await original!.evaluate((node) => node.isConnected)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('members-sidebar.png') });
});


test('收到远控请求后误点遮罩保留请求，明确拒绝才关闭', async ({ page }) => {
  await page.evaluate(() => (window as unknown as { __viewingTest: { requestControl(id: string): void } }).__viewingTest.requestControl('A'));
  const dialog = page.getByRole('dialog', { name: /申请远程控制/ });
  await expect(dialog).toBeVisible();
  await page.locator('.dialog-backdrop').filter({ has: dialog }).click({ position: { x: 6, y: 6 } });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '拒绝', exact: true }).click();
  await expect(dialog).toHaveCount(0);
});

test('远控确认只选择显示器与观看范围，画笔设置有单独入口', { tag: '@desktop-annotations' }, async ({ page }, testInfo) => {
  await page.evaluate(() => {
    Object.assign(window.lycanDesktop!, {
      async listNativeVideoSources() { return { sources: [{ sourceId: 'monitor:primary', kind: 'monitor', primary: true }] }; },
    });
  });
  type Approval = { sourceId: string; publicVideo: boolean };
  type RequestHarness = { __viewingTest: { requestControl(id: string): void; controlApprovals(): Approval[] } };
  const request = (id: string) => page.evaluate(identity => (window as unknown as RequestHarness).__viewingTest.requestControl(identity), id);
  const dialog = page.getByRole('dialog', { name: /申请远程控制/ });
  const publicVideo = dialog.getByRole('checkbox', { name: '向语音频道其他成员公开画面' });
  const accept = dialog.getByRole('button', { name: /^接受并/ });
  await request('A');
  await expect(accept).toBeEnabled();
  await expect(dialog.getByRole('checkbox')).toHaveCount(1);
  await expect(publicVideo).toBeChecked();
  await expect(accept).toHaveText('接受并向频道共享');
  await expect(dialog.getByRole('button', { name: '拒绝', exact: true })).toBeFocused();
  await expect(dialog).toHaveCSS('width', '480px');
  await dialog.getByText('向语音频道其他成员公开画面', { exact: true }).click();
  await expect(publicVideo).not.toBeChecked();
  await expect(accept).toHaveText(/^接受并仅向.+共享$/);
  await dialog.screenshot({ path: testInfo.outputPath('control-private.png'), animations: 'disabled' });
  await accept.click();
  await expect(dialog).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 520 });
  await request('B');
  await expect(accept).toBeEnabled();
  await expect(publicVideo).toBeChecked();
  await expect(accept).toBeInViewport();
  await dialog.screenshot({ path: testInfo.outputPath('control-permissions.png'), animations: 'disabled' });
  expect(await dialog.evaluate(panel => {
    const rect = panel.getBoundingClientRect();
    return panel.contains(document.elementFromPoint(rect.left + 16, rect.top + 12));
  })).toBe(true);
  await accept.click();
  const approvals = await page.evaluate(() => (window as unknown as RequestHarness).__viewingTest.controlApprovals());
  expect(approvals).toEqual([
    { sourceId: 'monitor:primary', publicVideo: false },
    { sourceId: 'monitor:primary', publicVideo: true },
  ]);
});

test('绘制权限默认开启，菜单与设置共用保存状态', async ({ page }, testInfo) => {
  const openSettings = async () => {
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await page.getByRole('button', { name: '共享与录制', exact: true }).click();
    return page.getByRole('main', { name: '设置', exact: true }).getByRole('checkbox', { name: '允许观看者绘制' });
  };
  const openMenu = async () => {
    await page.getByRole('button', { name: '共享选项', exact: true }).click();
    return page.getByRole('region', { name: '共享选项', exact: true }).getByRole('checkbox', { name: '允许观看者绘制' });
  };
  const menu = await openMenu();
  await expect(menu).toBeChecked();
  await expect(page.getByRole('checkbox', { name: '在本机桌面显示笔迹' })).toHaveCount(0);
  await menu.uncheck();
  await page.keyboard.press('Escape');
  await expect(await openSettings()).not.toBeChecked();
  await page.reload();
  const setting = await openSettings();
  await expect(setting).not.toBeChecked();
  await setting.check();
  await setting.locator('xpath=../../..').screenshot({ path: testInfo.outputPath('screen-annotation-settings.png'), animations: 'disabled' });
  await page.getByRole('button', { name: '返回应用', exact: true }).click();
  await page.getByRole('button', { name: /^观看测试，/ }).dblclick();
  await expect(await openMenu()).toBeChecked();
});

test('共享菜单与设置同步桌面笔迹开关，关闭后自己的共享预览仍显示新旧笔迹', { tag: ['@desktop-annotations', '@viewer-accompaniment'] }, async ({ page }, testInfo) => {
  const opener = page.getByRole('button', { name: '共享选项', exact: true });
  const menu = page.getByRole('region', { name: '共享选项', exact: true });
  const menuVisibility = menu.getByRole('checkbox', { name: '在本机桌面显示笔迹' });
  await opener.click();
  await expect(menuVisibility).toBeChecked();
  await menu.screenshot({ path: testInfo.outputPath('desktop-annotation-menu.png'), animations: 'disabled' });
  await page.keyboard.press('Escape');
  await sharing(page, ['user-viewing-user', 'A']);
  const ownCard = page.getByRole('button', { name: '观看自己的共享画面', exact: true });
  await expect(ownCard).toBeVisible();
  await ownCard.click();
  const tile = page.locator('.viewing-tile:not([inert])');
  const ink = tile.locator('.screen-annotation-ink');
  const openSettings = async () => {
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await page.getByRole('button', { name: '共享与录制', exact: true }).click();
  };
  const settings = page.getByRole('main', { name: '设置', exact: true });
  const drawingPermission = settings.getByRole('checkbox', { name: '允许观看者绘制', exact: true });
  const desktopVisibility = settings.getByRole('checkbox', { name: '在本机桌面显示笔迹', exact: true });
  const draw = (id: string) => page.evaluate(strokeId => {
    const rtc = (window as unknown as { __viewingTest: {
      drawOnOwnShare(author: string, id: string): void; paintShare(id: string, width: number, height: number, color: string): void;
    } }).__viewingTest;
    rtc.paintShare('user-viewing-user', 320, 180, '#304554');
    rtc.drawOnOwnShare('A', strokeId);
  }, id);
  await tile.hover();
  await expect(tile.getByRole('button', { name: '本机笔迹', exact: true })).toHaveCount(0);
  await expect(tile.getByRole('button', { name: '开启画笔', exact: true })).toHaveCount(0);
  await draw('first-line');
  await expect(ink).toHaveCount(1);
  await opener.click();
  await menuVisibility.uncheck();
  await expect(menu.getByRole('checkbox', { name: '允许观看者绘制' })).toBeChecked();
  await page.keyboard.press('Escape');
  await openSettings();
  await expect(desktopVisibility).not.toBeChecked();
  await expect(drawingPermission.locator('xpath=../following-sibling::*[1]')).toContainText('在本机桌面显示笔迹');
  await expect(drawingPermission).toBeChecked();
  await desktopVisibility.locator('xpath=../../..').screenshot({ path: testInfo.outputPath('desktop-annotation-settings.png'), animations: 'disabled' });
  await page.getByRole('button', { name: '返回应用', exact: true }).click();
  await draw('second-line');
  await expect(ink).toHaveCount(2);
  await page.reload();
  await openSettings();
  await expect(desktopVisibility).not.toBeChecked();
  await expect(drawingPermission).toBeChecked();
  await desktopVisibility.check();
  await page.getByRole('button', { name: '返回应用', exact: true }).click();
  await page.getByRole('button', { name: /^观看测试，/ }).dblclick();
  await opener.click();
  await expect(menuVisibility).toBeChecked();
});

test('接收端名字消失不提前淡出，减少动态效果时笔迹仍渐隐', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await sharing(page, ['user-viewing-user']);
  await page.getByRole('button', { name: '观看自己的共享画面', exact: true }).click();
  const tile = page.locator('.viewing-tile:not([inert])');
  const send = (phase: 'preview' | 'complete') => page.evaluate(phase => {
    const rtc = (window as unknown as { __viewingTest: {
      drawOnOwnShare(author: string, id: string, mode: string, phase: string): void;
    } }).__viewingTest;
    rtc.drawOnOwnShare('A', 'first-line', 'fade', phase);
  }, phase);
  await send('preview');
  const caption = tile.locator('.screen-annotation-anchor');
  await expect(caption).toBeVisible();
  await send('complete');
  const stroke = tile.locator('g.is-fading');
  const delay = () => stroke.evaluate(g => g.getAnimations()[0]!.effect!.getTiming().delay);
  const original = await delay();
  await expect(caption).toHaveCount(0);
  expect(await delay()).toBe(original);
  await stroke.evaluate(g => {
    const fade = g.getAnimations()[0]!;
    fade.pause();
    fade.currentTime = fade.effect!.getTiming().delay! + 500;
  });
  await expect(stroke).toHaveCSS('opacity', '0.5');
});

test('独立观看窗缩放后笔迹和粗细仍贴合竖屏共享画面', async ({ page }, testInfo) => {
  await page.evaluate(() => {
    // 模拟主窗切入后台后，跨窗口的尺寸通知无法及时送达。
    window.ResizeObserver = class extends ResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        super((entries, observer) => {
          const local = entries.filter(entry => entry.target.ownerDocument === document);
          if (local.length) callback(local, observer);
        });
      }
    };
  });
  await sharing(page, ['user-viewing-user']);
  await page.evaluate(() => {
    const rtc = (window as unknown as { __viewingTest: {
      drawOnOwnShare(author: string, id: string): void;
      paintShare(id: string, width: number, height: number, color: string, label: string): void;
    } }).__viewingTest;
    rtc.paintShare('user-viewing-user', 480, 640, '#304554', '竖屏共享测试');
    rtc.drawOnOwnShare('A', 'first-line');
  });
  await page.getByRole('button', { name: '观看自己的共享画面', exact: true }).click();
  const focused = page.locator('.viewing-grid.is-focus .viewing-tile:not([inert])');
  const path = await focused.locator('.screen-annotation-ink').getAttribute('d');
  await focused.hover();
  const popup = page.waitForEvent('popup');
  await focused.getByRole('button', { name: '弹出观看区', exact: true }).click();
  const viewer = await popup;
  const media = viewer.locator('.viewing-grid.is-focus .viewing-tile:not([inert]) .participant-media');
  const video = media.locator('video.is-video-ready');
  const ink = media.locator('.screen-annotation-ink');
  await expect(ink).toHaveAttribute('d', path!);
  for (const [width, height] of [[1150, 740], [760, 560]] as const) {
    await viewer.setViewportSize({ width, height });
    await expect.poll(() => video.evaluate(element => element.getBoundingClientRect().width)).toBe(width);
    await expect.poll(() => media.evaluate(element => {
      const videoElement = element.querySelector('video')!;
      const frame = videoElement.getBoundingClientRect();
      const layer = element.querySelector('.screen-annotation-layer')!.getBoundingClientRect();
      const scale = Math.min(frame.width / videoElement.videoWidth, frame.height / videoElement.videoHeight);
      return Math.max(Math.abs(layer.width - videoElement.videoWidth * scale), Math.abs(layer.height - videoElement.videoHeight * scale),
        Math.abs(layer.x + layer.width / 2 - frame.x - frame.width / 2),
        Math.abs(layer.y + layer.height / 2 - frame.y - frame.height / 2));
    }), { timeout: 5000 }).toBeLessThan(1);
    const layer = await media.locator('.screen-annotation-layer').boundingBox();
    expect(Number(await ink.getAttribute('stroke-width'))).toBeCloseTo(8 * Math.max(layer!.width, layer!.height) / 1920, 1);
  }
  await media.screenshot({ path: testInfo.outputPath('resized-viewer-annotation.png'), animations: 'disabled' });
});

test('远控授权和画面匹配后才打开专用控制窗，普通观看关窗不撤销控制', async ({ page, context }, testInfo) => {
  await sharing(page, ['A']);
  await page.evaluate(() => (window as unknown as { __viewingTest: { control(id: string): void } }).__viewingTest.control('A'));
  const viewer = await openWatching(page);
  await expect(viewer.getByRole('button', { name: '请求远程控制' })).toHaveCount(0);
  await viewer.getByRole('button', { name: '聚焦成员A', exact: true }).click();
  const request = viewer.getByRole('button', { name: '请求远程控制', exact: true });
  await viewer.locator('.viewing-surface').hover();
  await expect(viewer.locator('.viewing-actions')).toHaveCSS('opacity', '1');
  await request.hover();
  expect(await request.evaluate(button => {
    const icon = button.querySelector('svg')!.getBoundingClientRect();
    const box = button.getBoundingClientRect();
    return Math.hypot(icon.x + icon.width / 2 - box.x - box.width / 2, icon.y + icon.height / 2 - box.y - box.height / 2);
  })).toBeLessThan(0.5);
  await viewer.locator('.viewing-actions').screenshot({ path: testInfo.outputPath('toolbar.png') });
  await request.click();
  const cancel = page.getByRole('button', { name: '取消申请', exact: true });
  await expect(cancel).toBeVisible();
  await expect(cancel).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await cancel.click();
  await expect(cancel).toHaveCount(0);
  await viewer.locator('.viewing-surface').hover();
  await request.click();
  await expect(cancel).toBeVisible();
  expect(context.pages()).toHaveLength(2);
  const popup = page.waitForEvent('popup');
  await page.evaluate(() => (window as unknown as { __viewingTest: { grant(id: string): void } }).__viewingTest.grant('A'));
  const controller = await popup;
  await expect(controller.getByRole('region', { name: '成员A的远程控制窗口' })).toBeVisible();
  await expect.poll(() => controller.locator('video').evaluate((video: HTMLVideoElement) => video.videoWidth)).toBeGreaterThan(0);
  await controller.locator('.participant-media').click();
  await controller.locator('.participant-media').press('a');
  const inputs = () => page.evaluate(() => (window as unknown as { __viewingTest: { inputEvents(): Array<{ kind: string; key: string }> } }).__viewingTest.inputEvents());
  await expect.poll(inputs).toContainEqual({ kind: 'keyDown', key: 'letterA' });
  await controller.keyboard.down('b');
  await controller.evaluate(() => window.dispatchEvent(new Event('lycan-viewer-disarm')));
  await expect.poll(inputs).toContainEqual({ kind: 'keyUp', key: 'letterB' });
  const count = (await inputs()).length;
  await controller.keyboard.press('c');
  expect((await inputs()).length).toBe(count);
  await viewer.close();
  await expect(controller.locator('.remote-control-status')).toContainText('点击画面开始操作');
  await controller.close();
  await page.getByRole('button', { name: '聚焦成员A', exact: true }).click();
  await page.locator('.viewing-tile').hover();
  await expect(page.getByRole('button', { name: '请求远程控制', exact: true })).toHaveCSS('opacity', '1');
});

test('画布按下即收起共享菜单，第一笔绘制和右键擦除都生效', { tag: '@desktop-annotations' }, async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await sharing(page, ['A']);
  await page.evaluate(() => {
    const rtc = (window as unknown as { __viewingTest: {
      authorizeAnnotationOwner(id: string): void; paintShare(id: string, width: number, height: number, color: string): void;
    } }).__viewingTest;
    rtc.authorizeAnnotationOwner('A');
    rtc.paintShare('A', 320, 180, '#304554');
  });
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
  const tile = page.locator('.viewing-tile:not([inert])');
  await tile.hover();
  await tile.getByRole('button', { name: '开启画笔', exact: true }).click();
  await tile.getByRole('button', { name: '保留', exact: true }).click();
  const canvas = tile.locator('.screen-annotation-interaction');
  const ink = tile.locator('.screen-annotation-ink');
  const opener = page.getByRole('button', { name: '共享选项', exact: true });
  const menu = page.getByRole('region', { name: '共享选项', exact: true });
  await opener.click();
  await menu.getByRole('button', { name: '画质调整' }).click();
  const quality = page.getByRole('region', { name: '画质调整', exact: true });
  await expect(quality).toBeVisible();
  const box = (await canvas.boundingBox())!;
  const x = box.x + box.width * .25;
  const y = box.y + box.height * .3;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await expect(opener).toHaveAttribute('aria-expanded', 'false');
  await expect(quality).toBeHidden();
  await page.mouse.move(x + 80, y, { steps: 8 });
  await page.mouse.up();
  await expect(ink).toHaveCount(1);
  await opener.click();
  await expect(menu).toBeVisible();
  await page.mouse.move(x + 40, y);
  await page.mouse.down({ button: 'right' });
  await expect(menu).toBeHidden();
  await page.mouse.up({ button: 'right' });
  await expect(ink).toHaveCount(0);
  await expect(canvas).toBeVisible();
});

test('整屏笔迹保留本地预览直到新帧到达，交接后可擦除，关闭桌面笔迹恢复绘制', async ({ page }) => {
  await sharing(page, ['A']);
  const monitor = (visible: boolean, paint = false) => page.evaluate(({ visible, paint }) => {
    const rtc = (window as unknown as { __viewingTest: {
      showMonitorInk(id: string, visible: boolean): void;
      paintShare(id: string, width: number, height: number, color: string): void;
    } }).__viewingTest;
    rtc.showMonitorInk('A', visible);
    if (paint) rtc.paintShare('A', 320, 180, '#355261');
  }, { visible, paint });
  await page.evaluate(() => {
    const rtc = (window as unknown as { __viewingTest: {
      authorizeAnnotationOwner(id: string): void; paintShare(id: string, width: number, height: number, color: string): void;
    } }).__viewingTest;
    rtc.authorizeAnnotationOwner('A');
    rtc.paintShare('A', 320, 180, '#304554');
  });
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
  const tile = page.locator('.viewing-tile:not([inert])');
  await tile.hover();
  await tile.getByRole('button', { name: '开启画笔', exact: true }).click();
  await tile.getByRole('button', { name: '保留', exact: true }).click();
  const canvas = tile.locator('.screen-annotation-interaction');
  const ink = tile.locator('.screen-annotation-ink');
  await canvas.hover();
  await page.mouse.down();
  await monitor(true);
  await expect(ink).toHaveCount(1);
  await page.mouse.up();
  // 停在同一帧，即使超过预览时间也不能让刚画的线消失。
  await page.waitForTimeout(250);
  await expect(ink).toHaveCount(1);
  await monitor(true, true);
  await expect(ink).toHaveCount(0);
  await expect(tile.locator('.screen-annotation-hit')).toHaveCount(1);
  await page.evaluate(() => {
    const rtc = (window as unknown as { __viewingTest: { relayFirstAnnotation(owner: string, author: string, phase: string): void } }).__viewingTest;
    rtc.relayFirstAnnotation('A', 'C', 'complete');
  });
  await expect(ink).toHaveCount(0);
  await monitor(false);
  await expect(ink).toHaveCount(2);
  await page.keyboard.press('Control+z');
  await expect(ink).toHaveCount(1);
});

test('共享画笔切换不撑高底栏，Ctrl+Z 恢复上一次笔迹操作', async ({ page }, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await sharing(page, ['A']);
  await page.evaluate(() => {
    const rtc = (window as unknown as { __viewingTest: {
      authorizeAnnotationOwner(id: string): void; paintShare(id: string, width: number, height: number, color: string): void;
    } }).__viewingTest;
    rtc.authorizeAnnotationOwner('A');
    rtc.paintShare('A', 320, 180, '#304554');
  });
  const share = page.getByRole('button', { name: '观看成员A的共享画面', exact: true });
  await expect(share).toBeVisible();
  await share.click();
  const tile = page.locator('.viewing-tile:not([inert])');
  const toolbar = tile.locator('.viewing-actions');
  const canvas = tile.locator('.screen-annotation-interaction');
  const ink = tile.locator('.screen-annotation-ink');
  const pen = tile.getByRole('button', { name: '开启画笔', exact: true });
  const stop = tile.getByRole('button', { name: '退出绘制', exact: true });
  const palette = tile.getByRole('group', { name: '画笔粗细和颜色' });
  const undo = () => page.keyboard.press('Control+z');
  const restore = tile.getByRole('button', { name: '保留', exact: true });

  for (const width of [1440, 760]) {
    await page.setViewportSize({ width, height: 820 });
    await tile.hover();
    await expect(pen).toBeInViewport();
    const initial = await toolbar.evaluate(element => element.getBoundingClientRect().height);
    await toolbar.screenshot({ path: testInfo.outputPath(`brush-toolbar-${width}-closed.png`) });
    await pen.click();
    expect(await toolbar.evaluate(element => element.getBoundingClientRect().height)).toBe(initial);
    await restore.click();
    expect(await toolbar.evaluate(element => element.getBoundingClientRect().height)).toBe(initial);
    await tile.getByRole('button', { name: '画笔颜色', exact: true }).click();
    await expect(palette).toBeInViewport();
    expect(await toolbar.evaluate(element => element.getBoundingClientRect().height)).toBe(initial);
    await toolbar.screenshot({ path: testInfo.outputPath(`brush-toolbar-${width}-open.png`) });
    await tile.getByRole('button', { name: '画笔颜色', exact: true }).click();
    await stop.click();
  }

  await pen.click();
  await expect(canvas).toBeVisible();
  const bounds = (await canvas.boundingBox())!;
  const x = bounds.x + bounds.width * .25;
  const y = bounds.y + bounds.height * .3;
  const step = Math.min(55, bounds.height * .15);
  const eraser = tile.getByRole('button', { name: '橡皮', exact: true });
  const switchPen = tile.getByRole('button', { name: '切换画笔', exact: true });
  const undoButton = tile.getByRole('button', { name: '撤销', exact: true });
  await expect(undoButton).toBeDisabled();
  const iconCenters = await toolbar.locator('button svg').evaluateAll(icons => icons.map(icon => {
    const rect = icon.getBoundingClientRect();
    return rect.y + rect.height / 2;
  }));
  expect(Math.max(...iconCenters) - Math.min(...iconCenters)).toBeLessThan(0.5);
  const layer = tile.locator('.screen-annotation-layer');
  await eraser.click();
  await expect(stop.locator('svg')).toHaveClass(/eraser/);
  await expect(switchPen.locator('svg')).toHaveClass(/pencil/);
  await expect(layer).toHaveClass(/is-erasing/);
  await page.mouse.move(x, y);
  await page.mouse.down({ button: 'right' });
  await expect(layer).not.toHaveClass(/is-erasing/);
  await page.mouse.move(x + step * 2, y, { steps: 10 });
  await expect(layer.locator('.screen-annotation-hover-tip')).toBeVisible();
  await page.mouse.up({ button: 'right' });
  await expect(layer).toHaveClass(/is-erasing/);
  await expect(ink).toHaveCount(1);
  expect(await ink.evaluate(path => (path as SVGPathElement).getTotalLength())).toBeGreaterThan(50);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await tile.getByRole('button', { name: '淡出', exact: true }).click();
  const fading = layer.locator('g.is-fading');
  await expect(fading).toHaveCount(1);
  await expect(stop.locator('svg')).toHaveClass(/eraser/);
  await fading.evaluate(group => {
    const animation = group.getAnimations()[0]!;
    animation.pause();
    animation.currentTime = animation.effect!.getTiming().delay! + 500;
  });
  await expect(fading).toHaveCSS('opacity', '0.5');
  await tile.screenshot({ path: testInfo.outputPath('brush-mid-fade.png') });
  await restore.click();
  await expect(fading).toHaveCount(0);
  await expect(ink.locator('..')).toHaveCSS('opacity', '1');
  await expect(layer).toHaveClass(/is-erasing/);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await tile.screenshot({ path: testInfo.outputPath('brush-eraser-selected.png') });
  await page.mouse.click(x + step, y);
  await expect(ink).toHaveCount(0);
  await switchPen.click();
  await expect(stop.locator('svg')).toHaveClass(/pencil/);
  await undoButton.click();
  await expect(ink).toHaveCount(1);
  await undo();
  await expect(ink).toHaveCount(0);
  await expect(undoButton).toBeDisabled();
  await expect(layer).not.toHaveClass(/is-erasing/);

  const draw = async (row: number, pause = false) => {
    await page.mouse.move(x, row);
    await page.mouse.down();
    if (pause) {
      // 先移动再停笔。六秒过期前应有两次刷新机会，允许其中一次预览丢包。
      await page.waitForTimeout(100);
      await page.mouse.move(x + step, row, { steps: 5 });
      const path = await ink.first().getAttribute('d');
      const previewCount = () => page.evaluate(() => {
        const rtc = (window as unknown as { __viewingTest: {
          annotationPackets(): Array<{ message: { type: string; phase: string } }>;
        } }).__viewingTest;
        return rtc.annotationPackets().filter(({ message }) => message.type === 'stroke' && message.phase === 'preview').length;
      });
      const before = await previewCount();
      await page.waitForTimeout(5_000);
      expect(await previewCount() - before).toBeGreaterThanOrEqual(2);
      await page.waitForTimeout(1_400);
      await expect(ink).toHaveCount(1);
      await expect(ink.first()).toHaveAttribute('d', path!);
    }
    await page.mouse.move(x + 2 * step, row, { steps: 10 });
    await page.mouse.up();
  };
  await draw(y, true);
  await draw(y + step);
  await expect(ink).toHaveCount(2);
  await expect(ink.first()).toHaveCSS('filter', 'none');
  await undo();
  await expect(ink).toHaveCount(1);
  await undoButton.click();
  await expect(ink).toHaveCount(0);
  await draw(y);
  await draw(y + step);
  await eraser.click();
  await page.mouse.move(x + step, y);
  await expect(layer.locator('.is-erase-target')).toHaveCount(1);
  await tile.screenshot({ path: testInfo.outputPath('brush-erase-target.png') });
  await switchPen.click();
  await draw(y);
  await eraser.click();
  await page.mouse.move(x + step, y);
  await expect(layer.locator('.is-erase-target')).toHaveCount(2);
  await page.mouse.click(x + step, y);
  await expect(ink).toHaveCount(1);
  await undoButton.click();
  await expect(ink).toHaveCount(3);
  await undo();
  await expect(ink).toHaveCount(2);
  await switchPen.click();
  await page.mouse.move(x + step, y - 12);
  await page.mouse.down({ button: 'right' });
  await page.mouse.move(x + step, y + step + 12, { steps: 12 });
  await page.mouse.up({ button: 'right' });
  await expect(ink).toHaveCount(0);
  await undo();
  await expect(ink).toHaveCount(2);

  await tile.getByRole('button', { name: '清屏', exact: true }).click();
  await expect(ink).toHaveCount(0);
  await undoButton.click();
  await expect(ink).toHaveCount(2);
  await tile.screenshot({ path: testInfo.outputPath('brush-after-undo.png') });
  await undoButton.click();
  await expect(ink).toHaveCount(1);
  await draw(y + step);

  const longY = y + step * 2;
  await page.mouse.move(x, longY);
  await page.mouse.down();
  for (let segment = 0; segment < 10; segment++) {
    await page.mouse.move(x + (segment % 2 === 0 ? step * 3 : 0), longY + segment * 4, { steps: 12 });
  }
  await page.mouse.up();
  await expect.poll(() => ink.count()).toBeGreaterThan(3);
  await undo();
  await expect(ink).toHaveCount(2);
});

test('共享画笔受当前画面授权，在聚焦和远控保留相同画笔并释放键鼠', { tag: '@annotation-colors' }, async ({ page }, testInfo) => {
  type TestRtc = { grant(id: string): void; control(id: string): void; permitAnnotation(id: string, allowed: boolean): void;
    relayFirstAnnotation(owner: string, author: string, phase: 'preview' | 'complete', tip?: [number, number]): void;
    paint(width: number, height: number, color: string): void;
    inputEvents(): Array<{ kind: string; key: string }>;
    annotationPackets(): Array<{ message: { type: string; id: string; points: number[][]; color: string; width: number; mode: string; phase: string };
      options: { reliable: boolean; destinationIdentities: string[] } }>; };
  await sharing(page, ['user-viewing-user']);
  const shareOptions = page.getByRole('button', { name: '共享选项' });
  await shareOptions.click();
  await expect(page.getByRole('checkbox', { name: '允许画面标记' })).toHaveCount(0);
  await shareOptions.click();
  await sharing(page, ['A']);
  await page.evaluate(() => {
    const rtc = (window as unknown as { __viewingTest: TestRtc }).__viewingTest;
    rtc.paint(320, 180, '#304554');
    rtc.control('A');
  });
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
  await page.locator('.viewing-tile').hover();
  const focusPen = page.getByRole('button', { name: '开启画笔', exact: true });
  const colorPicker = page.getByRole('button', { name: '画笔颜色', exact: true });
  await expect(focusPen).toHaveCount(0);
  await expect(colorPicker).toHaveCount(0);
  await page.evaluate(() => (window as unknown as { __viewingTest: TestRtc }).__viewingTest.permitAnnotation('A', true));
  await expect(focusPen).toHaveAttribute('aria-pressed', 'false');
  await expect(colorPicker).toHaveCount(0);
  await focusPen.click();
  await expect(page.locator('.viewing-tile')).toHaveClass(/is-annotating/);
  await colorPicker.click();
  const palette = page.getByRole('group', { name: '画笔粗细和颜色' });
  const width = palette.getByRole('slider', { name: '画笔粗细' });
  const avatarColor = palette.getByRole('button', { name: '头像色' });
  const focusStrip = palette.getByRole('slider', { name: '画笔色带' });
  const custom = palette.getByRole('button', { name: '自定义颜色' });
  const ink = colorPicker.locator('.annotation-brush-ink');
  const avatarPreview = await avatarColor.locator('.annotation-brush-dot').evaluate(element => getComputedStyle(element).backgroundColor);
  await expect(ink).toHaveCSS('background-color', avatarPreview);
  await expect(avatarColor).toHaveAttribute('aria-pressed', 'true');
  await expect(width).toHaveAttribute('aria-valuetext', '5 像素');
  await width.press('ArrowRight');
  await expect(width).toHaveAttribute('aria-valuetext', '8 像素');
  await expect(focusStrip).toBeHidden();
  await expect(palette).toBeInViewport({ ratio: 1 });
  await expect(palette.locator('.annotation-brush-width-ring')).toHaveCSS('border-top-width', '2px');
  await expect(palette.locator('.annotation-brush-width-ring')).toHaveCSS('width', '22px');
  await expect(avatarColor.locator('.annotation-brush-dot')).toHaveCSS('outline-width', '2px');
  await expect(avatarColor.locator('.annotation-brush-dot')).toHaveCSS('outline-offset', '1px');
  const railColor = await palette.locator('.annotation-brush-width').evaluate(el => getComputedStyle(el, '::before').backgroundColor);
  await expect(palette.locator('.annotation-brush-width-ring')).toHaveCSS('border-top-color', railColor);
  await expect(avatarColor.locator('.annotation-brush-dot')).toHaveCSS('outline-color', railColor);
  const { dots, left, right } = await palette.evaluate(element => {
    const bounds = (selector: string) => [...element.querySelectorAll(selector)].map(node => node.getBoundingClientRect());
    const swatches = bounds('.annotation-presets .annotation-brush-dot');
    return {
      dots: bounds('.annotation-brush-width-dot').map(({ x, width, top, height }) => ({ x, width, y: top + height / 2 })),
      left: swatches[0]!.left,
      right: swatches.at(-1)!.right,
    };
  });
  expect(Math.abs(dots[0]!.x - left)).toBeLessThan(1);
  expect(Math.abs(dots[3]!.x + dots[3]!.width - right)).toBeLessThan(1);
  for (const index of [1, 2]) {
    const { x, width: diameter } = dots[index]!;
    expect(Math.abs(x + diameter / 2 - (left + (right - left) * index / 3))).toBeLessThan(1);
  }
  for (const index of [0, 3, 1, 2]) {
    const { x, y, width: diameter } = dots[index]!;
    await page.mouse.click(x + diameter / 2, y);
    await expect(width).toHaveAttribute('aria-valuetext', `${diameter} 像素`);
  }
  await width.press('ArrowRight');
  await width.press('ArrowLeft');
  await page.locator('.call-viewing-panel').screenshot({ animations: 'disabled', path: testInfo.outputPath('focused-annotation-colors.png') });
  await palette.screenshot({ animations: 'disabled', path: testInfo.outputPath('brush-picker-detail.png') });

  await custom.click();
  await focusStrip.click({ trial: true });
  const focusStripBounds = await focusStrip.boundingBox();
  if (!focusStripBounds) throw new Error('聚焦画面未显示画笔色带');
  const stripY = focusStripBounds.y + focusStripBounds.height / 2;
  await page.mouse.move(focusStripBounds.x + focusStripBounds.width / 2, stripY);
  await page.mouse.down();
  await page.mouse.move(focusStripBounds.x + focusStripBounds.width * .8, stripY, { steps: 10 });
  await expect(avatarColor).toHaveAttribute('aria-pressed', 'false');
  await expect(ink).not.toHaveCSS('background-color', avatarPreview);
  expect(await page.evaluate(() => localStorage.getItem('lycansync.annotation-color'))).toBeNull();
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('lycansync.annotation-color'))).toMatch(/^#[0-9a-f]{6}$/);
  await expect(palette).toBeVisible();
  await palette.screenshot({ animations: 'disabled', path: testInfo.outputPath('brush-picker-custom-color.png') });
  await palette.getByRole('button', { name: '蓝色' }).click();
  await expect(ink).toHaveCSS('background-color', 'rgb(119, 188, 255)');
  await focusStrip.press('Escape');
  await expect(palette).toHaveCount(0);
  await expect(page.locator('.viewing-tile')).toHaveClass(/is-annotating/);
  await page.keyboard.press('Escape');
  await expect(page.locator('.viewing-tile')).not.toHaveClass(/is-annotating/);

  const popup = page.waitForEvent('popup');
  await page.evaluate(() => (window as unknown as { __viewingTest: TestRtc }).__viewingTest.grant('A'));
  const controller = await popup;
  await expect(controller.locator('video.is-video-ready')).toBeVisible();
  await controller.locator('.participant-media').click();
  await controller.keyboard.down('b');
  const inputs = () => page.evaluate(() => (window as unknown as { __viewingTest: TestRtc }).__viewingTest.inputEvents());
  await expect.poll(inputs).toContainEqual({ kind: 'keyDown', key: 'letterB' });
  await controller.getByRole('button', { name: '画笔', exact: true }).click();
  await expect.poll(inputs).toContainEqual({ kind: 'keyUp', key: 'letterB' });
  await expect(controller.getByText('画笔模式 · Esc 返回键鼠', { exact: true })).toBeVisible();
  const remoteColor = controller.getByRole('button', { name: '画笔颜色', exact: true });
  await expect(remoteColor.locator('.annotation-brush-ink')).toHaveCSS('background-color', 'rgb(119, 188, 255)');
  await controller.getByRole('button', { name: '保留', exact: true }).click();
  const remotePen = controller.getByRole('button', { name: '画笔', exact: true });
  await controller.getByRole('button', { name: '橡皮', exact: true }).click();
  await expect(remotePen.locator('svg')).toHaveClass(/eraser/);
  const initialSize = await controller.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  await controller.setViewportSize({ width: 320, height: 480 });
  const remoteBar = controller.locator('.viewer-toolbar');
  await remoteBar.screenshot({ path: testInfo.outputPath('brush-remote-small.png') });
  await expect(remotePen).toBeInViewport({ ratio: 1 });
  await expect(remoteBar.getByRole('button', { name: '鼠标' })).toBeInViewport({ ratio: 1 });
  await controller.setViewportSize(initialSize);
  await controller.getByRole('button', { name: '切换画笔' }).click();
  await expect(remotePen.locator('svg')).toHaveClass(/pencil/);
  await remoteColor.click();
  const remotePalette = controller.getByRole('group', { name: '画笔粗细和颜色' });
  const remoteWidth = remotePalette.getByRole('slider', { name: '画笔粗细' });
  await expect(remoteWidth).toHaveAttribute('aria-valuetext', '8 像素');
  await expect(remotePalette).toBeInViewport({ ratio: 1 });
  await controller.screenshot({ animations: 'disabled', path: testInfo.outputPath('remote-control-annotation-colors.png') });
  await remoteColor.click();

  const canvas = controller.locator('.screen-annotation-layer.is-drawing');
  const bounds = await canvas.boundingBox();
  if (!bounds) throw new Error('画笔未覆盖共享画面');
  const from = { x: bounds.x + bounds.width * .39, y: bounds.y + bounds.height * .42 };
  await controller.mouse.move(from.x, from.y);
  await expect(canvas.locator('.screen-annotation-hover-tip')).toBeVisible();
  await controller.mouse.wheel(0, -100);
  const scaledWidth = 12 * Math.max(bounds.width, bounds.height) / 1920;
  await expect.poll(async () => (await canvas.locator('.screen-annotation-hover-tip').boundingBox())?.width).toBeCloseTo(scaledWidth, 1);
  await remoteColor.click();
  await expect(remoteWidth).toHaveAttribute('aria-valuetext', '12 像素');
  await remoteColor.click();
  const beforeDrawing = (await inputs()).length;
  const drawAt = async (y: number) => {
    await controller.mouse.move(from.x, y);
    await controller.mouse.down();
    await expect(canvas.locator('.screen-annotation-caption')).toHaveCount(0);
    await controller.mouse.move(from.x + 58, y - 25, { steps: 8 });
    await controller.mouse.move(from.x + 96, y + 14, { steps: 8 });
    await controller.mouse.up();
  };
  await drawAt(from.y);
  await expect(canvas.locator('.screen-annotation-caption')).toHaveCount(0);
  const inkPaths = canvas.locator('.screen-annotation-ink[stroke="#77bcff"]');
  await expect(inkPaths).toHaveCount(1);
  expect(Number(await inkPaths.first().getAttribute('stroke-width'))).toBeCloseTo(scaledWidth, 1);
  const publishedPath = await inkPaths.first().getAttribute('d');
  expect(publishedPath).toBeTruthy();
  await controller.keyboard.press('c');
  expect((await inputs()).length).toBe(beforeDrawing);
  const readPackets = () => page.evaluate(() => (window as unknown as { __viewingTest: TestRtc }).__viewingTest.annotationPackets());
  await controller.keyboard.press('Control+z');
  expect((await inputs()).length).toBe(beforeDrawing);
  await expect.poll(async () => (await readPackets()).some(({ message, options }) => message.type === 'undo' && options.reliable
    && options.destinationIdentities.join() === 'A')).toBe(true);
  await expect.poll(async () => (await readPackets()).some(({ message, options }) => message.type === 'stroke' && message.phase === 'complete'
    && message.color === '#77bcff' && message.width === 12 && message.mode === 'keep' && options.reliable
    && options.destinationIdentities.join() === 'A')).toBe(true);
  await controller.screenshot({ animations: 'disabled', path: testInfo.outputPath('remote-control-annotation.png') });

  await drawAt(from.y + 70);
  await expect(inkPaths).toHaveCount(2);
  await controller.mouse.move(from.x + 42, from.y - 70);
  await controller.mouse.down({ button: 'right' });
  await controller.mouse.move(from.x + 42, from.y + 27);
  await controller.mouse.up({ button: 'right' });
  await expect(inkPaths).toHaveCount(1);
  await expect.poll(async () => (await readPackets()).some(packet => packet.message.type === 'erase')).toBe(true);
  const clear = controller.getByRole('button', { name: '清屏', exact: true });
  await clear.click();
  await expect(inkPaths).toHaveCount(0);

  const relayTeammate = (phase: 'preview' | 'complete', author = 'B', tip?: [number, number]) => page.evaluate(({ phase, author, tip }) =>
    (window as unknown as { __viewingTest: TestRtc }).__viewingTest.relayFirstAnnotation('A', author, phase, tip), { phase, author, tip });
  const focusTags = page.locator('.viewing-tile .screen-annotation-anchor');
  const remoteTags = canvas.locator('.screen-annotation-anchor');
  const focusTag = focusTags.filter({ hasText: '成员B' });
  const remoteTag = remoteTags.filter({ hasText: '成员B' });
  const secondTag = remoteTags.filter({ hasText: '成员C' });
  await relayTeammate('preview', 'B', [985, 15]);
  await relayTeammate('preview', 'C', [240, 700]);
  await expect(focusTag).toBeVisible();
  await expect(focusTags).toHaveCount(2);
  await expect(remoteTags).toHaveCount(2);
  await expect(remoteTag).toHaveClass(/is-left/);
  await expect(remoteTag).toHaveClass(/is-below/);
  await expect(secondTag).not.toHaveClass(/is-left|is-below/);
  await relayTeammate('preview', 'B', [500, 500]);
  await expect(remoteTag).toHaveAttribute('style', /top: 50%/);
  await expect(remoteTag).toHaveClass(/is-left/);
  await expect(remoteTag).toHaveClass(/is-below/);
  await relayTeammate('preview', 'B', [15, 985]);
  await expect(remoteTag).not.toHaveClass(/is-left|is-below/);
  await expect(canvas.locator('.screen-annotation-tip:not(.screen-annotation-hover-tip)')).toHaveCount(0);
  await relayTeammate('complete');
  await expect(focusTag).not.toHaveClass(/leave-active/);
  await expect(remoteTag).not.toHaveClass(/leave-active/);
  await controller.locator('.participant-media').screenshot({ animations: 'disabled', path: testInfo.outputPath('teammate-annotation-tag.png') });
  await expect(focusTag).toHaveCount(0);
  await expect(remoteTag).toHaveCount(0);
  await expect(secondTag).toBeVisible();
  await relayTeammate('complete', 'C', [240, 700]);
  await expect(remoteTags).toHaveCount(0);
  await expect(canvas.locator('.screen-annotation-ink')).toHaveCount(2);
  const teammateInk = page.locator('.viewing-tile .screen-annotation-ink[stroke="#77bcff"]');
  await expect(teammateInk).toHaveAttribute('d', publishedPath!);
  await expect(teammateInk).toHaveAttribute('stroke', '#77bcff');
  const focusFrame = await teammateInk.evaluate(path => path.closest('svg')!.getBoundingClientRect().toJSON());
  expect(Number(await teammateInk.getAttribute('stroke-width'))).toBeCloseTo(12 * Math.max(focusFrame!.width, focusFrame!.height) / 1920, 1);
  await expect(inkPaths).toHaveAttribute('d', publishedPath!);
  await expect(clear).toBeDisabled();

  await controller.getByRole('button', { name: '鼠标', exact: true }).click();
  await expect(controller.getByRole('button', { name: '鼠标', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(controller.getByRole('button', { name: '退出远程控制', exact: true })).toBeVisible();
  await controller.locator('.participant-media').click();
  await controller.keyboard.press('d');
  await expect.poll(inputs).toContainEqual({ kind: 'keyDown', key: 'letterD' });
  await page.evaluate(() => (window as unknown as { __viewingTest: TestRtc }).__viewingTest.permitAnnotation('A', false));
  await expect(controller.getByRole('group', { name: '远控输入' })).toHaveCount(0);
  await expect(controller.locator('.screen-annotation-layer')).toHaveCount(0);
});

test('成员搜索和设置页退场时立即禁用交互，完成后移除', async ({ page }, testInfo) => {
  await page.addStyleTag({ content: ':root { --motion-surface-duration: 500ms; --motion-layout-duration: 500ms; --motion-expand-duration: 500ms; }' });
  const directory = page.getByRole('complementary', { name: '群组成员', exact: true });
  const heading = directory.locator('.members-header > strong');
  await directory.getByRole('button', { name: '搜索群组成员' }).click();
  await expect(heading).toBeVisible();
  await expect(page.locator('.member-search-enter-active')).toHaveCount(0);
  expect(await heading.evaluate(element => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return Boolean(document.elementFromPoint(x + width / 2, y + height / 2)?.closest('.member-search'));
  })).toBe(true);
  await directory.locator('.members-header').screenshot({ path: testInfo.outputPath('member-search-expanded.png') });
  await directory.getByRole('searchbox').press('Escape');
  const search = page.locator('.member-search-leave-active');
  expect(await search.evaluate(element => ({ inert: (element as HTMLElement).inert,
    pointerEvents: getComputedStyle(element).pointerEvents }))).toEqual({ inert: true, pointerEvents: 'none' });
  await expect(page.locator('.member-search')).toHaveCount(0);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(page.locator('.settings-page-enter-active')).toHaveCount(0);
  await page.getByRole('button', { name: '返回应用', exact: true }).click();
  const settings = page.locator('.settings-page-leave-active');
  expect(await settings.evaluate(element => ({ inert: (element as HTMLElement).inert,
    pointerEvents: getComputedStyle(element).pointerEvents }))).toEqual({ inert: true, pointerEvents: 'none' });
  await expect(page.locator('.settings-view')).toHaveCount(0);
  await expect(page.getByTestId('callbar')).toBeVisible();
  expect(await page.locator('button:disabled, input:disabled').evaluateAll(elements => elements.some(element =>
    ['not-allowed', 'no-drop'].includes(getComputedStyle(element).cursor)))).toBe(false);
});

test('聚焦网格和成员折叠只覆盖聊天，保留历史阅读位置与草稿', async ({ page }, testInfo) => {
  await page.route('**/api/groups/viewing-group-0/messages**', route => route.fulfill({ json: {
    messages: Array.from({ length: 80 }, (_, index) => ({ id: 'history-' + index, senderUserId: user.id,
      senderNickname: user.nickname, type: 'TEXT', content: `历史消息 ${index}，保持阅读位置。`,
      createdAt: new Date(Date.UTC(2026, 9, 10, 0, 0, index)).toISOString(), attachment: null })), hasMore: false,
  } }));
  await page.reload();
  await page.getByRole('button', { name: /^观看测试，/ }).dblclick();
  await expect(page.locator('.callbar-enter-active')).toHaveCount(0);
  const list = page.locator('.message-list');
  await expect(page.locator('[data-message-id]')).toHaveCount(80);
  await list.evaluate(element => element.scrollTo({ top: 500, behavior: 'instant' }));
  await expect.poll(() => list.evaluate(element => element.scrollTop)).toBe(500);
  const input = page.getByRole('textbox', { name: '消息内容' });
  await input.fill('覆盖布局保留草稿');
  const original = await list.elementHandle();
  const before = await list.boundingBox();
  const readingAnchor = page.locator('[data-message-id="history-30"]');
  const anchorBefore = await readingAnchor.boundingBox();
  await sharing(page, ['A', 'B']);
  const unchanged = async () => {
    await expect.poll(async () => (await readingAnchor.boundingBox())!.y).toBeCloseTo(anchorBefore!.y, 0);
    const after = await list.boundingBox();
    expect(Math.abs(after!.y - before!.y)).toBeLessThan(1);
    expect(Math.abs(after!.height - before!.height)).toBeLessThan(1);
    expect(await original!.evaluate(element => element.isConnected)).toBe(true);
    await expect(input).toHaveValue('覆盖布局保留草稿');
  };
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
  await expect(page.locator('.voice-panel')).toHaveClass(/is-viewing/);
  await unchanged();
  const stage = page.locator('.viewing-stage');
  const viewingHeight = await stage.evaluate(el => (el as HTMLElement).style.height);
  for (let attempt = 0; attempt < 2; attempt++) {
    await page.getByRole('button', { name: '设置', exact: true }).click();
    const settings = page.getByRole('main', { name: '设置', exact: true });
    await expect(settings).toHaveCSS('clip-path', 'inset(0px)');
    await expect(page.locator('.app-content')).toHaveCSS('visibility', 'hidden');
    expect(await list.evaluate(element => element.getBoundingClientRect().height)).toBeCloseTo(before!.height, 0);
    expect((await readingAnchor.boundingBox())!.y).toBeCloseTo(anchorBefore!.y, 0);
    await page.getByRole('button', { name: '返回应用', exact: true }).click();
    await unchanged();
    await expect(stage).toHaveCSS('height', viewingHeight);
  }
  await page.locator('.viewing-tile:not(.view-tile-leave-active) .viewing-surface').hover();
  await page.getByRole('button', { name: '收起成员', exact: true }).click();
  await unchanged();
  await page.locator('.viewing-tile:not(.view-tile-leave-active) .viewing-surface').hover();
  await page.getByRole('button', { name: '查看全部共享画面', exact: true }).click();
  await unchanged();
  await page.getByRole('button', { name: '聚焦成员B', exact: true }).click();
  await page.locator('.viewing-tile:not(.view-tile-leave-active) .viewing-surface').hover();
  await page.getByRole('button', { name: '退出观看', exact: true }).click();
  await unchanged();
  const firstMessage = page.locator('[data-message-id="history-0"]');
  for (const focused of [false, true]) {
    if (focused) {
      await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
    }
    await list.evaluate(element => element.scrollTo({ top: 0, behavior: 'instant' }));
    await expect.poll(async () => {
      // 展开期间会补偿阅读位置，持续尝试触顶直到布局稳定后仍能看到最早消息。
      await list.evaluate(element => element.scrollTo({ top: 0, behavior: 'instant' }));
      const first = await firstMessage.boundingBox();
      const overlay = await page.locator('.voice-panel').boundingBox();
      return first!.y >= overlay!.y + overlay!.height;
    }).toBe(true);
    await expect(firstMessage).toBeInViewport();
    await expect.poll(() => list.evaluate(element => {
      const top = element.getBoundingClientRect().top;
      const overlayBottom = document.querySelector('.voice-panel')!.getBoundingClientRect().bottom;
      const trackStart = top + Number.parseFloat(getComputedStyle(element, '::-webkit-scrollbar-track').marginTop);
      return Math.abs(trackStart - Math.max(top, overlayBottom) - 8);
    })).toBeLessThan(1);
    if (!focused) {
      const bounds = (await list.boundingBox())!;
      const overlay = (await page.locator('.voice-panel').boundingBox())!;
      const thumbTop = overlay.y + overlay.height + 16;
      await page.mouse.move(bounds.x + bounds.width - 3, thumbTop);
      await page.screenshot({ path: testInfo.outputPath('chat-scrollbar.png') });
      await page.mouse.down();
      await page.mouse.move(bounds.x + bounds.width - 3, thumbTop + 80, { steps: 8 });
      await page.mouse.up();
      await expect.poll(() => list.evaluate(element => element.scrollTop)).toBeGreaterThan(80);
    }
  }
  await page.waitForFunction(() => !document.querySelector('.voice-panel')?.getAnimations({ subtree: true })
    .some(animation => animation.playState === 'running' && animation.effect?.getTiming().iterations !== Infinity));
  await list.evaluate(element => { element.scrollTop = 25; });
  const readingStart = await firstMessage.evaluate(element => element.getBoundingClientRect().top);
  const handle = (await page.locator('.viewing-fold').boundingBox())!;
  const x = handle.x + handle.width / 2, y = handle.y + handle.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y - 90, { steps: 5 });
  await expect.poll(() => list.evaluate(element => element.scrollTop)).toBe(0);
  await page.mouse.move(x, y, { steps: 5 });
  await page.mouse.up();
  await expect.poll(() => list.evaluate(element => element.scrollTop)).toBe(25);
  await expect.poll(() => firstMessage.evaluate(element => element.getBoundingClientRect().top)).toBeCloseTo(readingStart, 0);
});

test('入退语音在历史顶部、中部和底部都保持消息与输入框的相对位置', async ({ page }) => {
  await page.route('**/api/groups/viewing-group-0/messages**', route => route.fulfill({ json: {
    messages: Array.from({ length: 80 }, (_, index) => ({ id: 'history-' + index, senderUserId: user.id,
      senderNickname: user.nickname, type: 'TEXT', content: `历史消息 ${index}，随输入框移动。`,
      createdAt: new Date(Date.UTC(2026, 9, 10, 0, 0, index)).toISOString(), attachment: null })), hasMore: false,
  } }));
  await page.reload();
  await expect(page.locator('[data-message-id]')).toHaveCount(80);
  const list = page.locator('.message-list');
  const anchor = page.locator('[data-message-id="history-30"]');
  const composer = page.locator('.composer');
  const input = page.getByRole('textbox', { name: '消息内容' });
  await input.fill('进入语音不丢阅读位置');
  const original = await input.elementHandle();
  for (const position of [0, 800, Number.MAX_SAFE_INTEGER]) {
    await list.evaluate(async (element, top) => {
      element.scrollTo({ top: element.scrollHeight, behavior: 'instant' });
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      element.scrollTo({ top, behavior: 'instant' });
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    }, position);
    const before = (await anchor.boundingBox())!.y - (await composer.boundingBox())!.y;
    const composerBefore = (await composer.boundingBox())!.y;
    await page.getByRole('button', { name: /^观看测试，/ }).dblclick();
    await expect(page.getByTestId('participant-card')).toHaveCount(9);
    await expect(page.locator('.callbar-enter-active')).toHaveCount(0);
    await expect.poll(async () => Math.abs((await anchor.boundingBox())!.y
      - (await composer.boundingBox())!.y - before)).toBeLessThan(2);
    expect((await composer.boundingBox())!.y).toBeLessThan(composerBefore - 20);
    await expect(page.locator('.chat-jump')).toHaveCount(0);
    await page.getByRole('button', { name: '离开语音', exact: true }).click();
    await expect(page.getByTestId('callbar')).toHaveCount(0);
    await expect(page.locator('.voice-panel')).toHaveCount(0);
    await expect.poll(async () => Math.abs((await anchor.boundingBox())!.y
      - (await composer.boundingBox())!.y - before)).toBeLessThan(2);
    await expect(input).toHaveValue('进入语音不丢阅读位置');
    expect(await original!.evaluate(element => element.isConnected)).toBe(true);
  }
});

test('从普通最大高度继续拖动，回拉或取消保留布局，越过底线松手才占满', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await sharing(page, ['A']);
  await page.getByRole('button', { name: '观看成员A的共享画面' }).click();
  await page.getByRole('button', { name: '放大聚焦画面' }).click();
  const panel = page.locator('.call-viewing-panel');
  const handle = page.locator('.viewing-fold');
  const above = await handle.boundingBox();
  const x = above!.x + above!.width / 2, y = above!.y + above!.height / 2;
  const drag = async () => {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + 115, { steps: 5 });
    await expect(panel).not.toHaveClass(/is-expanded/);
  };
  await drag();
  await page.mouse.move(x, y + 35);
  await page.mouse.up();
  await expect(panel).not.toHaveClass(/is-expanded/);
  await drag();
  await handle.dispatchEvent('pointercancel');
  await page.mouse.up();
  await expect(panel).not.toHaveClass(/is-expanded/);
  await drag();
  await page.mouse.up();
  await expect(panel).toHaveClass(/is-expanded/);
  await page.getByRole('button', { name: '恢复观看布局' }).click();
  await expect(handle).toBeVisible();
});

for (const layout of ['聚焦', '网格']) {
  test(`短手柄在${layout}中跟手调高、即时吸附并保留成员卡片`, async ({ page }, testInfo) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.setViewportSize({ width: 1280, height: 900 });
    await sharing(page, ['A', 'B']);
    const memberEdge = await page.locator('.viewing-members-panel').evaluate(el =>
      el.closest('.group-main')!.querySelector('.group-conversation')!.getBoundingClientRect().top + el.getBoundingClientRect().height);
    await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
    if (layout === '网格') await page.getByRole('button', { name: '查看全部共享画面' }).click();
    const handle = page.locator('.viewing-fold');
    const cards = page.locator('.viewing-members-panel');
    const height = () => page.locator('.viewing-stage').evaluate(el => el.getBoundingClientRect().height);
    const settled = () => page.waitForFunction(() => !document.querySelector('.voice-panel')?.getAnimations({ subtree: true })
      .some(a => a.playState === 'running' && a.effect?.getTiming().iterations !== Infinity));
    async function grab() {
      const bounds = (await handle.boundingBox())!;
      const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      return (dy: number) => page.mouse.move(x, y + dy);
    }
    const memberBackground = await page.locator('.voice-panel > .call-viewing-panel').evaluate(el => getComputedStyle(el).backgroundColor);
    const stripBackground = () => page.locator('.viewing-fold-strip').evaluate(el => getComputedStyle(el).backgroundColor);
    await expect.poll(stripBackground).toBe(memberBackground);
    await handle.hover();
    await expect(handle).toHaveCSS('position', 'absolute');
    await expect(handle).toHaveCSS('width', '120px');
    await expect(handle).toHaveCSS('cursor', 'pointer');
    await expect(handle).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    expect(await handle.evaluate(el => {
      const rect = el.getBoundingClientRect();
      const y = rect.top + rect.height / 2;
      return Math.abs(rect.bottom - el.parentElement!.getBoundingClientRect().bottom) < 1
        && [rect.left + 4, rect.right - 4].every(x => document.elementFromPoint(x, y) === el)
        && [rect.left - 4, rect.right + 4].every(x => !document.elementFromPoint(x, y)?.closest('.voice-panel'));
    })).toBe(true);
    await expect(handle.locator('path')).toHaveCSS('stroke-width', '2px');
    await settled();
    const initial = await height();
    let pull = await grab();
    await pull(-70);
    await expect.poll(height).toBeCloseTo(initial - 70, 0);
    await page.mouse.up();
    pull = await grab();
    // 先吸附到普通最大高度。超出底线 96px 松手由占满窗口用例覆盖。
    let maximum = await height();
    for (let dy = 20; dy <= 480; dy += 20) {
      const before = maximum;
      await pull(dy);
      maximum = await height();
      if (maximum === before) break;
    }
    await page.mouse.up();
    pull = await grab();
    await pull(-120);
    await page.mouse.up();
    await expect.poll(height).toBeCloseTo(maximum - 120, 0);
    pull = await grab();
    await pull(100);
    await expect.poll(height).toBe(maximum);
    const anchor = (await handle.boundingBox())!.y - 120;
    for (const dy of [170, 55, 104, 165, 45, 106, 40]) {
      await pull(dy);
      if (dy < 80) {
        expect(Math.abs((await handle.boundingBox())!.y - (anchor + dy))).toBeLessThanOrEqual(1);
        expect(await height()).toBeCloseTo(maximum - 120 + dy, 0);
      } else {
        expect(await height()).toBeCloseTo(maximum, 0);
      }
    }
    await page.mouse.up();
    const released = (await handle.boundingBox())!.y;
    await settled();
    expect((await handle.boundingBox())!.y).toBeCloseTo(released, 0);

    const beforeMin = (await handle.boundingBox())!.y;
    pull = await grab();
    for (const dy of [0, -30, 36, 0, -35, 42, 0]) {
      await pull(memberEdge + dy - beforeMin);
      if (dy <= 0) {
        if (layout === '网格') {
          await expect(page.locator('.viewing-stage')).toHaveCSS('opacity', '0');
          await expect(page.locator('.viewing-stage video').first()).toBeAttached();
        } else expect(await height()).toBe(0);
        expect(Math.abs((await handle.boundingBox())!.y - memberEdge)).toBeLessThanOrEqual(1);
      } else {
        expect(await height()).toBeGreaterThan(0);
        expect(Math.abs((await handle.boundingBox())!.y - memberEdge - dy)).toBeLessThanOrEqual(1);
      }
    }
    await expect(cards).toBeVisible();
    await page.mouse.up();
    await expect(handle).toHaveAttribute('aria-expanded', 'true');
    if (layout === '聚焦') {
      const bounds = (await handle.boundingBox())!;
      await page.screenshot({ path: testInfo.outputPath('member-handle.png'),
        clip: { x: Math.floor(bounds.x - 90), y: Math.floor(bounds.y - 28), width: 240, height: 64 } });
    }
    pull = await grab();
    await pull(-36);
    await page.mouse.up();
    await expect(cards).toBeHidden();
    const groupBackground = await page.locator('.group-main').evaluate(el => getComputedStyle(el).backgroundColor);
    await expect.poll(stripBackground).toBe(groupBackground);
    await expect(page.locator('.group-header')).toHaveCSS('border-bottom-color', 'rgba(0, 0, 0, 0)');
    expect(await handle.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return [-12, rect.width + 12].every(dx =>
        !document.elementFromPoint(rect.left + dx, rect.top + rect.height / 2)?.closest('.voice-panel'));
    })).toBe(true);
    await handle.click();
    await expect(cards).toBeVisible();
    await expect.poll(height).toBe(0);
    await settled();
    pull = await grab();
    await pull(36);
    await expect.poll(height).toBeGreaterThan(0);
    await page.mouse.up();
    await expect(page.getByRole('button', { name: layout === '网格' ? '聚焦成员B' : '查看全部共享画面' })).toBeVisible();
    await expect(page.getByTestId('callbar')).toBeVisible();
    if (layout === '聚焦') {
      pull = await grab();
      await pull(38 - await height());
      await page.mouse.up();
      await expect.poll(height).toBe(0);
      await sharing(page, ['B']);
      pull = await grab();
      await pull(180);
      await page.mouse.up();
      await expect(page.locator('.viewing-caption').first()).toContainText('成员B');
      await expect.poll(height).toBeGreaterThan(0);
      await expect(cards).toBeVisible();
    }
  });
}

test('成员条按拖动方向逐级展开，聚焦收起时按住即可看到群标题', async ({ page }) => {
  await sharing(page, ['A', 'B']);
  const cards = page.locator('.viewing-members-panel');
  const handle = page.locator('.viewing-fold');
  async function grab() {
    await handle.click({ trial: true });
    const bounds = (await handle.boundingBox())!;
    const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    return (dy: number) => page.mouse.move(x, y + dy, { steps: 4 });
  }
  for (const dy of [-36, 36, 36]) {
    const pull = await grab();
    await pull(dy);
    await page.mouse.up();
    if (dy < 0) await expect(cards).toBeHidden();
    else await expect(cards).toBeVisible();
  }
  await expect(page.locator('.viewing-caption').first()).toContainText('成员A');
  await page.getByRole('button', { name: '收起成员', exact: true }).click();
  await expect(cards).toBeHidden();
  const header = page.locator('.group-header-region');
  await expect(header).toHaveCSS('visibility', 'hidden');
  const pull = await grab();
  await pull(-680);
  await expect(header).toHaveCSS('opacity', '1');
  await expect(header).toHaveCSS('visibility', 'visible');
  await expect(header).toHaveAttribute('inert', '');
  await expect(page.locator('.viewing-stage video').first()).toBeAttached();
  await pull(0);
  await expect(header).toHaveCSS('opacity', '0');
  await page.mouse.up();
});

test('点击展开和切群保留上次观看高度，手动下拉才吸附最大高度', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await sharing(page, ['A']);
  await page.getByRole('button', { name: '观看成员A的共享画面' }).click();
  await page.getByRole('button', { name: '放大聚焦画面' }).click();
  const handle = page.locator('.viewing-fold');
  const height = () => page.locator('.viewing-stage').evaluate(el => el.getBoundingClientRect().height);
  await handle.click({ trial: true });
  const maximum = await height();
  await handle.press('ArrowUp');
  await expect.poll(height).toBe(maximum - 20);
  await handle.click();
  await expect.poll(height).toBe(0);
  await handle.click();
  await expect.poll(height).toBe(maximum - 20);
  await expect(page.locator('.call-viewing-panel')).not.toHaveClass(/is-expanded/);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.getByRole('button', { name: /^另一群组，/ }).click();
  await page.getByRole('button', { name: /^观看测试，/ }).click();
  await expect.poll(height).toBe(maximum - 20);
  // 切群时观看高度已恢复，外层仍可能在移动。等手柄可命中后再记录鼠标起点。
  await handle.click({ trial: true });
  const bounds = (await handle.boundingBox())!;
  const x = bounds.x + 10, y = bounds.y + bounds.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + 28, { steps: 7 });
  await page.mouse.up();
  await expect.poll(height).toBe(maximum);
});

test('聚焦上拖在成员交接区内松手继续收拢', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await sharing(page, ['A']);
  const handle = page.locator('.viewing-fold');
  await handle.click({ trial: true });
  const memberTop = (await handle.boundingBox())!.y;
  await page.getByRole('button', { name: '观看成员A的共享画面' }).click();
  await page.getByRole('button', { name: '放大聚焦画面' }).click();
  for (const distance of [44, 24, 8]) {
    await handle.click({ trial: true });
    const box = (await handle.boundingBox())!;
    const x = box.x + box.width / 2;
    await page.mouse.move(x, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(x, memberTop + box.height / 2 + distance, { steps: 12 });
    const frames = handle.evaluate(el => new Promise<number[][]>(resolve => {
      const stage = document.querySelector<HTMLElement>('.viewing-stage')!;
      const measure = () => [el.getBoundingClientRect().top, stage.offsetHeight ? Number(getComputedStyle(stage).opacity) : 0];
      const positions = [measure()];
      el.addEventListener('pointerup', () => {
        const start = performance.now();
        function sample() {
          positions.push(measure());
          if (performance.now() - start < 300) requestAnimationFrame(sample);
          else resolve(positions);
        }
        requestAnimationFrame(sample);
      }, { once: true });
      el.setAttribute('data-sampling-release', '');
    }));
    await expect(handle).toHaveAttribute('data-sampling-release', '');
    await page.mouse.up();
    const positions = await frames;
    expect(positions[0][1]).toBeGreaterThan(0);
    expect(positions[0][1]).toBeLessThan(1);
    for (let i = 1; i < positions.length; i++) {
      expect(positions[i][0]).toBeLessThanOrEqual(positions[i - 1][0] + 1);
      expect(positions[i][1]).toBeLessThanOrEqual(positions[i - 1][1]);
    }
    await expect(handle).toHaveAccessibleName('展开共享画面');
    expect(positions.at(-1)![0]).toBeCloseTo(memberTop, 0);
    await handle.evaluate(el => el.removeAttribute('data-sampling-release'));
    await handle.click();
  }
});

test('成员条按拖动收起后松手保持最终位置', async ({ page }) => {
  await sharing(page, ['A']);
  await page.getByRole('button', { name: '观看成员A的共享画面' }).click();
  await page.getByRole('button', { name: '收起成员', exact: true }).click();
  const handle = page.locator('.viewing-fold');
  await handle.hover();
  const box = (await handle.boundingBox())!;
  const x = box.x + box.width / 2;
  await page.mouse.move(x, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(x, 80, { steps: 12 });
  await expect(page.locator('.viewing-stage')).toHaveCSS('opacity', '0');
  const samples = handle.evaluate(el => new Promise<number[][]>(resolve => {
    const elements = [el, ...el.parentElement!.querySelectorAll('.viewing-member-strip .member-card')];
    const measure = () => elements.map(element => element.getBoundingClientRect().top);
    const positions = [measure()];
    el.addEventListener('pointerup', () => {
      const start = performance.now();
      function sample() {
        positions.push(measure());
        if (performance.now() - start < 450) requestAnimationFrame(sample);
        else resolve(positions);
      }
      requestAnimationFrame(sample);
    }, { once: true });
    el.setAttribute('data-sampling-release', '');
  }));
  await expect(handle).toHaveAttribute('data-sampling-release', '');
  await page.mouse.up();
  const positions = await samples;
  expect(positions[0].length).toBeGreaterThan(1);
  for (const [index, top] of positions[0].entries()) {
    expect(Math.max(...positions.map(frame => Math.abs(frame[index] - top)))).toBeLessThanOrEqual(1);
  }
  await expect(page.locator('.viewing-members-panel')).toBeVisible();
});

test('收起手柄后标题、聊天和成员名单与未加入语音时等高', async ({ page }) => {
  const handle = page.locator('.viewing-fold');
  const positions = () => page.evaluate(() => {
    const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
    return [rect('.group-header').bottom, rect('.chat-title').top, rect('.members-directory').top];
  });
  await page.getByRole('button', { name: '离开语音', exact: true }).click();
  await expect(page.locator('.voice-panel')).toHaveCount(0);
  const beforeJoin = await positions();
  await page.getByRole('button', { name: '加入当前群组语音' }).click();
  await handle.press('ArrowUp');
  await expect(handle).toHaveAttribute('aria-expanded', 'false');
  await expect.poll(positions).toEqual(beforeJoin);
  await expect.poll(() => handle.evaluate(el => el.getBoundingClientRect().bottom)).toBe(beforeJoin[0]);
  await handle.click();
  await expect(page.locator('.viewing-members-panel')).toBeVisible();
});

test('聚焦信息栏与下方手柄同步显隐，展开卡片后恢复成员底色', async ({ page }) => {
  await sharing(page, ['A', 'B']);
  await page.evaluate(() => {
    const rtc = (window as unknown as { __viewingTest: { authorizeAnnotationOwner(id: string): void } }).__viewingTest;
    rtc.authorizeAnnotationOwner('A');
  });
  await page.getByRole('button', { name: '观看成员A的共享画面' }).click();
  await page.getByRole('button', { name: '收起成员', exact: true }).click();
  const surface = page.locator('.viewing-surface');
  const actions = page.locator('.viewing-actions');
  const strip = page.locator('.viewing-fold-strip');
  const opacity = () => strip.evaluate(el => getComputedStyle(el, '::before').opacity);
  await surface.hover();
  await expect(actions).toHaveCSS('opacity', '1');
  await expect.poll(opacity).toBe('1');
  await page.mouse.move(2, 2);
  await expect.poll(opacity).toBe('0');
  await expect(actions).toHaveCSS('opacity', '0');
  await page.getByRole('button', { name: '下一个共享画面' }).hover();
  await expect(actions).toHaveCSS('opacity', '1');
  await expect.poll(opacity).toBe('1');
  await surface.hover();
  const height = (await actions.boundingBox())!.height;
  await page.getByRole('button', { name: '开启画笔', exact: true }).click();
  await page.mouse.move(2, 2);
  await expect(actions).toHaveCSS('height', height + 'px');
  // 移出后即使隐藏延迟尚未结束，手柄也不应开始淡出。
  await expect.poll(() => strip.evaluate(el => getComputedStyle(el, '::before').transitionDelay)).toBe('0s');
  await expect.poll(opacity).toBe('1');
  await page.getByRole('button', { name: '退出绘制', exact: true }).click();
  await page.mouse.move(2, 2);
  await expect(actions).toHaveCSS('opacity', '0');
  await expect.poll(opacity).toBe('0');
  await surface.hover();
  await page.getByRole('button', { name: '展开成员', exact: true }).click();
  await expect(strip).not.toHaveClass(/is-under-focus/);
  expect(await strip.evaluate(el => getComputedStyle(el, '::before').content)).toBe('none');
});

test('手柄悬停提示点击方向，拖动可反向，停手恢复横线', async ({ page }) => {
  const handle = page.locator('.viewing-fold');
  const bend = () => handle.locator('path').evaluate((path: SVGPathElement) =>
    path.getPointAtLength(path.getTotalLength() / 2).y - path.getPointAtLength(0).y);
  await handle.hover();
  await expect.poll(bend).toBeCloseTo(-4);
  await handle.click();
  await expect(handle).toHaveAttribute('aria-expanded', 'true');
  await sharing(page, ['A']);
  await handle.hover();
  await expect.poll(bend).toBeCloseTo(4);
  await handle.click();
  await handle.hover();
  await expect.poll(bend).toBeCloseTo(-4);
  await handle.click();
  await handle.hover();
  await expect.poll(bend).toBeCloseTo(4);
  await handle.press('ArrowUp');
  await expect(handle).toHaveAttribute('aria-expanded', 'false');
  await handle.hover();
  await expect.poll(bend).toBeCloseTo(4);
  await handle.click();
  await handle.hover();
  const box = (await handle.boundingBox())!;
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.down();
  await page.mouse.move(x, y + 25);
  await expect(handle).toHaveAttribute('data-direction', 'down');
  await page.mouse.move(x, y + 8);
  await expect(handle).toHaveAttribute('data-direction', 'up');
  await expect.poll(bend).toBeCloseTo(0);
  await page.mouse.move(x, y + 2);
  await page.mouse.up();
  await expect.poll(bend).toBeCloseTo(0);
  await expect(handle).toHaveAttribute('aria-expanded', 'true');
});

test('观看默认高度和拖动上限一致，缩窗保留偏好且不遮住必要操作', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1280, height: 900 });
  await sharing(page, ['A']);
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
  const handle = page.getByRole('button', { name: '收起共享画面' });
  const stageHeight = () => page.locator('.viewing-stage').evaluate(el => el.getBoundingClientRect().height);
  await expect(handle).toBeVisible();
  const initial = await stageHeight();
  await handle.press('ArrowDown');
  expect(await stageHeight()).toBeGreaterThanOrEqual(initial);
  await handle.press('ArrowUp');
  const preferred = await stageHeight();
  for (const height of [560, 900]) {
    await page.setViewportSize({ width: 1280, height });
    await expect(page.getByRole('textbox', { name: '消息内容' })).toBeInViewport();
    await expect(page.getByTestId('callbar')).toBeInViewport();
    await expect(page.getByRole('button', { name: '搜索群组成员' })).toBeInViewport();
    await expect.poll(async () => {
      const voice = await page.getByRole('region', { name: '当前语音成员', exact: true }).boundingBox();
      const composer = await page.locator('.composer').boundingBox();
      return voice!.y + voice!.height <= composer!.y + 1;
    }).toBe(true);
    const panel = await page.getByRole('region', { name: '共享观看区', exact: true }).boundingBox();
    const voice = await page.getByRole('region', { name: '当前语音成员', exact: true }).boundingBox();
    expect(panel!.y + panel!.height).toBeLessThanOrEqual(voice!.y + voice!.height + 1);
  }
  await expect.poll(stageHeight).toBe(preferred);
});

test('群菜单不被标题裁切，控制栏退出时聊天连续复位且保留草稿', async ({ page }) => {
  await page.getByRole('button', { name: '群组菜单', exact: true }).click();
  const menu = page.getByLabel('群组操作', { exact: true });
  await expect(menu).toBeVisible();
  await expect.poll(() => menu.evaluate(element => {
    const target = element.lastElementChild!;
    const bounds = target.getBoundingClientRect();
    return target.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
  })).toBe(true);
  await page.getByRole('button', { name: '群组菜单', exact: true }).press('Escape');
  const input = page.getByRole('textbox', { name: '消息内容' });
  await input.fill('动画不清空草稿');
  const positions = await page.evaluate(async () => {
    const input = document.querySelector<HTMLElement>('.composer')!;
    const positions = [input.getBoundingClientRect().bottom];
    document.querySelector<HTMLButtonElement>('button[aria-label="离开语音"]')!.click();
    const started = performance.now();
    while (performance.now() - started < 300) {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      positions.push(input.getBoundingClientRect().bottom);
    }
    return positions;
  });
  expect(positions.at(-1)! - positions[0]).toBeGreaterThan(20);
  expect(new Set(positions.map(value => Math.round(value))).size).toBeGreaterThan(3);
  await expect(page.getByTestId('callbar')).toHaveCount(0);
  await expect(input).toHaveValue('动画不清空草稿');
});


test('聚焦共享后浏览其他群组仍显示标题，返回通话群组保留聚焦', async ({ page }) => {
  await sharing(page, ['A']);
  await page.getByRole('button', { name: '观看成员A的共享画面', exact: true }).click();
  await expect(page.locator('.group-header-region')).toHaveCSS('visibility', 'hidden');
  await page.getByRole('button', { name: /^另一群组，/ }).click();
  await expect(page.locator('.group-header-region')).toHaveCSS('visibility', 'visible');
  await expect(page.locator('.group-header-region')).toContainText('另一群组');
  await expect(page.locator('.group-header-region')).not.toHaveAttribute('inert');
  await page.getByRole('button', { name: '返回当前通话群组：观看测试', exact: true }).click();
  await expect(page.locator('.group-header-region')).toHaveCSS('visibility', 'hidden');
  await expect(page.locator('.viewing-tile')).toHaveCount(1);
});

test('连续切群时手柄沿底边续接，折叠状态跟随当前通话', async ({ page }, testInfo) => {
  const panel = page.locator('.voice-panel');
  const handle = page.locator('.viewing-fold');
  const first = page.getByRole('button', { name: /^观看测试，/ });
  const second = page.getByRole('button', { name: /^另一群组，/ });
  await expect(handle).toBeVisible();
  await panel.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));

  await second.click();
  const outgoingHeight = await panel.evaluate(element => {
    const animation = element.getAnimations().find(item => item.effect instanceof KeyframeEffect
      && item.effect.getKeyframes().some(frame => frame.height));
    if (!animation) throw new Error('退场高度动画未启动');
    animation.pause();
    animation.currentTime = 40;
    return element.getBoundingClientRect().height;
  });
  expect(outgoingHeight).toBeGreaterThan(16);
  await first.click();
  const current = await panel.evaluate(element => {
    const animation = element.getAnimations().find(item => item.effect instanceof KeyframeEffect
      && item.effect.getKeyframes().some(frame => frame.height));
    if (!animation || !(animation.effect instanceof KeyframeEffect)) throw new Error('续接高度动画未启动');
    animation.pause();
    animation.currentTime = 45;
    const bottom = element.getBoundingClientRect().bottom;
    return { start: parseFloat(String(animation.effect.getKeyframes()[0]?.height)),
      clip: getComputedStyle(element).clipPath, bottom, handleBottom: element.querySelector('.viewing-fold')?.getBoundingClientRect().bottom };
  });
  expect(current.start).toBeCloseTo(outgoingHeight, 0);
  expect(current.handleBottom).toBe(current.bottom);
  expect(current.clip).toBe('inset(0px)');
  await page.screenshot({ path: testInfo.outputPath('voice-panel-mid-switch.png'), clip: {
    x: 0, y: 0, width: 1440, height: Math.ceil(current.bottom + 50),
  } });
  await panel.evaluate(element => element.getAnimations().forEach(animation => animation.play()));

  await handle.press('ArrowUp');
  await expect(handle).toHaveAttribute('aria-expanded', 'false');
  await expect.poll(() => panel.evaluate(element => element.getBoundingClientRect().height)).toBe(0);
  await second.click();
  await first.click();
  await expect(handle).toHaveAttribute('aria-expanded', 'false');
  await expect.poll(() => handle.evaluate(element => element.getBoundingClientRect().bottom))
    .toBe((await page.locator('.group-header').boundingBox())!.y + (await page.locator('.group-header').boundingBox())!.height);
});

test('邀请窗口通过群变更同步加入和离开，保留搜索与位置，不重读候选页', async ({ page }, testInfo) => {
  const group = groups[1]!;
  const newcomer = { userId: 'new', nickname: '成员新', avatar: '', role: 'MEMBER' };
  let members = group.members;
  let candidateReads = 0;
  let notify!: () => void;
  const change = new Promise<void>(resolve => { notify = resolve; });
  await page.route('**/api/groups/viewing-group-1', route => route.fulfill({
    json: { ...group, members, memberCount: members.length },
  }));
  await page.route('**/api/groups/viewing-group-1/presences', route => route.fulfill({
    json: members.map(({ userId }) => ({ userId, status: 'OFFLINE' })),
  }));
  await page.route('**/api/groups/viewing-group-1/presence-changes*', async route => {
    const cursor = new URL(route.request().url()).searchParams.get('version');
    if (cursor === '2') return new Promise<void>(() => {});
    if (cursor === '1') await change;
    const version = cursor ? 2 : 1;
    await route.fulfill({ json: { serverInstanceId: 'test', version, detailVersion: version, changed: true } });
  });
  await page.route('**/api/groups/viewing-group-1/invite-code', route => route.fulfill({ json: { code: 'TEST' } }));
  await page.route('**/api/groups/viewing-group-1/candidates?*', route => {
    candidateReads++;
    return route.fulfill({ json: { hasMore: false, members: [
      ...group.members.slice(2).map(member => ({ ...member, joined: true })), { ...newcomer, joined: false },
    ] } });
  });
  await page.getByRole('button', { name: /^另一群组，/ }).click();
  await page.getByRole('button', { name: '群组菜单' }).click();
  await page.getByRole('button', { name: '管理成员', exact: true }).click();
  const management = page.getByRole('dialog', { name: '管理成员' });
  const roster = management.getByLabel('群成员', { exact: true });
  await expect(roster.locator('.member-picker-row')).toHaveCount(9);
  await management.screenshot({ path: testInfo.outputPath('owner-members.png'), animations: 'disabled' });
  await management.getByRole('searchbox').fill('成员');
  await roster.evaluate(node => { node.scrollTop = 60; });
  await expect.poll(() => roster.evaluate(node => node.scrollTop)).toBe(60);
  await page.getByRole('button', { name: '邀请成员', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '邀请成员' });
  const search = dialog.getByRole('searchbox');
  const list = dialog.locator('.candidates .member-picker-list');
  const newcomerRow = list.locator('.member-picker-row').filter({ hasText: '成员新' });
  const leavingRow = list.locator('.member-picker-row').filter({ hasText: '成员H' });
  await expect(newcomerRow.getByRole('button', { name: '添加' })).toBeEnabled();
  await search.fill('成员');
  await expect.poll(() => candidateReads).toBe(2);
  await expect(leavingRow.getByRole('button', { name: '已加入' })).toBeDisabled();
  const top = await list.evaluate(node => node.scrollTop = node.scrollHeight - node.clientHeight);
  await dialog.screenshot({ path: testInfo.outputPath('invite-before.png'), animations: 'disabled' });
  members = [...group.members.filter(member => member.userId !== 'H'), newcomer];
  notify();
  await expect(newcomerRow.getByRole('button', { name: '已加入' })).toBeDisabled();
  await expect(leavingRow.getByRole('button', { name: '添加' })).toBeEnabled();
  await expect(search).toHaveValue('成员');
  expect(await list.evaluate(node => node.scrollTop)).toBe(top);
  expect(candidateReads).toBe(2);
  await dialog.screenshot({ path: testInfo.outputPath('invite-after.png'), animations: 'disabled' });
  await dialog.getByRole('button', { name: '返回' }).click();
  await expect(management.getByRole('searchbox')).toHaveValue('成员');
  await expect.poll(() => roster.evaluate(node => node.scrollTop)).toBe(60);
  await expect(roster.getByText('成员新', { exact: true })).toBeVisible();
});

test('群资料和邀请窗口在网络读取完成前可操作', async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/groups/viewing-group-0/**', async route => {
    await gate;
    await route.fulfill({ json: { members: [], hasMore: false, code: 'TEST' } });
  });
  await page.route('**/api/groups/viewing-group-0', async route => {
    await gate;
    await route.fulfill({ json: groups[0] });
  });
  try {
    const menu = page.getByRole('button', { name: '群组菜单', exact: true });
    await menu.click();
    await page.getByRole('button', { name: '编辑资料' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await dialog.locator('input:not([type=file])').first().fill('草稿');
    await page.keyboard.press('Escape');
    await menu.click();
    await page.getByRole('button', { name: '管理成员' }).click();
    await page.getByRole('button', { name: '邀请成员' }).click();
    await expect(dialog.getByRole('searchbox', { name: '搜索服务器成员' })).toBeEnabled();
    await expect(dialog.getByRole('button', { name: '复制入群链接', exact: true })).toBeDisabled();
    await dialog.getByRole('button', { name: '返回' }).click();
    await dialog.getByRole('button', { name: '关闭' }).click();
    await expect(dialog).toHaveCount(0);
  } finally { release(); }
});

test('移出成功后自动补读一次，连续失败重开只读资料', async ({ page }, testInfo) => {
  let removals = 0;
  let reads = 0;
  const group = groups[0]!;
  const members = group.members.filter(member => member.userId !== 'D');
  await page.route('**/api/groups/viewing-group-0/members/D', route => {
    expect(route.request().method()).toBe('DELETE');
    removals++;
    return route.fulfill({ status: 204 });
  });
  await page.route('**/api/groups/viewing-group-0', route => {
    if (!removals) return route.fallback();
    if (++reads <= 2) return route.fulfill({ status: 503, json: { detail: '暂时无法读取成员' } });
    return route.fulfill({ json: { ...group, members, memberCount: members.length } });
  });
  await page.getByRole('button', { name: '群组菜单' }).click();
  await page.getByRole('button', { name: '管理成员', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '管理成员' });
  const list = dialog.locator('.member-picker-list');
  const remove = dialog.locator('.member-picker-row').filter({ hasText: '成员D' }).getByRole('button', { name: '移出' });
  await expect(remove).toBeVisible();
  // 直接点击可见行，避免定位器在点击前自行滚动列表。
  await list.evaluate(node => { node.scrollTop = 104; });
  await expect(remove).toBeInViewport({ ratio: 1 });
  const button = (await remove.boundingBox())!;
  await page.mouse.click(button.x + button.width / 2, button.y + button.height / 2);
  await dialog.getByRole('button', { name: '移出成员' }).click();
  const error = dialog.getByText('成员已移出，名单更新失败。请关闭此窗口后重新打开。');
  await expect(error).toBeVisible();
  expect(await list.evaluate(node => node.scrollTop)).toBe(104);
  await expect(dialog.getByText('成员D', { exact: true })).toHaveCount(0);
  await expect(dialog.getByText('成员B', { exact: true })).toBeVisible();
  await dialog.screenshot({ path: testInfo.outputPath('member-removed.png'), animations: 'disabled' });
  await expect(dialog.getByRole('button', { name: '重新读取' })).toHaveCount(0);
  expect(reads).toBe(2);
  await dialog.getByRole('button', { name: '关闭' }).click();
  await page.getByRole('button', { name: '群组菜单' }).click();
  await page.getByRole('button', { name: '管理成员', exact: true }).click();
  await expect(dialog.getByText('成员B', { exact: true })).toBeVisible();
  await expect.poll(() => reads).toBe(3);
  await expect(error).toHaveCount(0);
  expect(removals).toBe(1);
});

test('群资料和邀请窗口之外的成员管理与转让也可在首次读取时操作', async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  // 首次建立在线状态游标会独立复核群资料，本例只计弹窗操作引起的读取。
  let resumePresence!: () => void;
  const presenceGate = new Promise<void>(resolve => { resumePresence = resolve; });
  await page.route('**/api/groups/viewing-group-1/presence-changes*', async route => {
    await presenceGate;
    await route.fallback();
  });
  let reads = 0;
  await page.route('**/api/groups/viewing-group-1', async route => {
    reads++;
    if (reads === 1) {
      await gate;
      return route.fulfill({ status: 503, json: { detail: '暂时无法读取成员' } });
    }
    await route.fulfill({ json: groups[1] });
  });
  try {
    await page.getByRole('button', { name: /^另一群组，/ }).click();
    const menu = page.getByRole('button', { name: '群组菜单' });
    await menu.click();
    await page.getByRole('button', { name: '管理成员', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByPlaceholder('搜索成员')).toBeEnabled();
    await expect(dialog.getByText('没有匹配的成员')).toHaveCount(0);
    await dialog.getByRole('button', { name: '关闭' }).click();
    await menu.click();
    await page.getByRole('button', { name: '群组设置', exact: true }).click();
    await page.getByRole('button', { name: '转让群主', exact: true }).click();
    await dialog.getByPlaceholder('搜索成员').fill('成员A');
    expect(reads).toBe(1);
    release();
    await expect(dialog.getByRole('button', { name: '重新读取' })).toHaveCount(0);
    await expect(dialog.getByPlaceholder('搜索成员')).toHaveValue('成员A');
    await expect(dialog.getByText('成员A', { exact: true })).toBeVisible();
    expect(reads).toBe(2);
  } finally { release(); resumePresence(); }
});
