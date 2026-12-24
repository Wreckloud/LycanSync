import { onScopeDispose, ref, shallowRef, watch } from 'vue';
import { RoomEvent, type Participant, type Room } from 'livekit-client';
import type { VoiceOverlayBridge, VoiceOverlaySettings, VoiceOverlaySnapshot } from './types';

export const DEFAULT_OVERLAY_SETTINGS: VoiceOverlaySettings = { enabled: false, captureExcluded: false, mode: 'all', scale: 100,
  displayId: null, x: 0, y: 0.75 };
const OVERLAY_STORAGE_KEY = 'lycansync.voice-overlay.v1';

type StoredOverlaySettings = Omit<VoiceOverlaySettings, 'captureExcluded'> & { captureExcluded?: boolean };

function validStoredSettings(value: StoredOverlaySettings) {
  return value && typeof value.enabled === 'boolean' && ['all', 'speaking'].includes(value.mode)
    && (value.captureExcluded === undefined || typeof value.captureExcluded === 'boolean')
    && Number.isInteger(value.scale) && value.scale >= 75 && value.scale <= 150
    && (value.displayId === null || Number.isInteger(value.displayId))
    && Number.isFinite(value.x) && value.x >= 0 && value.x <= 1
    && Number.isFinite(value.y) && value.y >= 0 && value.y <= 1;
}

export function useVoiceOverlay(options: {
  legacyUserId: string;
  room: () => Room | null;
  revision: () => number;
  status: () => string;
  microphone: () => boolean;
  listening: () => boolean;
  localSpeaking: () => boolean;
  audible?: (identity: string) => boolean;
  avatar: (identity: string) => string;
  bridge?: VoiceOverlayBridge;
  storage?: Pick<Storage, 'getItem' | 'setItem'>;
}) {
  const bridge = options.bridge;
  const settings = shallowRef<VoiceOverlaySettings>({ ...DEFAULT_OVERLAY_SETTINGS });
  const displays = ref<{ id: number; label: string }[]>([]);
  const error = ref('');
  const busy = ref(false);
  const ready = ref(false);
  const editing = ref(false);
  const updateFailure = '屏幕覆盖状态更新失败，请关闭后重新开启；语音不受影响。';
  let owner: string | undefined;
  let disposed = false;
  let sequence = 0;
  let roomGeneration = 0;
  let lastSnapshot = '';
  let lastPortraits = new Map<string, string>();
  let removeRoomListener: (() => void) | undefined;

  function saveSettings(next: VoiceOverlaySettings) {
    settings.value = next;
    try { (options.storage ?? localStorage).setItem(OVERLAY_STORAGE_KEY, JSON.stringify(next)); }
    catch { error.value = '本次屏幕覆盖设置已生效，但未能保存。'; }
  }

  function readRoom() {
    const rtcStatus = options.status();
    const status: VoiceOverlaySnapshot['status'] = rtcStatus === 'connected' || rtcStatus === 'reconnecting' ? rtcStatus : 'hidden';
    // 入房过程中 SDK 已创建本地成员，但尚未分配身份。
    const room = status === 'hidden' ? null : options.room();
    const members: Participant[] = room
      ? [room.localParticipant, ...[...room.remoteParticipants.values()].filter(member => options.audible?.(member.identity) !== false)] : [];
    const portraits = members.map(({ identity }) => ({ identity, avatar: options.avatar(identity) }));
    return { room, status, members, portraits };
  }

  function publish(source?: ReturnType<typeof readRoom>) {
    if (!bridge || !owner || disposed || !settings.value.enabled) return;
    const { room, status, members, portraits: nextPortraits } = source ?? readRoom();
    const connected = status === 'connected';
    const snapshot: VoiceOverlaySnapshot = {
      sequence: sequence + 1, roomId: room ? String(roomGeneration) : null, status: room ? status : 'hidden',
      members: members.map((member) => {
        const local = member === room?.localParticipant;
        const listening = local ? options.listening() : member.attributes['lycansync.listening'] !== 'false';
        const microphone = listening && (local ? options.microphone() : member.isMicrophoneEnabled);
        return { identity: member.identity, name: member.name || member.identity,
          microphone, listening, speaking: connected && microphone && (local ? options.localSpeaking() : member.isSpeaking) };
      }),
    };
    const portraitsChanged = lastPortraits.size !== nextPortraits.length
      || nextPortraits.some((portrait) => lastPortraits.get(portrait.identity) !== portrait.avatar);
    const signature = JSON.stringify({ ...snapshot, sequence: 0 });
    if (lastSnapshot === signature && !portraitsChanged) return;
    if (portraitsChanged) snapshot.portraits = nextPortraits;
    sequence = snapshot.sequence;
    lastSnapshot = signature;
    if (portraitsChanged) lastPortraits = new Map(nextPortraits.map((portrait) => [portrait.identity, portrait.avatar]));
    const current = () => !disposed && settings.value.enabled && snapshot.sequence === sequence;
    void bridge.update(owner, snapshot).then(() => {
      if (current() && error.value === updateFailure) error.value = '';
    }, () => {
      if (!current()) return;
      lastSnapshot = '';
      lastPortraits.clear();
      error.value = updateFailure;
    });
  }

  watch(options.room, (room) => {
    removeRoomListener?.();
    roomGeneration++;
    lastPortraits.clear();
    // 直接转发 SDK 事件，主窗口后台时不依赖页面的 120ms 显示计时器。
    const onSpeakers = () => { if (options.room() === room) publish(); };
    room?.on(RoomEvent.ActiveSpeakersChanged, onSpeakers);
    removeRoomListener = () => room?.off(RoomEvent.ActiveSpeakersChanged, onSpeakers);
    publish();
  }, { immediate: true, flush: 'sync' });
  watch(() => {
    if (!bridge || !settings.value.enabled) return;
    void options.revision();
    void options.microphone();
    void options.listening();
    void options.localSpeaking();
    return readRoom();
  }, publish, { flush: 'sync' });

  const removeErrorListener = bridge?.onError((message) => { error.value = message; editing.value = false; });
  const removePlacementListener = bridge?.onPlacement((next) => { if (!disposed) saveSettings(next); });
  const removeEditingListener = bridge?.onEditingChange((enabled) => { if (!disposed) editing.value = enabled; });

  async function initialize() {
    if (!bridge) return;
    let saveDeviceSettings = false;
    try {
      const storage = options.storage ?? localStorage;
      const deviceSettings = storage.getItem(OVERLAY_STORAGE_KEY);
      // 只在本机尚无偏好时接续旧设置，此后切换账号也读取同一份。
      const stored = deviceSettings ?? storage.getItem(`${OVERLAY_STORAGE_KEY}.${options.legacyUserId}`);
      if (stored !== null) {
        const parsed = JSON.parse(stored) as StoredOverlaySettings;
        if (!validStoredSettings(parsed)) throw new Error('invalid overlay preference');
        const { enabled, captureExcluded = DEFAULT_OVERLAY_SETTINGS.captureExcluded, mode, scale, displayId, x, y } = parsed;
        settings.value = { enabled, captureExcluded, mode, scale, displayId, x, y };
      }
      saveDeviceSettings = deviceSettings === null;
    } catch { error.value = '无法读取屏幕覆盖设置，暂时保持关闭。'; }
    try {
      const token = await bridge.begin();
      if (disposed) { await bridge.end(token); return; }
      owner = token;
      const applied = await bridge.configure(token, settings.value);
      if (disposed) return;
      if (saveDeviceSettings) saveSettings(applied);
      ready.value = true;
      publish();
      displays.value = await bridge.displays();
    } catch { if (!disposed) error.value = '屏幕覆盖启动失败，语音不受影响。'; }
  }

  async function configure(patch: Partial<VoiceOverlaySettings>) {
    if (!bridge || !owner || disposed || busy.value || !ready.value) return;
    busy.value = true;
    error.value = '';
    try {
      const next = await bridge.configure(owner, { ...settings.value, ...patch });
      if (disposed) return;
      if (!next.enabled) editing.value = false;
      lastSnapshot = '';
      lastPortraits.clear();
      saveSettings(next);
      publish();
    } catch { if (!disposed && !error.value) error.value = '覆盖设置未能应用，请重试。'; }
    finally { busy.value = false; }
  }

  async function edit(enabled: boolean) {
    if (!bridge || !owner || disposed) return;
    try {
      const applied = await bridge.edit(owner, enabled);
      if (!disposed) editing.value = applied;
    } catch { if (!disposed) error.value = '无法切换覆盖编辑模式，请重试。'; }
  }

  async function refreshDisplays() {
    if (!bridge || disposed) return;
    try { displays.value = await bridge.displays(); }
    catch { if (!disposed) error.value = '无法读取显示器，请重新进入本栏目。'; }
  }

  void initialize();
  onScopeDispose(() => {
    disposed = true;
    removeRoomListener?.();
    removeErrorListener?.();
    removePlacementListener?.();
    removeEditingListener?.();
    if (bridge && owner) void bridge.end(owner).catch(() => console.error('屏幕覆盖关闭未确认。'));
  });
  return { settings, displays, error, busy, ready, editing, configure, edit, refreshDisplays };
}
