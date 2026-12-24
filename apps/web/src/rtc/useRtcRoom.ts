import { computed, markRaw, onScopeDispose, ref, shallowRef, watch } from 'vue';
import { createVoiceGroups, type VoiceGroups } from './voiceGroups';
import { useNotice } from '../feedback/useNotice';
import type { ScreenShareOutcome } from '../diagnostics/screenShareFailure';
import {
  AudioPresets, ConnectionState, DisconnectReason, LocalAudioTrack, Room, RoomEvent, Track, TrackEvent,
  type LocalTrack, type Participant, type RemoteParticipant,
  type ParticipantTrackPermission,
} from 'livekit-client';
import { requestRtcToken, TokenRequestError, updateVoiceSession, type VoiceSession } from './tokenApi';
import { activateVoice, disconnectNotice } from './voiceSession';
import { accountIdentity } from './participantIdentity';
import { DEFAULT_AUDIO_PREFERENCES, normalizeAudioVolume, unappliedCaptureProcessing,
  type AudioProcessingSettings } from './audioPreferences';
import { ENTRANCE_SOUND_MAX_BYTES, ENTRANCE_SOUND_TOPIC, isSupportedEntranceSoundType } from './entranceSound';
import { MicrophoneAudioProcessor } from './microphoneAudioProcessor';
import { microphoneTestStopMessage } from './useMicrophoneTest';
import { NativeScreenVideoSession } from './nativeScreenVideo';
import type { ScreenSharePreferences } from '../settings/screenSharePreferences';
import { screenAudioPublication, type ApplicationAudioSource } from './applicationAudio';
import { NativeScreenAudioSession } from './nativeScreenAudio';
import { NativeMicrophoneAudioSession, type MicrophoneStopSource, type NativeMicrophoneSettings } from './nativeMicrophoneAudio';
import { nativeScreenAudioMode, resolveNativeScreenAudioCapability, type NativeScreenAudioMode } from './nativeScreenAudioMode';
import { REMOTE_CONTROL_TOPIC, type RemoteControlInput } from './remoteControl';
import { RemoteControlSession, type RemoteControlShare } from './remoteControlSession';
import { SCREEN_ANNOTATIONS_TOPIC, useScreenAnnotations, type AnnotationOverlayPath } from './screenAnnotations';
import { DEFAULT_CUSTOM_SCREEN_SHARE_QUALITY, DEFAULT_SCREEN_SHARE_QUALITY, recommendedScreenShareQuality, validateCustomScreenShareQuality, screenShareContentHint, screenSharePublishOptions, screenShareQuality, screenShareThumbnailPreset, screenShareVideoPreset, type CustomScreenShareQuality, type ScreenShareQualityId } from './screenShareQuality';
import { syncScreenShareViewing } from './screenShareViewing';
import { startRoomLatency } from './roomLatency';
import type { FileTrafficState } from '../../electron/chat-pacing.mjs';
import { startScreenShareReceiveProtection } from './screenShareReceiveProtection';

type RoomStatus = 'idle' | 'joining' | 'connected' | 'reconnecting';
type MediaSource = Track.Source.Microphone | Track.Source.ScreenShare;
const SCREEN_SHARE_PRESET = screenShareVideoPreset(DEFAULT_SCREEN_SHARE_QUALITY);
// 麦克风沿用 LiveKit 的 high，共享画面、共享声音和伴奏让出发送优先级。
const SCREEN_AUDIO_OPTIONS = { source: Track.Source.ScreenShareAudio, audioPreset: { ...AudioPresets.music, priority: 'medium' } } as const;
const ENTRANCE_SOUND_RECEIVE_TIMEOUT_MS = 8_000;
const PROCESSING_RESTART_NOTICE = '重新开启麦克风后，部分声音处理设置才会生效。';
const PROCESSING_UNSUPPORTED_NOTICE = '这项声音处理设置需要重新开启麦克风后生效。';
const MICROPHONE_STOP_NOTICE = '停止麦克风时发生问题，已禁止发送声音。请重启应用后再开麦。';
const MICROPHONE_STOP_PENDING = '麦克风关闭较慢，已停止发送声音。可稍后手动开麦，若仍失败请重启应用。';

interface RtcRoomEvents {
  fileTraffic?(state: FileTrafficState): void;
  beforeMicrophoneChange?(): Promise<void>;
  participantJoined?(identity: string): void;
  participantLeft?(identity: string): void;
  participantEntrancePending?(identity: string): void;
  participantEntranceFailed?(identity: string): void;
  participantEntranceSound?(identity: string, bytes: Uint8Array): void;
  screenShareStarted?(): void;
  screenShareStopped?(): void;
  screenShareOutcome?(outcome: ScreenShareOutcome): void;
  disconnected?(reason?: DisconnectReason): void;
  selectNativeScreenSource?(
    capabilities: Promise<Record<string, { available: boolean; reason: string }>>,
  ): Promise<NativeScreenSourceSelection | null>;
}

interface NativeScreenSourceSelection { sourceId: string; discoveryId?: string; shareAudio: boolean; quality?: ScreenShareQualityId;
  pictureOnly?: true; customQuality?: CustomScreenShareQuality; captureSettings?: ScreenSharePreferences;
  controllerIdentity?: string; controlTemporary?: boolean }

interface ScreenShareResource {
  captureSessionId: string | null;
  sourceId: string;
  kind: 'monitor' | 'window';
  videoSession: NativeScreenVideoSession;
  videoTrack: LocalTrack;
  liveKitTrackId: string | null;
  remoteShare: RemoteControlShare | null;
  quality: ScreenShareQualityId;
  customQuality: CustomScreenShareQuality;
  captureSettings?: ScreenSharePreferences;
  audioMode: NativeScreenAudioMode;
  audioChanging: boolean;
  audioWanted?: boolean;
  sourceChanging?: boolean;
  stopping: boolean;
  controllerIdentity?: string;
  controlTemporary?: boolean;
}

interface RoomTrackRegistry {
  eligibleTracks: Set<LocalTrack>;
  publishedSids: Map<LocalTrack, string>;
  controllers: Map<LocalTrack, string>;
}

interface RtcRoomOptions {
  inputDeviceId?: string;
  screenShareQuality?: ScreenShareQualityId;
  customScreenShareQuality?: CustomScreenShareQuality;
  allowScreenAnnotations?: () => boolean;
  showDesktopAnnotations?: () => boolean;
  annotationAvatar?: () => string;
  annotationAvatarFor?: (identity: string) => string | undefined;
  inputGain: number;
  processing: AudioProcessingSettings;
  events?: RtcRoomEvents;
}

const SCREEN_SHARE_STOP_NOTICE = '停止屏幕共享时发生问题。请重新选择共享画面，若仍失败可重启应用。';

function captureErrorMessage(error: unknown, source: MediaSource): string {
  const label = source === Track.Source.Microphone ? '麦克风' : '屏幕共享';
  if (error instanceof Error) {
    if (error.message === 'pushToTalkUnsupported') return '按键说话需要 Windows 客户端。请切换为自由发言，再开启麦克风。';
    if (error.name === 'NotAllowedError') return `${label}未获授权或已取消，请允许后重试。`;
    if (error.name === 'NotFoundError') return `未找到可用的${label}设备。`;
    if (error.name === 'NotReadableError') return `无法使用${label}，请检查系统权限或是否被其他程序占用。`;
    const code = error.message.match(/(?:^|: )([a-z][A-Za-z0-9]{0,63})$/)?.[1];
    if (source === Track.Source.Microphone && window.lycanDesktop) {
      if (code === 'microphoneCaptureAlreadyRunning') return '麦克风仍被占用，请稍后再开麦。';
      if (code === 'microphoneCaptureStartTimedOut') return '麦克风启动超时。你仍可收听，想发言时可重新开麦或换一个输入设备。';
      if (code === 'microphoneDeviceUnavailable') return '所选麦克风不可用，请检查设备连接或 Windows 录音权限。';
      if (code === 'microphoneProcessingFailed') return '麦克风声音处理失败，请重新开启麦克风。';
      if (code === 'platformUnsupported') return '当前系统不支持此麦克风采集方式。';
      return '无法使用麦克风，请检查所选设备和 Windows 录音权限。';
    }
    if (source === Track.Source.ScreenShare) {
      if (code === 'nativeVideoStopNotConfirmed' || code === 'obsCaptureStopUnconfirmed') return SCREEN_SHARE_STOP_NOTICE;
      if (code === 'nativeVideoFirstFrameTimeout') return '未能取得共享画面，已停止共享。请重新选择窗口或屏幕。';
      if (code === 'dxgiMonitorUnavailable') return '所选显示器暂不支持无边框共享，请确认显示器连接后重试。';
      if (code === 'dxgiAdapterMismatch') return '无法共享所选屏幕，本次共享已停止。请重新选择屏幕后重试。';
      if (code === 'dxgiCaptureUnsupported') return '当前显示环境无法共享整个屏幕，请选择要共享的窗口。';
      if (code === 'captureBorderUnsupported') return '当前窗口共享设置不可用，请重新选择窗口后重试。';
      if (code === 'captureSettingsUnsupported') return '当前系统不支持所选采集方式或光标设置，请在高级选项中调整后重试。';
      if (code === 'captureBorderAccessDenied') return '未获得窗口共享权限，请检查 Windows 权限后重试。';
      if (code === 'captureAccessCancelled') return '已取消 Windows 授权。可在设置中开启管理员游戏兼容，或选择窗口采集。';
      if (code === 'captureAccessUnavailable' || code === 'captureAccessCaptureFailed') return '管理员游戏采集暂不可用，请在设置中重新开启管理员游戏兼容，或选择窗口采集。';
      if (code === 'sharedTextureTransferTimedOut') return '未能收到共享画面，本次共享已停止。';
      if (code === 'obsWindowBindingUnavailable' || code === 'obsWindowTargetMismatch') {
        return '无法确认所选窗口，已停止共享。请重新选择后重试。';
      }
      if (code && ['sharedTextureGpuWaitFailed', 'sharedTextureReleaseFailed', 'sharedTextureAcquireFailed'].includes(code)) {
        return '显卡处理画面时发生问题，本次共享已停止。';
      }
      if (code && ['obsWindowCaptureStartFailed', 'obsWindowRuntimeUnavailable', 'obsWindowSourceUnavailable'].includes(code)) {
        return '当前方式无法共享这个窗口，请在高级选项中更换共享方式后重试。';
      }
      if (code === 'obsCaptureGameDetectionFailed') return '无法确认所选程序的共享方式，请重新选择窗口后重试。';
      if (code === 'obsGameBindingUnavailable') return '游戏采集组件版本不匹配，请更新客户端后重试。';
      if (code === 'obsGameTargetMismatch') return '未能匹配所选游戏窗口，共享已停止。请重新选择。';
      if (code) {
        console.warn('屏幕共享操作失败', code);
        return '无法共享画面，请重新选择窗口或屏幕后重试。';
      }
    }
  }
  return `${label}失败，请检查设备权限和语音连接。`;
}

function reportNativeAudioCleanupFailure(error: unknown) {
  console.error('原生音频清理未完成', error);
}

/** 编排房间与媒体生命周期；桌面走原生采集，浏览器走 Chromium，不持久化凭证。 */
export function useRtcRoom(options?: RtcRoomOptions) {
  const revision = ref(0);
  const speakerRevision = ref(0);
  const voiceGroups = shallowRef<VoiceGroups | null>(null);
  const activeRoom = shallowRef<Room | null>(null);
  const pendingJoin = shallowRef<AbortController | null>(null);
  let voiceOperation: string | undefined;
  let voiceRevision = 0;
  const pendingMedia = shallowRef(new Set<MediaSource>());
  const pendingBrowserTracks = new Set<LocalTrack>();
  const room = shallowRef<Room | null>(null);
  const playbackContext = shallowRef<AudioContext | null>(null);
  const status = ref<RoomStatus>('idle');
  const joinStage = ref<'microphone' | 'credentials' | 'connecting' | null>(null);
  const participants = shallowRef<Participant[]>([]);
  watch(status, state => {
    if (state === 'joining') options?.events?.fileTraffic?.('start');
    if (state === 'reconnecting') options?.events?.fileTraffic?.('poor');
    if (state === 'idle') options?.events?.fileTraffic?.('off');
  }, { flush: 'sync' });
  watch(() => status.value === 'connected' ? room.value : null, (current, _, onCleanup) => {
    if (current) onCleanup(startRoomLatency(current, options?.events?.fileTraffic));
  }, { flush: 'sync' });
  watch(() => {
    const current = room.value;
    return status.value === 'connected' && current && participants.value.some(participant =>
      participant !== current.localParticipant && participant.getTrackPublication(Track.Source.ScreenShare)?.track)
      ? current : null;
  }, (current, _, onCleanup) => {
    if (current) onCleanup(startScreenShareReceiveProtection(current));
  }, { flush: 'sync' });
  const { notice, noticeEvent } = useNotice();
  const needsAudioPlayback = ref(false);
  const busySources = ref<MediaSource[]>([]);
  const listening = ref(true);
  const microphoneIntent = ref(false);
  const microphoneEnabled = ref(false);
  const microphoneTracks = new Map<LocalTrack, MediaStreamTrack>();
  const microphoneMutes = new WeakMap<LocalTrack, Promise<LocalTrack | void>>();
  let microphoneVersion = 0;
  let microphoneInputDeviceId = options?.inputDeviceId ?? 'default';
  let microphoneDeviceChanging = false;
  let microphonePushToTalk = false;
  let microphoneTask: { room: Room; promise: Promise<void> } | null = null;
  let listeningTask: { room: Room; promise: Promise<void> } | null = null;
  let leaveTask: { room: Room; promise: Promise<void>; disposal?: Promise<void> } | null = null;
  let microphoneCaptureCleanupFailed = false;
  let confirmMicrophoneStop: (() => Promise<boolean>) | undefined;
  const roomsWithMicrophoneCleanupFailure = new WeakSet<Room>();
  const screenShareActive = ref(false);
  const screenShareStarting = ref(false);
  const monitorSharePending = ref(false);
  const screenShareSelectionCancelled = ref(false);
  const remoteAudioSubscriptions = new Map<string, boolean>();
  const tracksByRoom = new WeakMap<Room, RoomTrackRegistry>();
  let microphoneInputGain = normalizeAudioVolume(options?.inputGain ?? DEFAULT_AUDIO_PREFERENCES.inputGain);
  let microphoneProcessing: AudioProcessingSettings = options?.processing
    ? { ...options.processing }
    : {
        echoCancellation: DEFAULT_AUDIO_PREFERENCES.echoCancellation,
        noiseSuppression: DEFAULT_AUDIO_PREFERENCES.noiseSuppression,
        autoGainControl: DEFAULT_AUDIO_PREFERENCES.autoGainControl,
        voiceEnhancement: DEFAULT_AUDIO_PREFERENCES.voiceEnhancement,
      };
  let microphoneProcessor: MicrophoneAudioProcessor | null = null;
  let nativeMicrophoneSession: NativeMicrophoneAudioSession | null = null;
  let screenShareResource: ScreenShareResource | null = null;
  let screenShareIntentVersion = 0;
  const currentScreenShareQuality = ref<ScreenShareQualityId>(options?.screenShareQuality ?? DEFAULT_SCREEN_SHARE_QUALITY);
  const currentCustomScreenShareQuality = ref<CustomScreenShareQuality>({ ...(options?.customScreenShareQuality ?? DEFAULT_CUSTOM_SCREEN_SHARE_QUALITY) });
  const screenShareQualityBusy = ref(false);
  const screenShareSourceBusy = ref(false);
  const currentScreenShareAudioMode = computed(() => {
    void revision.value;
    return screenShareResource?.audioMode ?? 'unavailable';
  });
  const screenShareAudioRestricted = computed(() => {
    void revision.value;
    return Boolean(screenShareResource?.controlTemporary);
  });
  const applicationAudioSource = shallowRef<ApplicationAudioSource | null>(null);
  const applicationAudioBusy = ref(false);
  interface ApplicationAudioPublication {
    room: Room;
    session: NativeScreenAudioSession;
    start: Promise<void>;
    stop?: Promise<void>;
    published?: LocalTrack;
    cancelled: boolean;
  }
  let music: ApplicationAudioPublication | undefined;
  let nativeScreenAudioSession: NativeScreenAudioSession | null = null;
  const canWatch = (owner: string, viewer: string) => voiceGroups.value?.canWatch(owner, viewer) ?? false;
  const remoteControl = new RemoteControlSession({
    canWatch,
    currentRoom: () => activeRoom.value,
    isCurrentRoom: (candidate) => activeRoom.value === candidate && status.value === 'connected',
    currentShare: () => screenShareResource?.remoteShare ?? null,
    desktop: () => window.lycanDesktop,
    suspendController: async (currentRoom, current) => {
      if (!current()) throw new Error('remoteControlCancelled');
      const resume = await suspendShareForControl(currentRoom);
      return () => resume();
    },
    prepareTarget: prepareRemoteControlShare,
    setNotice: (message) => { notice.value = message; },
  });
  const stopNativeRemoteControlListener = window.lycanDesktop?.onNativeRemoteControlStopped?.(target => remoteControl.stopFromDesktop(target));
  onScopeDispose(() => stopNativeRemoteControlListener?.());
  function annotationShare() {
    void revision.value;
    const currentRoom = activeRoom.value;
    if (!options?.allowScreenAnnotations?.() || status.value !== 'connected' || !currentRoom
        || screenShareResource?.stopping || screenShareResource?.sourceChanging) return null;
    const publication = currentRoom.localParticipant.getTrackPublication(Track.Source.ScreenShare);
    const registry = tracksByRoom.get(currentRoom);
    if (!publication?.track || !registry || registry.publishedSids.get(publication.track) !== publication.trackSid) return null;
    return { sid: publication.trackSid, scope: voiceGroups.value?.current?.restricted ? voiceGroups.value.joined : 0,
      onlyViewer: registry.controllers.get(publication.track) };
  }
  const annotations = markRaw(useScreenAnnotations({
    room: () => status.value === 'connected' ? activeRoom.value : null,
    localShare: annotationShare,
    canView: canWatch,
    avatar: options?.annotationAvatar,
    avatarFor: options?.annotationAvatarFor,
  }));
  const stopMonitorVisibility = window.lycanDesktop?.onMonitorAnnotationVisibility?.((sessionId, visible) => {
    const capture = screenShareResource;
    if (capture?.kind === 'monitor' && capture.captureSessionId === sessionId && !capture.stopping) {
      annotations.setMonitorInkVisible(visible);
    }
  });
  onScopeDispose(() => stopMonitorVisibility?.());
  watch(annotationShare, annotations.updateLocalShare, { flush: 'sync' });
  let annotatedCaptureSession: string | undefined;
  watch([annotations.strokes, () => options?.showDesktopAnnotations?.() ?? true], ([strokes, visible]) => {
    const desktop = window.lycanDesktop;
    if (!desktop?.updateScreenAnnotationOverlay) return;
    const capture = screenShareResource;
    const share = visible && capture?.captureSessionId && annotationShare();
    const localIdentity = activeRoom.value?.localParticipant.identity;
    const localStrokes = share ? strokes.filter(stroke => stroke.owner === localIdentity && stroke.sid === share.sid) : [];
    const paths = localStrokes.map((stroke): AnnotationOverlayPath => ({
      id: `${stroke.author}:${stroke.id}:${stroke.part}`, points: stroke.points, color: stroke.color,
      width: stroke.width, fadeAt: stroke.fadeAt, active: stroke.active,
    }));
    const sessionId = paths.length ? capture?.captureSessionId ?? undefined : undefined;
    if (annotatedCaptureSession && annotatedCaptureSession !== sessionId) {
      desktop.updateScreenAnnotationOverlay(annotatedCaptureSession, []);
    }
    annotatedCaptureSession = sessionId;
    if (sessionId) desktop.updateScreenAnnotationOverlay(sessionId, paths);
  }, { flush: 'sync' });

  function sameGroup(identity: string) {
    return voiceGroups.value?.sameGroup(identity) ?? false;
  }

  function applyRemoteAudioSubscription(participant: RemoteParticipant) {
    const same = sameGroup(participant.identity);
    for (const publication of participant.audioTrackPublications.values()) {
      const subscribed = same && (publication.source !== Track.Source.Microphone
        || remoteAudioSubscriptions.get(accountIdentity(participant.identity)) !== false);
      if (publication.isDesired !== subscribed) publication.setSubscribed(subscribed);
    }
  }

  // 浏览页签不参与音频订阅或本机发布权限，只有房间确认的归属变更才更新它们。
  watch(() => voiceGroups.value?.version, (_, previous) => {
    if (previous === undefined) return;
    const currentRoom = activeRoom.value;
    const groups = voiceGroups.value;
    if (!currentRoom || !groups || status.value !== 'connected') return;
    updateTrackSubscriptionPermissions(currentRoom);
    // LiveKit 会让新订阅等待正在处理的退订，先在同一轮发出同组订阅。
    const outside: RemoteParticipant[] = [];
    for (const participant of currentRoom.remoteParticipants.values()) {
      if (groups.sameGroup(participant.identity)) applyRemoteAudioSubscription(participant);
      else outside.push(participant);
      if (!groups.canWatch(participant.identity, groups.self)) annotations.forgetPeer(participant.identity);
    }
    outside.forEach(applyRemoteAudioSubscription);
    remoteControl.syncVisibility(currentRoom);
  }, { flush: 'sync' });

  function updateTrackSubscriptionPermissions(currentRoom: Room) {
    if (activeRoom.value !== currentRoom) return;
    const registry = tracksByRoom.get(currentRoom);
    const permissions: ParticipantTrackPermission[] = [...currentRoom.remoteParticipants.keys()].map(
      (participantIdentity) => ({ participantIdentity, allowAll: false,
        allowedTrackSids: [...(registry?.publishedSids.entries() ?? [])]
          .filter(([track]) => sameGroup(participantIdentity) || (track.source === Track.Source.ScreenShare
            && canWatch(currentRoom.localParticipant.identity, participantIdentity)))
          .filter(([track]) => !registry?.controllers.has(track) || registry.controllers.get(track) === participantIdentity)
          .map(([, sid]) => sid) }),
    );
    currentRoom.localParticipant.setTrackSubscriptionPermissions(false, permissions);
  }

  function retireRoomTrack(currentRoom: Room, track: LocalTrack) {
    const roomTracks = tracksByRoom.get(currentRoom);
    if (!roomTracks) return;
    // 主动结束先撤销资格，SDK 的迟到发布事件就不能重新授予权限。
    roomTracks.eligibleTracks.delete(track);
    roomTracks.controllers.delete(track);
    if (roomTracks.publishedSids.delete(track)) updateTrackSubscriptionPermissions(currentRoom);
  }

  function disableMicrophoneTrack(track: LocalTrack) {
    // 直接关闭采集输出与 sender 当前音轨；不能等待 SDK 静音锁或取消发布。
    track.mediaStreamTrack.enabled = false;
    const sourceTrack = microphoneTracks.get(track);
    if (sourceTrack) sourceTrack.enabled = false;
    if (track.sender?.track) track.sender.track.enabled = false;
  }

  function microphoneCleanupNotice(currentRoom: Room) {
    if (microphoneCaptureCleanupFailed) return MICROPHONE_STOP_NOTICE;
    return roomsWithMicrophoneCleanupFailure.has(currentRoom) ? '麦克风已停止发送，未能撤销旧音轨。请重新加入语音。' : '';
  }

  function forbidMicrophone(source: MicrophoneStopSource) {
    microphoneEnabled.value = false;
    const currentRoom = activeRoom.value;
    microphoneTracks.forEach((_source, track) => {
      disableMicrophoneTrack(track);
      if (currentRoom) retireRoomTrack(currentRoom, track);
    });
    const track = currentRoom?.localParticipant.getTrackPublication(Track.Source.Microphone)?.track;
    const nativeTrack = nativeMicrophoneSession?.track;
    if (nativeTrack) disableMicrophoneTrack(nativeTrack);
    if (track && currentRoom) {
      disableMicrophoneTrack(track);
      retireRoomTrack(currentRoom, track);
      // 同步禁发后再通知 SDK 静音，防止重连将仍挂在发布列表中的轨道自动重启。
      if (!microphoneMutes.has(track)) {
        // 即使静音通知失败，之后撤轨并停止采集成功也足以确认关麦。
        microphoneMutes.set(track, track.mute().catch(error => console.warn('麦克风静音通知失败', error)));
      }
    }
    // 原生会话自己等待迟到启动并回收；停止采集不等待试听或发布请求。
    return nativeMicrophoneSession?.stop(source).catch((error) => {
      microphoneCaptureCleanupFailed = true;
      reportNativeAudioCleanupFailure(error);
      if (activeRoom.value === currentRoom) {
        notice.value = MICROPHONE_STOP_NOTICE;
      }
    });
  }

  function synchronizeMicrophone(): Promise<void> {
    const currentRoom = activeRoom.value;
    if (!currentRoom) return Promise.resolve();
    if (microphoneTask?.room === currentRoom) return microphoneTask.promise;
    const task = { room: currentRoom, promise: Promise.resolve() };
    microphoneTask = task;
    task.promise = (async () => {
      let appliedVersion: number;
      do {
        appliedVersion = microphoneVersion;
        const wantsMicrophone = listening.value && microphoneIntent.value && !microphoneDeviceChanging;
        const enabled = wantsMicrophone && status.value === 'connected';
        const blocked = microphoneCleanupNotice(currentRoom);
        if (enabled && blocked) {
          notice.value = blocked;
          return;
        }
        await applyMicrophoneEnabled(enabled);
        if (confirmMicrophoneStop && activeRoom.value === currentRoom && !microphoneCleanupNotice(currentRoom)) {
          microphoneIntent.value = false;
          notice.value = MICROPHONE_STOP_PENDING;
          return;
        }
      } while (activeRoom.value === currentRoom && appliedVersion !== microphoneVersion);
    })().finally(() => { if (microphoneTask === task) microphoneTask = null; });
    return task.promise;
  }


  function stopApplicationAudio(): Promise<void> {
    const active = music;
    if (!active) return Promise.resolve();
    if (active.stop) return active.stop;
    active.cancelled = true;
    applicationAudioBusy.value = true;
    applicationAudioSource.value = null;
    if (active.session.track) retireRoomTrack(active.room, active.session.track);
    const releaseCapture = active.session.stop();
    active.stop = Promise.allSettled([
      releaseCapture,
      active.start.catch(() => {}).then(async () => {
        if (active.published) await active.room.localParticipant.unpublishTrack(active.published, false);
      }),
    ]).then(results => {
      const failure = results.find(result => result.status === 'rejected');
      if (failure?.status === 'rejected') throw failure.reason;
    }).finally(() => {
      if (music === active) { music = undefined; applicationAudioBusy.value = false; }
    });
    return active.stop;
  }

  async function startApplicationAudio(source: ApplicationAudioSource): Promise<boolean> {
    const currentRoom = activeRoom.value;
    const desktop = window.lycanDesktop;
    if (!desktop?.startApplicationAudio || !currentRoom || currentRoom.state !== ConnectionState.Connected
        || pendingMedia.value.has(Track.Source.ScreenShare) || screenShareResource?.audioChanging
        || screenShareSourceBusy.value || screenShareQualityBusy.value || music || leaveTask) return false;
    const session = new NativeScreenAudioSession(desktop, { onError: code => {
      if (music?.session !== session) return;
      if (code !== 'applicationAudioSourceClosed') notice.value = '伴奏来源已中断，请重新选择。';
      void stopApplicationAudio().catch(reportNativeAudioCleanupFailure);
    } });
    const active: ApplicationAudioPublication = { room: currentRoom, session, start: Promise.resolve(), cancelled: false };
    music = active;
    applicationAudioBusy.value = true;
    active.start = (async () => {
      const track = await session.start(source.id);
      if (active.cancelled || activeRoom.value !== currentRoom) return;
      const registry = tracksByRoom.get(currentRoom);
      await currentRoom.localParticipant.publishTrack(track, {
        source: Track.Source.ScreenShareAudio, name: 'application-audio:' + source.application,
        forceStereo: true, audioPreset: { ...AudioPresets.musicHighQualityStereo, priority: 'medium' }, dtx: false,
      });
      active.published = track;
      if (active.cancelled || activeRoom.value !== currentRoom) return;
      // 新伴奏先发布但不授权，旧声音确认停止后才允许订阅，避免发布事件提前放出双声。
      if (screenAudioPublication(currentRoom.localParticipant)?.track && !await setScreenShareAudioEnabled(false)) {
        throw new Error('screenShareAudioStopNotConfirmed');
      }
      if (active.cancelled || activeRoom.value !== currentRoom) return;
      // 等待旧声音停止期间可能重连重发，授权应使用当前发布而非原始 SID。
      const publication = [...currentRoom.localParticipant.audioTrackPublications.values()].find(item => item.track === track);
      if (!publication) throw new Error('applicationAudioPublicationUnavailable');
      registry?.eligibleTracks.add(track);
      registry?.publishedSids.set(track, publication.trackSid);
      updateTrackSubscriptionPermissions(currentRoom);
      applicationAudioSource.value = source;
      applicationAudioBusy.value = false;
    })();
    try {
      await active.start;
      return !active.cancelled;
    } catch {
      if (!active.cancelled && activeRoom.value === currentRoom) notice.value = '伴奏未能开始，请检查音源后重试。';
      if (music === active) await stopApplicationAudio().catch(reportNativeAudioCleanupFailure);
      return false;
    }
  }

  onScopeDispose(() => {
    options?.events?.fileTraffic?.('off');
    voiceRevision++;
    releaseVoice();
    if (activeRoom.value || pendingJoin.value) {
      const task = leaveTask?.room === activeRoom.value ? leaveTask : null;
      const disposal = leaveCurrentRoom('cleanup', true);
      if (task) task.disposal = disposal;
      void disposal.catch(error => console.error('卸载时退出房间失败', error));
    }
  });

  function releaseVoice() {
    const operation = voiceOperation;
    voiceOperation = undefined;
    if (!operation) return;
    const revision = voiceRevision;
    void updateVoiceSession('leave', operation).catch(() => {
      if (revision === voiceRevision) notice.value = '本机语音已停止，服务器暂未确认断开。';
    });
  }

  async function join(groupId: string, onConnected?: () => void, startedAt = performance.now(),
    previous?: VoiceSession, switchAudio?: { listening: boolean; microphone: boolean }): Promise<boolean> {
    if (pendingJoin.value || activeRoom.value) return false;

    // 1. 先申请临时凭证；取消入房时中止请求，过期请求不能建立新连接。
    const request = new AbortController();
    const attempt = ++voiceRevision;
    let takeover = false;
    pendingJoin.value = request;
    notice.value = '';
    status.value = 'joining';
    let joiningRoom: Room | null = null;
    let unassignedPlaybackContext: AudioContext | null = null;
    try {
      // 仅旧协议可并行预取。新协议签发会结束另一台设备的通话，先完成本机准备。
      let tokenStartedAt = performance.now();
      function received(credential: Awaited<ReturnType<typeof requestRtcToken>>) {
        return { credential, tokenMs: performance.now() - tokenStartedAt };
      }
      let credentials = previous ? undefined : requestRtcToken(groupId, request.signal).then(received);
      void credentials?.catch(() => {});
      if (options?.events?.beforeMicrophoneChange) {
        joinStage.value = 'microphone';
        try { await options.events.beforeMicrophoneChange(); }
        catch (error) {
          if (request.signal.aborted) return false;
          request.abort();
          status.value = 'idle';
          notice.value = microphoneTestStopMessage(error);
          return false;
        }
      }
      if (request.signal.aborted) return false;
      joinStage.value = 'credentials';
      let operation: string | undefined;
      if (previous) {
        unassignedPlaybackContext = new AudioContext();
        operation = crypto.randomUUID();
        voiceOperation = operation;
        tokenStartedAt = performance.now();
        credentials = requestRtcToken(groupId, request.signal, {
          operationId: operation, version: previous.version,
        }).then(received);
      }
      const { credential, tokenMs } = await credentials!;
      takeover = !!previous && previous.state !== 'IDLE';
      if (request.signal.aborted) return false;
      joinStage.value = 'connecting';

      // 2. 建立独立的 RTC 会话；连接本身不采集麦克风、摄像头或屏幕。
      // TODO: 根据异地实测调整共享画质，并记录连接类型、RTT、丢包和码率以排查代理影响。
      unassignedPlaybackContext ??= new AudioContext();
      joiningRoom = markRaw(new Room({
        // 分组切换会重新协商音频订阅，收发分离避免打断本机的共享编码。
        singlePeerConnection: false,
        // 小预览与独立观看按可见用途合并需求，不因观看路数自动限制主画面质量。
        adaptiveStream: false,
        dynacast: true,
        // 房间只用一个混音上下文；由本模块释放，供成员人声平衡节点复用。
        webAudioMix: { audioContext: unassignedPlaybackContext },
        audioCaptureDefaults: {
          echoCancellation: microphoneProcessing.echoCancellation,
          noiseSuppression: microphoneProcessing.noiseSuppression,
          autoGainControl: microphoneProcessing.autoGainControl,
        },
        publishDefaults: {
          // 每次发布按来源尺寸和画质指定 H.264 分层。
          videoCodec: 'h264',
          screenShareEncoding: SCREEN_SHARE_PRESET.encoding,
          simulcast: true,
          screenShareSimulcastLayers: [screenShareThumbnailPreset()],
        },
      }));
      const currentRoom = joiningRoom;
      playbackContext.value = markRaw(unassignedPlaybackContext);
      unassignedPlaybackContext = null;
      activeRoom.value = currentRoom;
      room.value = currentRoom;
      tracksByRoom.set(currentRoom, { eligibleTracks: new Set(), publishedSids: new Map(), controllers: new Map() });
      // SDK 在 EngineEvent.Connected / reconnect 时发送已保存的完整策略；先存入拒绝策略，避免发布前默认放行。
      currentRoom.localParticipant.setTrackSubscriptionPermissions(false, []);
      let remoteEventsEnabled = false;
      const receivedEntranceSounds = new Set<string>();
      currentRoom.on(RoomEvent.DataReceived, (payload, sender, _kind, topic) => {
        if (!remoteEventsEnabled || !sender?.identity || activeRoom.value !== currentRoom) return;
        if (topic === REMOTE_CONTROL_TOPIC) remoteControl.handleData(currentRoom, sender.identity, payload);
        else if (topic === SCREEN_ANNOTATIONS_TOPIC && currentRoom.remoteParticipants.get(sender.identity) === sender) {
          annotations.receive(currentRoom, sender.identity, payload);
        }
      });
      // 3. SDK 实例保持原样；事件更新数组与版本，驱动 Vue 重读成员和轨道状态。
      function syncGroups(metadata?: string) {
        if (activeRoom.value !== currentRoom || !voiceGroups.value) return;
        try { voiceGroups.value.sync(metadata); }
        catch {
          void leave();
          notice.value = '无法确认分组，已退出语音。请重新加入。';
        }
      }
      currentRoom.on(RoomEvent.RoomMetadataChanged, syncGroups);
      const refresh = () => {
        if (activeRoom.value !== currentRoom) return;
        revision.value++;
        participants.value = [currentRoom.localParticipant, ...currentRoom.remoteParticipants.values()];
        screenShareActive.value = Boolean(currentRoom.localParticipant.getTrackPublication(Track.Source.ScreenShare)?.track);
        needsAudioPlayback.value = !currentRoom.canPlaybackAudio;
      };

      [
        RoomEvent.TrackSubscribed,
        RoomEvent.TrackUnmuted,
        RoomEvent.ParticipantAttributesChanged, RoomEvent.ConnectionQualityChanged,
        RoomEvent.AudioPlaybackStatusChanged,
      ].forEach((event) => currentRoom.on(event, refresh));
      currentRoom.on(RoomEvent.TrackMuted, publication => {
        // 只有当前本机麦克风的静音事件能结束它，成员刷新和旧轨道事件不能代替关麦。
        if (activeRoom.value === currentRoom && microphoneEnabled.value && publication.source === Track.Source.Microphone
          && publication === currentRoom.localParticipant.getTrackPublication(Track.Source.Microphone) && publication.isMuted) {
          void setMicrophoneEnabled(false, 'trackMuted');
          notice.value = '麦克风已停止发送。你可以重新开麦。';
        }
        refresh();
      });
      // SDK 先发取消订阅事件，再清空 publication.track；同步重读会缓存旧播放轨道。
      currentRoom.on(RoomEvent.TrackUnsubscribed, () => queueMicrotask(refresh));
      currentRoom.on(RoomEvent.TrackSubscribed, (_track, publication, participant) => {
        if (activeRoom.value === currentRoom && publication.source === Track.Source.ScreenShare) {
          // 新增画面时先让出文件带宽，避免等到下一轮延迟升高才减速。
          if (status.value === 'connected') options?.events?.fileTraffic?.('start');
          syncScreenShareViewing(publication);
          if (participant) annotations.query(participant.identity, publication.trackSid);
        }
      });
      currentRoom.on(RoomEvent.ParticipantConnected, (participant) => {
        updateTrackSubscriptionPermissions(currentRoom);
        if (remoteEventsEnabled && sameGroup(participant.identity)) options?.events?.participantJoined?.(participant.identity);
        if (remoteEventsEnabled) remoteControl.announceParticipant(currentRoom, participant.identity);
        refresh();
      });
      currentRoom.on(RoomEvent.ParticipantDisconnected, (participant) => {
        receivedEntranceSounds.delete(participant.identity);
        updateTrackSubscriptionPermissions(currentRoom);
        remoteControl.participantDisconnected(currentRoom, participant.identity);
        if (activeRoom.value === currentRoom) annotations.forgetPeer(participant.identity);
        if (remoteEventsEnabled && sameGroup(participant.identity)) options?.events?.participantLeft?.(participant.identity);
        refresh();
      });
      currentRoom.on(RoomEvent.TrackPublished, (publication, participant) => {
        applyRemoteAudioSubscription(participant);
        if (remoteEventsEnabled && participant && sameGroup(participant.identity) && publication.source === Track.Source.ScreenShare) {
          options?.events?.screenShareStarted?.();
        }
        refresh();
      });
      currentRoom.on(RoomEvent.LocalTrackPublished, (publication) => {
        if (publication.source === Track.Source.Microphone && publication.track
          && !microphoneEnabled.value) {
          disableMicrophoneTrack(publication.track);
          if (!listening.value || !microphoneIntent.value || status.value === 'reconnecting') {
            retireRoomTrack(currentRoom, publication.track);
          }
        }
        // SDK 在 publishTrack 返回前发出事件，首次发布和重连重发都在这里登记当前 SID。
        const roomTracks = tracksByRoom.get(currentRoom);
        if (publication.track && publication.trackSid && roomTracks?.eligibleTracks.has(publication.track)
          && roomTracks.publishedSids.get(publication.track) !== publication.trackSid) {
          roomTracks.publishedSids.set(publication.track, publication.trackSid);
          updateTrackSubscriptionPermissions(currentRoom);
        }
        const track = publication.track;
        if (track && screenShareResource && !screenShareResource.stopping
            && track === screenShareResource.videoSession?.track && publication.trackInfo
            && track.isMuted !== publication.trackInfo.muted) {
          // 发布请求发送后、SID 分配前的暂停变化要在发布完成后重新同步。
          track.emit(track.isMuted ? TrackEvent.Muted : TrackEvent.Unmuted, track);
        }
        if (publication.source === Track.Source.ScreenShare) {
          if (activeRoom.value === currentRoom && status.value === 'connected') options?.events?.fileTraffic?.('start');
          options?.events?.screenShareStarted?.();
        }
        refresh();
      });
      currentRoom.on(RoomEvent.TrackUnpublished, (publication, participant) => {
        if (publication.source === Track.Source.ScreenShare && participant) {
          remoteControl.trackUnpublished(currentRoom, participant.identity, publication.trackSid);
          if (activeRoom.value === currentRoom) annotations.forgetPeer(participant.identity, publication.trackSid);
        }
        if (remoteEventsEnabled && participant && sameGroup(participant.identity) && publication.source === Track.Source.ScreenShare) {
          options?.events?.screenShareStopped?.();
        }
        refresh();
      });
      currentRoom.on(RoomEvent.LocalTrackUnpublished, (publication) => {
        const roomTracks = tracksByRoom.get(currentRoom);
        if (publication.track && roomTracks?.publishedSids.get(publication.track) === publication.trackSid) {
          roomTracks.publishedSids.delete(publication.track);
          updateTrackSubscriptionPermissions(currentRoom);
        }
        if (publication.source === Track.Source.ScreenShare) {
          if (activeRoom.value === currentRoom) annotations.ownTrackEnded(currentRoom.localParticipant.identity, publication.trackSid);
          options?.events?.screenShareStopped?.();
        }
        refresh();
      });
      currentRoom.registerByteStreamHandler(ENTRANCE_SOUND_TOPIC, async (reader, participantInfo) => {
        const identity = participantInfo.identity;
        const participant = currentRoom.remoteParticipants.get(identity);
        const isCurrentParticipant = () => activeRoom.value === currentRoom
          && sameGroup(identity) && currentRoom.remoteParticipants.get(identity) === participant;
        if (!participant || !isCurrentParticipant() || !remoteEventsEnabled || receivedEntranceSounds.has(identity)
          || !isSupportedEntranceSoundType(reader.info.mimeType)
          || typeof reader.info.size !== 'number' || reader.info.size <= 0
          || reader.info.size > ENTRANCE_SOUND_MAX_BYTES) return;
        receivedEntranceSounds.add(identity);
        options?.events?.participantEntrancePending?.(identity);
        try {
          const chunks: Uint8Array[] = [];
          let receivedBytes = 0;
          for await (const chunk of reader.withAbortSignal(AbortSignal.timeout(ENTRANCE_SOUND_RECEIVE_TIMEOUT_MS))) {
            receivedBytes += chunk.byteLength;
            if (receivedBytes > ENTRANCE_SOUND_MAX_BYTES) throw new Error('entrance sound exceeds limit');
            chunks.push(chunk);
          }
          if (receivedBytes <= 0) {
            if (isCurrentParticipant()) options?.events?.participantEntranceFailed?.(identity);
            return;
          }
          const bytes = new Uint8Array(receivedBytes);
          let offset = 0;
          chunks.forEach((chunk) => {
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
          });
          if (isCurrentParticipant()) {
            options?.events?.participantEntranceSound?.(identity, bytes);
          }
        } catch {
          if (isCurrentParticipant()) options?.events?.participantEntranceFailed?.(identity);
        }
      });
      // 发言状态变化可能很频繁，节流只影响 UI 指示，不影响音频传输。
      currentRoom.on(RoomEvent.ActiveSpeakersChanged, () => {
        if (activeRoom.value === currentRoom) speakerRevision.value++;
      });
      let resumeInterruptedMicrophone = false;
      let activeSid: string | undefined;
      let reconnectVersion = 0;
      let stoppingCapture: Promise<PromiseSettledResult<void>[]> | undefined;
      currentRoom.on(RoomEvent.ConnectionStateChanged, async (connectionState) => {
        if (activeRoom.value !== currentRoom) return;
        if (connectionState === ConnectionState.Connected) {
          if (operation && !activeSid) return;
          const reconnected = status.value === 'reconnecting';
          if (reconnected) {
            syncGroups(currentRoom.metadata);
            if (activeRoom.value !== currentRoom) return;
            currentRoom.remoteParticipants.forEach(applyRemoteAudioSubscription);
          }
          if (operation && reconnected && stoppingCapture) {
            // 完整重连只复核原操作，绝不重新请求接管。旧连接的采集和远控不转移。
            const version = ++reconnectVersion;
            const current = () => version === reconnectVersion && activeRoom.value === currentRoom && !leaveTask;
            try {
              const stopped = await stoppingCapture;
              if (!current()) return;
              if (stopped.some(result => result.status === 'rejected')
                || currentRoom.localParticipant.trackPublications.size) throw new Error('旧连接仍有采集任务');
              await activateVoice(currentRoom, operation, request.signal);
              if (!current()) return;
              activeSid = currentRoom.localParticipant.sid;
              stoppingCapture = undefined;
              notice.value = microphoneCleanupNotice(currentRoom) || (confirmMicrophoneStop ? MICROPHONE_STOP_PENDING : '语音已恢复。');
            } catch {
              if (current()) {
                void leave(false, 'reconnect');
                notice.value = '语音未能恢复，请重新加入。';
              }
              return;
            }
          }
          status.value = 'connected';
          if (reconnected) {
            remoteEventsEnabled = true;
            if (resumeInterruptedMicrophone) {
              resumeInterruptedMicrophone = false;
              if (listening.value && microphoneIntent.value && !microphoneDeviceChanging) void synchronizeMicrophone();
            }
            updateTrackSubscriptionPermissions(currentRoom);
            remoteControl.queryParticipants(currentRoom);
            currentRoom.remoteParticipants.forEach(participant => {
              const video = participant.getTrackPublication(Track.Source.ScreenShare);
              if (video?.track) annotations.query(participant.identity, video.trackSid);
            });
          }
        }
        else if (connectionState === ConnectionState.Reconnecting
          || connectionState === ConnectionState.SignalReconnecting) {
          if (!resumeInterruptedMicrophone && microphoneTask?.room === currentRoom
            && listening.value && microphoneIntent.value && !microphoneEnabled.value && !microphoneDeviceChanging) {
            // 网络切换打断的发布应在回连后重试，迟到结果不能打开旧轨道。
            resumeInterruptedMicrophone = true;
            microphoneVersion++;
          }
          status.value = 'reconnecting';
          reconnectVersion++;
          if (operation) remoteEventsEnabled = false;
          screenShareIntentVersion++;
          remoteControl.connectionReconnecting(currentRoom);
          annotations.reset();
          if (operation && connectionState === ConnectionState.Reconnecting && !stoppingCapture) {
            // 完整重连先停旧采集，保留用户意愿。只有原通话重新授权后才能发布新轨道。
            resumeInterruptedMicrophone ||= microphoneEnabled.value;
            microphoneVersion++;
            const microphoneStop = forbidMicrophone('reconnect');
            // 让 SDK 在当前任务中拆除旧 PeerConnection，避免撤轨重新触发旧连接协商。
            stoppingCapture = new Promise<void>(resolve => setTimeout(resolve, 0)).then(() => {
              if (activeRoom.value !== currentRoom || leaveTask) return [];
              return Promise.allSettled([stopApplicationAudio(), microphoneStop, synchronizeMicrophone(),
                setMediaEnabled(Track.Source.ScreenShare, false)]);
            });
          }
        }
        refresh();
      });
      currentRoom.on(RoomEvent.Disconnected, (reason) => {
        if (activeRoom.value !== currentRoom) return;
        options?.events?.disconnected?.(reason);
        void leave(false, 'disconnect');
        if (operation) {
          notice.value = takeover && !activeSid ? '原设备已断开，本机未连上语音。请重新加入。' : '语音连接已断开。';
          if (!activeSid) return;
          const message = noticeEvent.value;
          void disconnectNotice().then(result => {
            if (attempt === voiceRevision && noticeEvent.value === message) notice.value = result;
          }).catch(() => console.warn('无法核实本次语音断开原因'));
        } else if (reason === DisconnectReason.DUPLICATE_IDENTITY) {
          notice.value = '语音已在另一台设备连接。';
        } else if (reason === DisconnectReason.PARTICIPANT_REMOVED) {
          notice.value = '你已离开或被移出群聊，语音、共享和远控已结束。';
        } else {
          notice.value = '语音连接已断开。';
        }
      });

      // 4. 凭证只用于连接 LiveKit，不写入本地存储，也不通过日志输出。
      const connectStartedAt = performance.now();
      await currentRoom.connect(credential.serverUrl, credential.token);
      if (operation && !request.signal.aborted && activeRoom.value === currentRoom) {
        await activateVoice(currentRoom, operation, request.signal);
        activeSid = currentRoom.localParticipant.sid;
      }
      const connectMs = performance.now() - connectStartedAt;
      if (request.signal.aborted || activeRoom.value !== currentRoom) {
        await currentRoom.disconnect();
        return false;
      }
      const groups = createVoiceGroups(currentRoom.localParticipant.identity, groupId, () => currentRoom.localParticipant.sid);
      groups.sync(currentRoom.metadata);
      voiceGroups.value = groups;
      currentRoom.remoteParticipants.forEach(applyRemoteAudioSubscription);
      updateTrackSubscriptionPermissions(currentRoom);
      refresh();
      status.value = 'connected';
      joinStage.value = null;
      remoteEventsEnabled = true;
      remoteControl.queryParticipants(currentRoom);
      currentRoom.remoteParticipants.forEach(participant => {
        const video = participant.getTrackPublication(Track.Source.ScreenShare);
        if (video?.track) annotations.query(participant.identity, video.trackSid);
      });

      // 5. 本机切群沿用之前的选择；首次加入和从其他设备接管仍按本机默认值。
      listening.value = switchAudio?.listening ?? true;
      const microphone = !confirmMicrophoneStop && (switchAudio?.microphone ?? true);
      // 停止收听时不能直接请求开麦，否则会连带恢复收听。
      if (!listening.value) microphoneIntent.value = microphone;
      const mediaStartedAt = performance.now();
      const mediaReady = Promise.all([
        (listening.value && microphone ? setMediaEnabled(Track.Source.Microphone, true) : Promise.resolve())
          .then(() => performance.now() - mediaStartedAt),
        synchronizeListeningAttribute(currentRoom).then(() => performance.now() - mediaStartedAt),
      ]);
      // 先让界面进入已连接状态；麦克风仍由本次房间任务管理和计时。
      const roomReadyMs = performance.now() - startedAt;
      onConnected?.();
      const [microphoneMs, listeningMs] = await mediaReady;
      if (request.signal.aborted || activeRoom.value !== currentRoom) return false;
      window.lycanDesktop?.reportVoiceJoinTiming?.({
        durationMs: performance.now() - startedAt, preflightMs: tokenStartedAt - startedAt,
        tokenMs, connectMs, roomReadyMs, microphoneMs, listeningMs, microphoneEnabled: microphoneEnabled.value,
      });
      return true;
    } catch (error) {
      if (request.signal.aborted) return false;
      if (activeRoom.value === joiningRoom) leave(false, 'disconnect');
      status.value = 'idle';
      notice.value = takeover ? '原设备已断开，本机未连上语音。请重新加入。'
        : error instanceof TokenRequestError ? error.message
        : '无法连接语音。';
      return false;
    } finally {
      if (unassignedPlaybackContext) {
        await unassignedPlaybackContext.close().catch((error) => console.error('房间音频上下文关闭失败', error));
      }
      if (pendingJoin.value === request) {
        pendingJoin.value = null;
        joinStage.value = null;
      }
    }
  }

  function leave(switching = false, source: MicrophoneStopSource = switching ? 'switchRoom' : 'leave'): Promise<void> {
    if (switching) voiceOperation = undefined;
    else releaseVoice();
    const currentRoom = activeRoom.value;
    if (!currentRoom) return leaveCurrentRoom(source);
    if (leaveTask?.room === currentRoom) return leaveTask.promise;
    // 同一房间只清理一次；重复离房不能越过仍在等待的远控撤权，提前放行下一次入房。
    const task = { room: currentRoom, promise: Promise.resolve() };
    leaveTask = task;
    task.promise = leaveCurrentRoom(source).finally(() => { if (leaveTask === task) leaveTask = null; });
    return task.promise;
  }

  async function leaveCurrentRoom(source: MicrophoneStopSource, disposing = false): Promise<void> {
    const musicStop = stopApplicationAudio().catch(reportNativeAudioCleanupFailure);
    const previousNotice = noticeEvent.value;
    microphoneVersion++;
    microphoneIntent.value = false;
    const microphoneStop = forbidMicrophone(source);
    // 先使旧会话失效，再停止发布与连接，防止迟到的事件覆盖下一次入房状态。
    pendingJoin.value?.abort();
    pendingJoin.value = null;
    joinStage.value = null;
    // 先替换操作集合，使正在等待选择器或采集的任务立即进入旧会话清理路径。
    pendingMedia.value = new Set([Track.Source.Microphone, Track.Source.ScreenShare]);
    const currentRoom = activeRoom.value;
    if (currentRoom && !(disposing && leaveTask?.room === currentRoom)) {
      void remoteControl.cancelPending(undefined, currentRoom);
      void remoteControl.exitControl();
      const ending = remoteControl.endShare(currentRoom, screenShareResource?.remoteShare ?? null);
      // 卸载不能等待远控撤权才停采集。若卸载已接手回收，原离房任务不再重复断连。
      if (disposing) void ending.catch(error => console.error('卸载时结束远控失败', error));
      else {
        await ending;
        if (activeRoom.value !== currentRoom) return leaveTask?.disposal;
      }
    }
    activeRoom.value = null;
    voiceGroups.value = null;
    const currentPlaybackContext = playbackContext.value;
    playbackContext.value = null;
    const roomTracks = currentRoom ? tracksByRoom.get(currentRoom) : undefined;
    roomTracks?.eligibleTracks.clear();
    roomTracks?.publishedSids.clear();
    roomTracks?.controllers.clear();
    const shareResource = screenShareResource;
    screenShareResource = null;
    const nativeAudio = nativeScreenAudioSession;
    nativeScreenAudioSession = null;
    const nativeMicrophone = nativeMicrophoneSession;
    nativeMicrophoneSession = null;
    const nativeStop = Promise.all([
      musicStop,
      nativeAudio?.stop().catch(reportNativeAudioCleanupFailure),
      shareResource?.videoSession.stop().then(() => {
        if (shareResource.captureSessionId) remoteControl.completeNativeCleanup(shareResource.captureSessionId);
      }).catch(reportNativeAudioCleanupFailure),
      microphoneStop,
    ]);
    // 原生轨道由所属会话释放。浏览器可能已收到发布事件，但发布任务仍未完成。
    currentRoom?.localParticipant.trackPublications.forEach(({ track }) => {
      if (!track || track === nativeMicrophone?.track || track === shareResource?.videoTrack
          || track === nativeAudio?.track || track === music?.session.track) return;
      pendingBrowserTracks.add(track);
    });
    pendingBrowserTracks.forEach(track => track.stop());
    pendingBrowserTracks.clear();
    microphoneTracks.clear();
    currentRoom?.removeAllListeners();
    remoteControl.clearRoomState();
    annotations.reset();
    pendingMedia.value = new Set();
    busySources.value = [];
    screenShareActive.value = false;
    screenShareStarting.value = false;
    monitorSharePending.value = false;
    screenShareSelectionCancelled.value = false;
    microphoneProcessor = null;
    room.value = null;
    participants.value = [];
    status.value = 'idle';
    needsAudioPlayback.value = false;
    // 只清理离房前的旧提示，等待期间产生的断开原因或清理错误应保留。
    if (noticeEvent.value === previousNotice) notice.value = '';
    // 桌面关窗需等待离房信令发送完毕；本地状态和采集已在上方立即清理。
    const closePlayback = () => currentPlaybackContext?.close().catch(error => console.error('房间音频上下文关闭失败', error));
    if (disposing) {
      await Promise.all([nativeStop, currentRoom?.disconnect(false), closePlayback()]);
    } else {
      try {
        await nativeStop;
        await currentRoom?.disconnect(false);
      } finally {
        await closePlayback();
      }
    }
  }

  function isShareWindowClosed(resource: ScreenShareResource, code: string) {
    // 声音可能先发现同一个窗口消失。结束共享或跟随游戏切窗由画面会话统一处理。
    return resource.kind === 'window' && /(?:^|: )screenShareAudioTargetUnavailable$/.test(code);
  }

  function createScreenShareAudioSession(currentRoom: Room, resource: ScreenShareResource,
    desktop: NonNullable<Window['lycanDesktop']>) {
    const session = new NativeScreenAudioSession(desktop, {
      onError: (code) => {
        if (nativeScreenAudioSession !== session || activeRoom.value !== currentRoom) return;
        nativeScreenAudioSession = null;
        if (!isShareWindowClosed(resource, code)) {
          let reason = '声音连接已中断';
          if (code === 'screenShareAudioTargetUnavailable') {
            reason = resource.audioMode === 'systemMix' ? '默认播放设备已断开或切换' : '共享声音目标不可用';
          } else if (code === 'screenShareAudioFormatUnsupported') {
            reason = '当前系统音频格式暂不支持';
          } else if (resource.audioMode === 'systemMix') {
            reason = '默认播放设备已断开，或无法取得设备声音';
          }
          notice.value = `共享声音已停止，画面仍在共享（${reason}）。`;
        }
        const track = screenAudioPublication(currentRoom.localParticipant)?.track;
        if (track) {
          retireRoomTrack(currentRoom, track);
          void currentRoom.localParticipant.unpublishTrack(track, track !== session.track).catch(reportNativeAudioCleanupFailure);
        }
        revision.value++;
      },
    });
    return session;
  }

  async function suspendShareForControl(currentRoom: Room) {
    if (activeRoom.value !== currentRoom || currentRoom.state !== ConnectionState.Connected
        || pendingMedia.value.has(Track.Source.ScreenShare) || screenShareSourceBusy.value || screenShareQualityBusy.value
        || screenShareResource?.audioChanging || screenShareResource?.sourceChanging) throw new Error('screenShareBusy');
    const version = screenShareIntentVersion;
    const resource = screenShareResource;
    const snapshot: NativeScreenSourceSelection | null = resource ? {
      sourceId: resource.sourceId, quality: resource.quality, customQuality: { ...resource.customQuality },
      shareAudio: Boolean(nativeScreenAudioSession?.track),
      ...(resource.captureSettings ? { captureSettings: { ...resource.captureSettings } } : {}),
    } : null;
    if (!resource && currentRoom.localParticipant.getTrackPublication(Track.Source.ScreenShare)?.track) {
      throw new Error('screenShareCannotRestoreSource');
    }
    if (resource) await applyScreenShareEnabled(false);
    if (screenShareResource || nativeScreenAudioSession) throw new Error('nativeVideoStopNotConfirmed');
    // 快照只属于本机本次操作；新意愿、离房和失效来源都不允许自动恢复。
    return async (replacement?: ScreenShareResource | null) => {
      if (activeRoom.value !== currentRoom) return;
      if (replacement && screenShareResource === replacement && !pendingMedia.value.has(Track.Source.ScreenShare)) {
        await applyScreenShareEnabled(false);
        if (screenShareResource === replacement) throw new Error('nativeVideoStopNotConfirmed');
      }
      if (!snapshot || version !== screenShareIntentVersion || status.value !== 'connected'
          || currentRoom.state !== ConnectionState.Connected || screenShareResource
          || pendingMedia.value.has(Track.Source.ScreenShare)) return;
      const sources = await window.lycanDesktop!.listNativeVideoSources();
      if (activeRoom.value !== currentRoom || version !== screenShareIntentVersion || screenShareResource
          || status.value !== 'connected' || currentRoom.state !== ConnectionState.Connected) return;
      if (!sources.sources.some(source => source.sourceId === snapshot.sourceId)) throw new Error('videoSourceExpired');
      await applyScreenShareEnabled(true, snapshot);
      if (activeRoom.value !== currentRoom) return;
      const restored = screenShareResource as ScreenShareResource | null;
      if (!restored && (version !== screenShareIntentVersion || status.value !== 'connected')) return;
      if (!restored || restored.stopping || restored.sourceId !== snapshot.sourceId) throw new Error('screenShareRestoreFailed');
    };
  }

  async function prepareRemoteControlShare(currentRoom: Room, identity: string, sourceId: string,
    publicVideo: boolean, current: () => boolean, signal: AbortSignal) {
    const desktop = window.lycanDesktop;
    if (!desktop || !current() || !sourceId.startsWith('monitor:')) throw new Error('invalidRemoteControlSource');
    const sources = await desktop.listNativeVideoSources();
    if (!current() || !sources.sources.some(source => source.sourceId === sourceId && source.kind === 'monitor')) {
      throw new Error('videoSourceExpired');
    }
    const existing = screenShareResource;
    const publication = currentRoom.localParticipant.getTrackPublication(Track.Source.ScreenShare);
    // 只有范围未变的普通公开整屏能沿用；私密必须先结束旧公开发布，建立新的默认拒绝 SID。
    if (publicVideo && existing?.kind === 'monitor' && existing.sourceId === sourceId
        && !existing.controllerIdentity && existing.remoteShare && !existing.stopping
        && publication?.track === existing.videoTrack && publication.trackSid) {
      if (existing.remoteShare.liveKitTrackId !== publication.trackSid) {
        existing.remoteShare = { ...existing.remoteShare, liveKitTrackId: publication.trackSid };
      }
      return { share: existing.remoteShare, restore: async () => {} };
    }
    const resume = await suspendShareForControl(currentRoom);
    let replacement: ScreenShareResource | null = null;
    try {
      if (!current()) throw new Error('remoteControlCancelled');
      await applyScreenShareEnabled(true, { sourceId, shareAudio: false, quality: 'standard',
        controllerIdentity: publicVideo ? undefined : identity, controlTemporary: true }, signal);
      replacement = screenShareResource;
      if (!current() || !replacement?.remoteShare || replacement.kind !== 'monitor') throw new Error('remoteControlShareFailed');
      return { share: replacement.remoteShare, restore: () => resume(replacement) };
    } catch (error) {
      try { await resume(replacement); }
      catch (restoreError) { throw new Error('remoteControlShareRestoreFailed', { cause: restoreError }); }
      throw error;
    }
  }

  function setMediaEnabled(source: MediaSource, enabled: boolean, selectedSource?: NativeScreenSourceSelection): Promise<void> {
    if (source !== Track.Source.Microphone) {
      if (enabled && (remoteControl.granting.value || remoteControl.cleanupPending.value || remoteControl.restoring.value)) {
        notice.value = '正在开始或结束远程控制，请等待当前操作完成。';
        return Promise.resolve();
      }
      if (enabled && pendingMedia.value.has(Track.Source.ScreenShare)) return Promise.resolve();
      const version = ++screenShareIntentVersion;
      const currentRoom = activeRoom.value;
      if (!enabled && pendingMedia.value.has(Track.Source.ScreenShare)) cancelPendingScreenShareSelection();
      if (enabled && (remoteControl.active.value || remoteControl.pending.value?.phase === 'preparing')) {
        const finish = remoteControl.active.value ? remoteControl.exitControl() : remoteControl.cancelPending();
        return finish.then(() => {
          if (activeRoom.value === currentRoom && version === screenShareIntentVersion && status.value === 'connected') {
            return applyScreenShareEnabled(true, selectedSource);
          }
        });
      }
      return applyScreenShareEnabled(enabled, selectedSource);
    }
    return setMicrophoneEnabled(enabled, 'mediaRequest');
  }

  function setMicrophoneEnabled(enabled: boolean, source: MicrophoneStopSource): Promise<void> {
    if (!activeRoom.value || (enabled && status.value !== 'connected')) return Promise.resolve();
    if (enabled && microphoneEnabled.value && listening.value) return Promise.resolve();
    if (microphoneTask?.room === activeRoom.value && microphoneIntent.value === enabled
      && (!enabled || listening.value)) return microphoneTask.promise;
    // 停止收听只挂起发送，保留开麦意愿。
    microphoneIntent.value = enabled;
    microphoneVersion++;
    if (!enabled) forbidMicrophone(source);
    else if (!listening.value) return updateListeningState(true);
    return synchronizeMicrophone();
  }

  async function applyMicrophoneEnabled(enabled: boolean) {
    const source = Track.Source.Microphone;
    const currentRoom = activeRoom.value;
    if (!currentRoom || (currentRoom.state !== ConnectionState.Connected && enabled)
      || pendingMedia.value.has(source)) return;
    const operations = pendingMedia.value;
    operations.add(source);
    const version = microphoneVersion;
    let nativeInterrupted = false;
    const isCurrentTask = () => activeRoom.value === currentRoom && pendingMedia.value === operations
      && (!enabled || (!nativeInterrupted && version === microphoneVersion));
    const microphoneProcessorAtStart = microphoneProcessor;
    const startedAt = performance.now();
    let captureMs = 0;
    busySources.value = [...operations];
    notice.value = '';
    let capturedTracks: LocalTrack[] = [];
    let microphoneProcessorForTask: MicrophoneAudioProcessor | null = null;
    let nativeMicrophone: NativeMicrophoneAudioSession | null = null;
    let published = false;
    const roomTracks = tracksByRoom.get(currentRoom);
    try {
      if (options?.events?.beforeMicrophoneChange) {
        try { await options.events.beforeMicrophoneChange(); }
        catch (error) {
          if (isCurrentTask()) notice.value = microphoneTestStopMessage(error);
          // 可选试听的清理失败不能阻止用户关麦；只拦住新采集。
          if (enabled || !isCurrentTask()) return;
        }
        if (!isCurrentTask()) return;
      }
      const participant = currentRoom.localParticipant;
      const existingTrack = participant.getTrackPublication(source)?.track;
      if (!enabled) {
        if (existingTrack) {
          disableMicrophoneTrack(existingTrack);
          retireRoomTrack(currentRoom, existingTrack);
          nativeMicrophone = nativeMicrophoneSession;
          nativeMicrophoneSession = null;
          if (microphoneProcessor === microphoneProcessorAtStart) microphoneProcessor = null;
          // SDK 只撤销发布。原生会话停止自己创建的轨道，浏览器轨道由房间停止，两者都不等网络。
          const stops = await Promise.allSettled([
            microphoneMutes.get(existingTrack),
            participant.unpublishTrack(existingTrack, false),
            nativeMicrophone?.track === existingTrack ? undefined : Promise.resolve().then(() => existingTrack.stop()),
            nativeMicrophone?.stop(),
          ]);
          const [, , trackStop, nativeStop] = stops;
          // SDK 撤轨只影响这个房间，本机轨道或设备未确认停止才阻止跨房间开麦。
          if (trackStop.status === 'rejected' || nativeStop.status === 'rejected') microphoneCaptureCleanupFailed = true;
          nativeMicrophone = null;
          microphoneTracks.delete(existingTrack);
          const failures = stops.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
          if (failures.length) throw new AggregateError(failures.map((result) => result.reason), '麦克风清理未完成');
          window.lycanDesktop?.reportMicrophoneTiming?.({ microphoneEnabled: false, durationMs: performance.now() - startedAt });
        }
        if (microphoneProcessor === microphoneProcessorAtStart) microphoneProcessor = null;
        return;
      }
      if (existingTrack) { published = true; return; }

      const desktop = window.lycanDesktop;
      if (microphonePushToTalk && !desktop) throw new Error('pushToTalkUnsupported');
      if (desktop) {
        if (confirmMicrophoneStop) {
          let confirmed: boolean;
          try { confirmed = await confirmMicrophoneStop(); }
          catch (error) {
            reportNativeAudioCleanupFailure(error);
            return;
          }
          if (!isCurrentTask() || !confirmed) return;
          confirmMicrophoneStop = undefined;
        }
        const nativeSettings: NativeMicrophoneSettings = { ...microphoneProcessing, inputGain: microphoneInputGain };
        nativeMicrophone = new NativeMicrophoneAudioSession(desktop, {
          deviceId: microphoneInputDeviceId,
          pushToTalk: microphonePushToTalk,
          onStopPending: (confirm) => {
            // 迟到的退出只解除设备占用。切房、恢复收听和重连都不能替用户重新开麦。
            confirmMicrophoneStop = confirm;
            microphoneIntent.value = false;
          },
          onError: (code) => {
            if (nativeMicrophoneSession !== nativeMicrophone || activeRoom.value !== currentRoom) return;
            // 采集中断只作废这次任务；改变用户意愿版本会让同步循环再次启动同一个设备。
            nativeInterrupted = true;
            forbidMicrophone('captureFailure');
            // 原生中断同样走房间的关麦清理，不留下另一条吞错的取消发布路径。
            void applyMicrophoneEnabled(false);
            const reason = code === 'microphoneDeviceUnavailable'
              ? '所选麦克风已断开或不可用'
              : code === 'microphoneProcessingFailed'
                ? '麦克风声音处理已中断'
                : '麦克风连接已中断';
            notice.value = `麦克风已停止：${reason}。`;
            revision.value++;
          },
        });
        nativeMicrophoneSession = nativeMicrophone;
        const captureStart = performance.now();
        capturedTracks = [await nativeMicrophone.start(crypto.randomUUID(), nativeSettings)];
        captureMs = performance.now() - captureStart;
        capturedTracks.forEach((track) => {
          microphoneTracks.set(track, track.mediaStreamTrack);
          disableMicrophoneTrack(track);
        });
        if (!isCurrentTask()) return;
      } else {
        const processor = new MicrophoneAudioProcessor(microphoneInputGain, microphoneProcessing.voiceEnhancement);
        capturedTracks = await participant.createTracks({
          audio: {
            deviceId: microphoneInputDeviceId === 'default' ? undefined : { exact: microphoneInputDeviceId },
            echoCancellation: microphoneProcessing.echoCancellation,
            noiseSuppression: microphoneProcessing.noiseSuppression,
            autoGainControl: microphoneProcessing.autoGainControl,
          },
          video: false,
        });
        capturedTracks.forEach((track) => {
          microphoneTracks.set(track, track.mediaStreamTrack);
          disableMicrophoneTrack(track);
        });
        if (!isCurrentTask()) return;
        const audioTrack = capturedTracks.find((track): track is LocalAudioTrack => track instanceof LocalAudioTrack);
        if (!audioTrack) throw new Error('麦克风采集未返回音频轨道');
        // LocalParticipant.createTracks 返回后才会给轨道注入房间的 AudioContext，此时接入处理器才可靠。
        await audioTrack.setProcessor(processor);
        disableMicrophoneTrack(audioTrack);
        if (!isCurrentTask()) return;
        processor.setInputGain(microphoneInputGain);
        processor.setVoiceEnhancement(microphoneProcessing.voiceEnhancement);
        microphoneProcessorForTask = processor;
        microphoneProcessor = processor;
      }
      if (!isCurrentTask()) return;
      capturedTracks.forEach((track) => {
        if (!nativeMicrophone) pendingBrowserTracks.add(track);
        roomTracks?.eligibleTracks.add(track);
      });
      const publishStart = performance.now();
      const publishResults = await Promise.allSettled(capturedTracks.map((track) =>
        nativeMicrophone && track === nativeMicrophone.track
          ? participant.publishTrack(track, { source }) : participant.publishTrack(track)));
      const failedPublish = publishResults.find((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failedPublish) throw failedPublish.reason;
      published = true;
      if (!isCurrentTask()) return;
      // 发布成功且任务仍属于当前意愿，才开放原始输入、处理输出和 sender。
      capturedTracks.forEach((track) => {
        microphoneTracks.get(track)!.enabled = true;
        track.mediaStreamTrack.enabled = true;
        if (track.sender?.track) track.sender.track.enabled = true;
      });
      microphoneEnabled.value = true;
      if (nativeMicrophone) {
        const ready = performance.now();
        window.lycanDesktop?.reportMicrophoneTiming?.({ microphoneEnabled: true, durationMs: ready - startedAt,
          captureMs, publishMs: ready - publishStart });
      }
    } catch (error) {
      if (enabled) {
        published = false;
        if (isCurrentTask()) {
          forbidMicrophone('publishFailure');
          notice.value = captureErrorMessage(error, source);
        }
      } else {
        roomsWithMicrophoneCleanupFailure.add(currentRoom);
        reportNativeAudioCleanupFailure(error);
      }
    } finally {
      // 禁发先于异步清理；旧房间的轨道只由本任务所属房间回收。
      const releaseTracks = !published || !isCurrentTask();
      if (!releaseTracks) capturedTracks.forEach(track => pendingBrowserTracks.delete(track));
      if (releaseTracks) {
        capturedTracks.forEach((track) => {
          disableMicrophoneTrack(track);
          retireRoomTrack(currentRoom, track);
          microphoneTracks.delete(track);
        });
        const participant = currentRoom.localParticipant;
        const unpublishing = capturedTracks.map(async (track) => {
          if (![...participant.trackPublications.values()].some(publication => publication.track === track)) return;
          try { await participant.unpublishTrack(track, false); }
          catch (error) {
            reportNativeAudioCleanupFailure(error);
            roomsWithMicrophoneCleanupFailure.add(currentRoom);
          }
        });
        for (const track of capturedTracks) {
          if (nativeMicrophone?.track === track) continue;
          // 接入处理器前失败的轨道尚未登记；已登记的轨道可能被离房先行回收。
          if (microphoneProcessorForTask && !pendingBrowserTracks.delete(track)) continue;
          try {
            track.stop();
          } catch (error) {
            reportNativeAudioCleanupFailure(error);
            microphoneCaptureCleanupFailed = true;
          }
        }
        const nativeStop = nativeMicrophone?.stop().catch((error) => {
          microphoneCaptureCleanupFailed = true;
          reportNativeAudioCleanupFailure(error);
        });
        await Promise.all([
          ...unpublishing, nativeStop, ...capturedTracks.map((track) => microphoneMutes.get(track)),
        ]);
        const processorToRelease = microphoneProcessorForTask ?? microphoneProcessorAtStart;
        if (processorToRelease && microphoneProcessor === processorToRelease) microphoneProcessor = null;
        if (nativeMicrophone && nativeMicrophoneSession === nativeMicrophone) nativeMicrophoneSession = null;
        const blocked = microphoneCleanupNotice(currentRoom);
        if (blocked && activeRoom.value === currentRoom) {
          notice.value = blocked;
          forbidMicrophone('cleanup');
        }
      }
      operations.delete(source);
      if (activeRoom.value === currentRoom && pendingMedia.value === operations) busySources.value = [...operations];
      revision.value++;
    }
  }

  function recordShareFailure(stage: ScreenShareOutcome['stage'], source: ScreenShareOutcome['source'],
    error: unknown, session?: NativeScreenVideoSession | null) {
    if (!window.lycanDesktop) return;
    const code = error instanceof Error ? error.message.match(/(?:^|: )([a-z][A-Za-z0-9]{0,63})$/)?.[1] ?? error.name : 'unknown';
    if (['captureTargetClosed', 'captureAccessCancelled', 'nativeVideoSessionStopped', 'AbortError'].includes(code)) return;
    options?.events?.screenShareOutcome?.({ stage, source, code, frames: session?.readDiagnostics() });
  }

  async function applyScreenShareEnabled(enabled: boolean, selectedSource?: NativeScreenSourceSelection,
    captureSignal?: AbortSignal) {
    const source = Track.Source.ScreenShare;
    const currentRoom = activeRoom.value;
    if (!currentRoom || (currentRoom.state !== ConnectionState.Connected && enabled)
      || pendingMedia.value.has(source)) return;
    const operations = pendingMedia.value;
    operations.add(source);
    const shareVersion = screenShareIntentVersion;
    const isCurrentTask = () => activeRoom.value === currentRoom && pendingMedia.value === operations
      && (!enabled || (!screenShareSelectionCancelled.value
        && shareVersion === screenShareIntentVersion && !captureSignal?.aborted));
    busySources.value = [...operations];
    notice.value = '';
    if (enabled) screenShareSelectionCancelled.value = false;
    let capturedTracks: LocalTrack[] = [];
    let selectedQuality = options?.screenShareQuality ?? DEFAULT_SCREEN_SHARE_QUALITY;
    let selectedCustomQuality = validateCustomScreenShareQuality(currentCustomScreenShareQuality.value);
    let nativeVideo: NativeScreenVideoSession | null = null;
    let shareResource: ScreenShareResource | null = null;
    let nativeSourceId: string | null = null;
    let shareAudioRequested = false;
    let videoStartupStartedAt = 0;
    let shareStage: ScreenShareOutcome['stage'] = enabled ? 'selection' : 'stop';
    let nativeFailureHandled = false;
    let published = false;
    let nativeVideoStopFailed = false;
    const roomTracks = tracksByRoom.get(currentRoom);
    const cancelCapture = () => {
      // 发布结果可能仍在等待 SDK，取消时先撤销本任务的视频资格，迟到 SID 不能得到权限。
      if (activeRoom.value === currentRoom && pendingMedia.value === operations) screenShareStarting.value = false;
      if (activeRoom.value === currentRoom && shareResource && screenShareResource === shareResource) {
        shareResource.stopping = true;
        retireRoomTrack(currentRoom, shareResource.videoTrack);
      }
    };
    captureSignal?.addEventListener('abort', cancelCapture, { once: true });
    try {
      // 1. 关闭时取消发布并释放设备，而不是仅把采集中的音频静音。
      const participant = currentRoom.localParticipant;
      const existingTrack = participant.getTrackPublication(source)?.track;
      if (!enabled) {
        shareResource = screenShareResource;
        nativeVideo = shareResource?.videoSession ?? null;
        const nativeAudio = nativeScreenAudioSession;
        if (shareResource) shareResource.stopping = true;
        const videoTrack = shareResource?.videoTrack ?? existingTrack;
        const shareAudioTrack = screenAudioPublication(participant)?.track;
        if (videoTrack) retireRoomTrack(currentRoom, videoTrack);
        if (shareAudioTrack) retireRoomTrack(currentRoom, shareAudioTrack);
        // 声音可能已交给 SDK 但尚未返回发布结果，也必须先撤销其公开资格。
        if (nativeAudio?.track && nativeAudio.track !== shareAudioTrack) retireRoomTrack(currentRoom, nativeAudio.track);
        if (screenShareResource === shareResource) screenShareResource = null;
        if (nativeScreenAudioSession === nativeAudio) nativeScreenAudioSession = null;
        // 由会话释放本地轨道，不能等 SDK 的取消发布或远控结束后才停采集。
        const nativeStops = Promise.allSettled([nativeVideo?.stop(true), nativeAudio?.stop()]);
        try {
          await remoteControl.endShare(currentRoom, shareResource?.remoteShare ?? null);
          await Promise.all([
            videoTrack ? participant.unpublishTrack(videoTrack, videoTrack !== nativeVideo?.track) : Promise.resolve(),
            shareAudioTrack ? participant.unpublishTrack(shareAudioTrack, shareAudioTrack !== nativeAudio?.track) : Promise.resolve(),
          ]);
        } finally {
          const [videoStop, audioStop] = await nativeStops;
          if (videoStop.status === 'rejected') {
            nativeVideoStopFailed = true;
            reportNativeAudioCleanupFailure(videoStop.reason);
            if (isCurrentTask() && shareResource && !screenShareResource) screenShareResource = shareResource;
          } else if (shareResource?.captureSessionId) {
            remoteControl.completeNativeCleanup(shareResource.captureSessionId);
          }
          // 声音管道的停止确认归主进程，旧发布失败不能阻止重新共享画面。
          if (audioStop.status === 'rejected') reportNativeAudioCleanupFailure(audioStop.reason);
          if (videoStop.status === 'rejected') throw videoStop.reason;
          if (audioStop.status === 'rejected') throw audioStop.reason;
        }
        return;
      }
      if (existingTrack) return;
      const previous = screenShareResource;
      if (previous?.stopping && !nativeScreenAudioSession) {
        try { await previous.videoSession.stop(true); }
        catch (error) { throw new Error('nativeVideoStopNotConfirmed', { cause: error }); }
        if (screenShareResource === previous) screenShareResource = null;
        if (activeRoom.value === currentRoom && previous.captureSessionId) remoteControl.completeNativeCleanup(previous.captureSessionId);
        if (!isCurrentTask()) return;
      }
      if (screenShareResource || nativeScreenAudioSession) {
        throw new Error('nativeVideoStopNotConfirmed');
      }

      // 2. 用户点击后才请求采集；浏览器路径保留原有无共享声音行为。
      const desktop = window.lycanDesktop;
      if (desktop) {
        const selectSource = options?.events?.selectNativeScreenSource;
        const capabilitiesPromise = desktop.getNativeMediaCapabilities();
        if (!selectedSource && !selectSource) {
          const capabilities = await capabilitiesPromise;
          if (!isCurrentTask()) return;
          if (!capabilities.videoCapture?.available) {
            throw new Error(capabilities.videoCapture?.reason || 'nativeVideoUnavailable');
          }
          throw new Error('nativeSourceSelectionUnavailable');
        }
        const selection = selectedSource ?? await selectSource!(capabilitiesPromise);
        if (!isCurrentTask() || screenShareSelectionCancelled.value || !selection) return;
        shareStage = 'capture';
        nativeSourceId = selection.sourceId;
        screenShareStarting.value = true;
        monitorSharePending.value = selection.sourceId.startsWith('monitor:');
        // 仅共享画面时直接走原生启动校验，声音能力可以稍后补充。
        const pictureOnly = selection.pictureOnly === true && !selection.shareAudio;
        const capabilities = pictureOnly ? undefined : await capabilitiesPromise;
        if (!isCurrentTask() || screenShareSelectionCancelled.value) return;
        if (capabilities && !capabilities.videoCapture?.available) {
          throw new Error(capabilities.videoCapture?.reason || 'nativeVideoUnavailable');
        }
        const { sourceId } = selection;
        selectedQuality = selection.quality ?? selectedQuality;
        selectedCustomQuality = validateCustomScreenShareQuality(selection.customQuality ?? selectedCustomQuality);
        const selectedProfile = screenShareQuality(selectedQuality, selectedCustomQuality);
        const kind = sourceId.startsWith('monitor:') ? 'monitor' : 'window';
        nativeVideo = new NativeScreenVideoSession(desktop, {
          maxFps: selectedProfile.fps,
          recommendedQuality: recommendedScreenShareQuality(selectedQuality, selectedCustomQuality),
          captureSettings: selection.captureSettings,
          resolution: { width: selectedProfile.width, height: selectedProfile.height },
          contentHint: screenShareContentHint(selectedQuality, selectedCustomQuality),
          isCurrentCapture: () => activeRoom.value === currentRoom && screenShareResource === shareResource
            && shareResource != null && !shareResource.stopping,
          canReduceFrameRate: () => status.value === 'connected'
            && currentRoom.state === ConnectionState.Connected
            && shareResource?.liveKitTrackId != null && !remoteControl.owner.value && !remoteControl.granting.value
            && currentRoom.localParticipant.getTrackPublication(Track.Source.ScreenShare)?.track === nativeVideo?.track,
          canChangeGameSource: () => activeRoom.value === currentRoom && screenShareResource === shareResource
            && !shareResource?.stopping && !shareResource?.audioChanging && !screenShareQualityBusy.value
            && !screenShareSourceBusy.value && !pendingMedia.value.has(Track.Source.ScreenShare)
            && currentRoom.state === ConnectionState.Connected && shareResource?.liveKitTrackId != null,
          onGameSourceChanging: async () => {
            if (!shareResource || screenShareResource !== shareResource || shareResource.stopping) throw new Error('nativeVideoSessionStopped');
            shareResource.sourceChanging = true;
            annotations.updateLocalShare();
            if (!await applyScreenShareAudioEnabled(false, true)) throw new Error('nativeAudioStopNotConfirmed');
            await remoteControl.endShare(currentRoom, shareResource.remoteShare);
          },
          onGameSourceChanged: async (nextSourceId, nextSessionId) => {
            if (!shareResource || screenShareResource !== shareResource || shareResource.stopping
                || activeRoom.value !== currentRoom) throw new Error('nativeVideoSessionStopped');
            shareResource.sourceId = nextSourceId;
            shareResource.captureSessionId = nextSessionId;
            shareResource.remoteShare = { shareId: nextSessionId, captureSessionId: nextSessionId,
              sourceId: nextSourceId, kind: 'window', liveKitTrackId: shareResource.liveKitTrackId };
            shareResource.sourceChanging = false;
            remoteControl.beginShare(currentRoom, shareResource.liveKitTrackId);
            revision.value++;
            // 与首次共享一致，画面切换完成后异步接回声音，不占用画质操作。
            if (shareResource.audioWanted) void applyScreenShareAudioEnabled(true, true);
          },
          onFrameRateAdjustmentFailure: (frameRate) => {
            if (activeRoom.value === currentRoom && screenShareResource === shareResource && !shareResource?.stopping) {
              notice.value = `共享帧率调整失败，仍以 ${frameRate} FPS 为目标。`;
            }
          },
          onError: (code) => {
            const failedShareResource = shareResource;
            const failedVideoSession = nativeVideo;
            if (!failedShareResource || !failedVideoSession || screenShareResource !== failedShareResource
                || activeRoom.value !== currentRoom) return;
            // 原生启动失败还会使 start 拒绝，同一次失败只在这里记录一次。
            nativeFailureHandled = true;
            if (!failedShareResource.stopping && isCurrentTask()) {
              recordShareFailure(shareStage, failedShareResource.kind, new Error(code), failedVideoSession);
            }
            failedShareResource.stopping = true;
            void remoteControl.endShare(currentRoom, failedShareResource.remoteShare);
            if (code !== 'captureTargetClosed') notice.value = code === 'nativeGameFollowFailed'
              ? '游戏窗口切换未能完成，共享已停止，请重新选择游戏窗口。'
              : code === 'nativeVideoFirstFrameTimeout' ? captureErrorMessage(new Error(code), Track.Source.ScreenShare)
              : '屏幕共享已停止，请重新开始共享。';
            retireRoomTrack(currentRoom, failedShareResource.videoTrack);
            void currentRoom.localParticipant.unpublishTrack(failedShareResource.videoTrack, false).catch(() => {});
            const nativeAudio = nativeScreenAudioSession;
            const screenAudioTrack = screenAudioPublication(currentRoom.localParticipant)?.track ?? nativeAudio?.track;
            if (screenAudioTrack) {
              retireRoomTrack(currentRoom, screenAudioTrack);
              void currentRoom.localParticipant.unpublishTrack(screenAudioTrack, screenAudioTrack !== nativeAudio?.track)
                .catch(reportNativeAudioCleanupFailure);
            }
            nativeScreenAudioSession = null;
            void nativeAudio?.stop().catch(reportNativeAudioCleanupFailure);
            void failedVideoSession.stop().then(() => {
              if (screenShareResource === failedShareResource) screenShareResource = null;
              if (failedShareResource.captureSessionId) {
                remoteControl.completeNativeCleanup(failedShareResource.captureSessionId);
              }
            }).catch((error) => {
              reportNativeAudioCleanupFailure(error);
              if (activeRoom.value === currentRoom && screenShareResource === failedShareResource) {
                notice.value = SCREEN_SHARE_STOP_NOTICE;
              }
            });
            revision.value++;
          },
        });
        shareResource = { captureSessionId: null, sourceId, kind, videoSession: nativeVideo,
          captureSettings: selection.captureSettings ? { ...selection.captureSettings } : undefined,
          videoTrack: nativeVideo.track, liveKitTrackId: null, remoteShare: null, quality: selectedQuality, customQuality: selectedCustomQuality,
          audioMode: nativeScreenAudioMode(capabilities?.screenShareAudioCapture), audioChanging: false,
          audioWanted: selection.shareAudio, stopping: false,
          controllerIdentity: selection.controllerIdentity, controlTemporary: selection.controlTemporary };
        screenShareResource = shareResource;
        if (pictureOnly) {
          const resource = shareResource;
          void resolveNativeScreenAudioCapability(capabilitiesPromise).then(({ mode }) => {
            if (screenShareResource !== resource || resource.stopping || resource.audioMode === mode) return;
            resource.audioMode = mode;
            revision.value++;
          });
        }
        videoStartupStartedAt = performance.now();
        capturedTracks = [await nativeVideo.start(sourceId, selection.discoveryId)];
        shareResource.captureSessionId = nativeVideo.captureSessionId ?? null;
        if (!isCurrentTask()) return;
        shareAudioRequested = selection.shareAudio;
      } else {
        // 仅浏览器使用 Chromium 采集；Electron 原生失败不会回退到此路径。
        capturedTracks = await participant.createScreenTracks({
          audio: false,
          contentHint: screenShareContentHint(selectedQuality, selectedCustomQuality),
          resolution: screenShareVideoPreset(selectedQuality, selectedCustomQuality).resolution,
        });
        capturedTracks.forEach(track => pendingBrowserTracks.add(track));
      }
      // 3. 采集期间可能已经离房或取消选择；失效任务不能再发布。
      if (!isCurrentTask() || screenShareSelectionCancelled.value) return;
      // 发布前登记范围，新 SID 默认拒绝；私密画面不能短暂进入全房间白名单。
      capturedTracks.forEach((track) => {
        if (selectedSource?.controllerIdentity) {
          roomTracks?.controllers.set(track, selectedSource.controllerIdentity);
        }
        roomTracks?.eligibleTracks.add(track);
      });
      shareStage = 'publish';
      const publishResults = await Promise.allSettled(capturedTracks.map((track) => {
        if (track.source === Track.Source.ScreenShare || (nativeVideo && track === nativeVideo.track)) {
          const nativeFrame = nativeVideo?.frameDimensions;
          return participant.publishTrack(track, {
            source: Track.Source.ScreenShare,
            videoCodec: 'h264', simulcast: true,
            ...screenSharePublishOptions(selectedQuality, {
              custom: selectedCustomQuality, nativeFrame, trackDimensions: nativeFrame ? undefined : track.dimensions,
            }),
          });
        }
        return participant.publishTrack(track, SCREEN_AUDIO_OPTIONS);
      }));
      const failedPublish = publishResults.find((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failedPublish) throw failedPublish.reason;
      published = true;
      if (!isCurrentTask()) return;
      currentScreenShareQuality.value = selectedQuality;
      currentCustomScreenShareQuality.value = selectedCustomQuality;
      if (nativeVideo && nativeSourceId && nativeVideo.captureSessionId) {
        window.lycanDesktop!.recordScreenShareStartupTiming(nativeVideo.captureSessionId, 'screenVideoPublished',
          performance.now() - videoStartupStartedAt);
        const videoTrackIndex = capturedTracks.findIndex((track) => track === nativeVideo?.track);
        const videoPublishResult = publishResults[videoTrackIndex];
        const publication = videoPublishResult?.status === 'fulfilled' ? videoPublishResult.value : null;
        if (shareResource && screenShareResource === shareResource) {
          shareResource.captureSessionId = nativeVideo.captureSessionId;
          shareResource.liveKitTrackId = publication?.trackSid ?? null;
          // 当前协议把 shareSessionId 映射为采集会话值，代码仍分别记录共享标识和采集标识。
          shareResource.remoteShare = {
            shareId: nativeVideo.captureSessionId,
            captureSessionId: nativeVideo.captureSessionId,
            sourceId: nativeSourceId,
            kind: shareResource.kind,
            liveKitTrackId: shareResource.liveKitTrackId,
          };
        }
      }
      const videoPublication = participant.getTrackPublication(Track.Source.ScreenShare);
      remoteControl.beginShare(currentRoom, videoPublication?.trackSid ?? null);
      shareStage = 'running';
      if (shareResource && !shareResource.stopping && shareResource === screenShareResource) {
        options?.events?.screenShareOutcome?.({ stage: 'published', source: shareResource.kind,
          code: 'published', frames: shareResource.videoSession.readDiagnostics() });
      }
    } catch (error) {
      // 自定义选择器的取消会被 Chromium 以拒绝采集返回；这是正常结束，不能误报为权限或连接故障。
      const targetClosed = error instanceof Error
        && /(?:^|: )captureTargetClosed$/.test(error.message);
      if (isCurrentTask() && !targetClosed
        && !screenShareSelectionCancelled.value) {
        if (!nativeFailureHandled && (enabled || nativeVideoStopFailed)) {
          const source = nativeSourceId?.startsWith('monitor:') ? 'monitor' : nativeSourceId ? 'window' : 'unknown';
          recordShareFailure(shareStage, shareResource?.kind ?? source, error, nativeVideo);
        }
        notice.value = enabled ? captureErrorMessage(error, source)
          : nativeVideoStopFailed
            ? SCREEN_SHARE_STOP_NOTICE
            : '停止屏幕共享时发生问题，请重新连接语音。';
      }
    } finally {
      captureSignal?.removeEventListener('abort', cancelCapture);
      // 4. 失败或旧房间的轨道只由本任务所属房间清理，避免碰到新房间的发布。
      const releaseTracks = enabled && (!published || !isCurrentTask());
      let unpublishing: Promise<void>[] = [];
      if (!releaseTracks) capturedTracks.forEach(track => pendingBrowserTracks.delete(track));
      if (releaseTracks && capturedTracks.length) {
        capturedTracks.forEach((track) => retireRoomTrack(currentRoom, track));
        const participant = currentRoom.localParticipant;
        const publications = [...participant.trackPublications.values()]
          .filter((publication) => publication.track && capturedTracks.includes(publication.track));
        unpublishing = publications.map(async (publication) => {
          const track = publication.track;
          if (!track) return;
          try {
            await participant.unpublishTrack(track, false);
          } catch (error) {
            reportNativeAudioCleanupFailure(error);
          }
        });
        for (const track of capturedTracks) {
          if (!pendingBrowserTracks.delete(track)) continue;
          try {
            track.stop();
          } catch (error) {
            reportNativeAudioCleanupFailure(error);
          }
        }
      }
      if (nativeVideo && releaseTracks) {
        try {
          await nativeVideo.stop();
          if (screenShareResource === shareResource) screenShareResource = null;
        } catch (error) {
          reportNativeAudioCleanupFailure(error);
          if (activeRoom.value === currentRoom && shareResource && screenShareResource === shareResource) {
            shareResource.stopping = true;
            notice.value = SCREEN_SHARE_STOP_NOTICE;
          }
        }
      }
      if (unpublishing.length) await Promise.all(unpublishing);
      operations.delete(source);
      if (activeRoom.value === currentRoom && pendingMedia.value === operations) {
        screenShareStarting.value = false;
        if (enabled) monitorSharePending.value = false;
        screenShareSelectionCancelled.value = false;
      }
      if (activeRoom.value === currentRoom && pendingMedia.value === operations) busySources.value = [...operations];
      revision.value++;
      if (enabled && published && !releaseTracks && isCurrentTask() && shareAudioRequested
          && shareResource && screenShareResource === shareResource) {
        // 画面发布完成才异步接入声音；不占用画面的操作锁，等待声音时仍可停止或切换来源。
        void applyScreenShareAudioEnabled(true);
      }
    }
  }

  async function enableAudioPlayback() {
    const currentRoom = activeRoom.value;
    if (!currentRoom) return;
    try {
      await currentRoom.startAudio();
    } catch {
      if (activeRoom.value === currentRoom) notice.value = '浏览器未允许播放声音，请再次点击“允许播放声音”。';
    }
  }

  function updateListeningState(enabled: boolean, source: MicrophoneStopSource = 'listeningButton'): Promise<void> {
    const currentRoom = activeRoom.value;
    if (!currentRoom || (enabled && status.value !== 'connected')) return Promise.resolve();
    if (listening.value === enabled && microphoneTask?.room === currentRoom) {
      return Promise.all([microphoneTask.promise,
        listeningTask?.room === currentRoom ? listeningTask.promise : Promise.resolve()]).then(() => {});
    }
    listening.value = enabled;
    microphoneVersion++;
    if (!enabled) forbidMicrophone(source);
    return Promise.all([synchronizeMicrophone(), synchronizeListeningAttribute(currentRoom)]).then(() => {});
  }

  function synchronizeListeningAttribute(currentRoom: Room): Promise<void> {
    if (listeningTask?.room === currentRoom) return listeningTask.promise;
    const task = { room: currentRoom, promise: Promise.resolve() };
    listeningTask = task;
    task.promise = (async () => {
      let applied: boolean;
      do {
        applied = listening.value;
        try {
          await currentRoom.localParticipant.setAttributes({ 'lycansync.listening': String(applied) });
        } catch {
          if (activeRoom.value === currentRoom && !microphoneCleanupNotice(currentRoom)) {
            notice.value = '未能通知其他成员你的收听状态。';
          }
        }
      } while (activeRoom.value === currentRoom && applied !== listening.value);
    })().finally(() => { if (listeningTask === task) listeningTask = null; });
    return task.promise;
  }

  function setMicrophoneVoiceMode(mode: 'voice' | 'pushToTalk') {
    microphonePushToTalk = mode === 'pushToTalk';
    nativeMicrophoneSession?.setTransmission(microphonePushToTalk, false);
  }

  function setPushToTalkHeld(held: boolean) {
    nativeMicrophoneSession?.setTransmission(microphonePushToTalk,
      held && microphoneIntent.value && listening.value && status.value === 'connected');
  }

  async function setMicrophoneDeviceId(deviceId: string) {
    if (microphoneDeviceChanging) throw new Error('microphoneDeviceChangeBusy');
    if (deviceId === microphoneInputDeviceId) return;
    const requestRoom = activeRoom.value;
    microphoneDeviceChanging = true;
    microphoneInputDeviceId = deviceId;
    microphoneVersion++;
    forbidMicrophone('deviceChange');
    try {
      // 先禁发并等旧任务回收，不能在切换时重叠打开两支麦克风。
      await synchronizeMicrophone();
      if (requestRoom && activeRoom.value === requestRoom) await applyMicrophoneEnabled(false);
    } finally {
      microphoneDeviceChanging = false;
    }
    if (requestRoom && activeRoom.value === requestRoom) await synchronizeMicrophone();
  }

  async function configureNativeMicrophone(session: NativeMicrophoneAudioSession) {
    const requestRoom = activeRoom.value;
    try {
      await session.configure({ ...microphoneProcessing, inputGain: microphoneInputGain });
    } catch {
      if (requestRoom && activeRoom.value === requestRoom && nativeMicrophoneSession === session) {
        notice.value = '麦克风设置未能应用。';
      }
    }
  }

  function setMicrophoneInputGain(value: number) {
    microphoneInputGain = normalizeAudioVolume(value);
    microphoneProcessor?.setInputGain(microphoneInputGain);
    if (nativeMicrophoneSession) void configureNativeMicrophone(nativeMicrophoneSession);
  }

  async function setMicrophoneProcessing(settings: AudioProcessingSettings) {
    microphoneProcessing = { ...settings };
    microphoneProcessor?.setVoiceEnhancement(settings.voiceEnhancement);
    if (nativeMicrophoneSession) return configureNativeMicrophone(nativeMicrophoneSession);
    const trackRoom = activeRoom.value;
    const track = trackRoom?.localParticipant.getTrackPublication(Track.Source.Microphone)?.track;
    if (!(track instanceof LocalAudioTrack)) return;
    const mediaTrack = track.mediaStreamTrack;
    const isCurrentTrack = () => activeRoom.value === trackRoom
      && trackRoom?.localParticipant.getTrackPublication(Track.Source.Microphone)?.track === track
      && track.mediaStreamTrack === mediaTrack;
    if (notice.value === PROCESSING_RESTART_NOTICE || notice.value === PROCESSING_UNSUPPORTED_NOTICE) notice.value = '';
    try {
      await track.applyConstraints({
        echoCancellation: settings.echoCancellation,
        noiseSuppression: settings.noiseSuppression,
        autoGainControl: settings.autoGainControl,
      });
      if (isCurrentTrack()
        && unappliedCaptureProcessing(settings, track.getSourceTrackSettings()).length > 0) {
        notice.value = PROCESSING_RESTART_NOTICE;
      }
    } catch {
      if (isCurrentTrack()) notice.value = PROCESSING_UNSUPPORTED_NOTICE;
    }
  }

  async function sendEntranceSound(file: File) {
    const currentRoom = activeRoom.value;
    if (!currentRoom || currentRoom.state !== ConnectionState.Connected
      || !isSupportedEntranceSoundType(file.type) || file.size <= 0 || file.size > ENTRANCE_SOUND_MAX_BYTES) return false;
    const destinationIdentities = [...currentRoom.remoteParticipants.keys()].filter(sameGroup);
    if (!destinationIdentities.length) return true;
    try {
      await currentRoom.localParticipant.sendFile(file, {
        topic: ENTRANCE_SOUND_TOPIC,
        mimeType: file.type,
        destinationIdentities,
        compress: false,
      });
      return activeRoom.value === currentRoom;
    } catch {
      if (activeRoom.value === currentRoom) notice.value = '自定义入场音未能发送，其他成员将按各自的提示音设置播放。';
      return false;
    }
  }

  function setRemoteAudioSubscribed(identity: string, subscribed: boolean) {
    remoteAudioSubscriptions.set(accountIdentity(identity), subscribed);
    const participant = activeRoom.value?.remoteParticipants.get(identity);
    if (participant) applyRemoteAudioSubscription(participant);
  }

  async function toggleMedia(source: MediaSource, stopSource: MicrophoneStopSource = 'microphoneButton') {
    const currentRoom = activeRoom.value;
    if (!currentRoom || currentRoom.state !== ConnectionState.Connected) return;
    const enabled = source === Track.Source.Microphone
      ? microphoneEnabled.value || (busySources.value.includes(source) && microphoneIntent.value)
      : Boolean(currentRoom.localParticipant.getTrackPublication(source)?.track);
    if (source === Track.Source.Microphone) await setMicrophoneEnabled(!enabled, stopSource);
    else await setMediaEnabled(source, !enabled);
  }

  async function setScreenShareQuality(quality: ScreenShareQualityId, customQuality = currentCustomScreenShareQuality.value): Promise<boolean> {
    const snapshot = validateCustomScreenShareQuality(customQuality);
    const currentRoom = activeRoom.value;
    const resource = screenShareResource;
    if (!currentRoom || !resource || resource.sourceChanging || screenShareQualityBusy.value || screenShareSourceBusy.value
        || pendingMedia.value.has(Track.Source.ScreenShare)
        || (!resource.videoSession.needsFrameRateRecovery && resource.quality === quality && (quality !== 'custom'
          || (resource.customQuality.resolution === snapshot.resolution && resource.customQuality.fps === snapshot.fps
            && resource.customQuality.bitrateMbps === snapshot.bitrateMbps)))
        || currentRoom.state !== ConnectionState.Connected
        || currentRoom.localParticipant.getTrackPublication(Track.Source.ScreenShare)?.track !== resource.videoTrack) return false;
    screenShareQualityBusy.value = true;
    try {
      await resource.videoSession.configureQuality(quality, snapshot);
      if (activeRoom.value !== currentRoom || screenShareResource !== resource) return false;
      resource.quality = quality;
      resource.customQuality = snapshot;
      currentScreenShareQuality.value = quality;
      currentCustomScreenShareQuality.value = snapshot;
      if (notice.value.startsWith('共享帧率调整失败')) notice.value = '';
      return true;
    } catch (error) {
      if (activeRoom.value === currentRoom && screenShareResource === resource) {
        notice.value = error instanceof Error && error.message === 'nativeVideoConfigurationRollbackFailed'
          ? '画质恢复失败，屏幕共享已停止，请重新开始共享。'
          : '画质未能切换，已保留原画质。';
      }
      return false;
    } finally {
      screenShareQualityBusy.value = false;
    }
  }

  async function changeScreenShareSource(beforeChange?: () => Promise<void>): Promise<boolean> {
    const currentRoom = activeRoom.value;
    const resource = screenShareResource;
    if (resource?.controllerIdentity) {
      notice.value = '私密控制期间不能改为普通共享，请先停止控制后再选择来源。';
      return false;
    }
    const desktop = window.lycanDesktop;
    const selectSource = options?.events?.selectNativeScreenSource;
    if (!desktop || !selectSource || !currentRoom || !resource || resource.sourceChanging || screenShareSourceBusy.value
      || screenShareQualityBusy.value || pendingMedia.value.has(Track.Source.ScreenShare)
      || currentRoom.state !== ConnectionState.Connected) return false;
    screenShareSourceBusy.value = true;
    try {
      // 选择期间保留原共享；只有确认且原房间、采集仍有效时才撤销授权并重建。
      const selection = await selectSource(desktop.getNativeMediaCapabilities());
      if (!selection || activeRoom.value !== currentRoom || screenShareResource !== resource) return false;
      // 旧来源停止后到新采集建立前，主进程暂时没有来源可供判断。
      monitorSharePending.value = selection.sourceId.startsWith('monitor:');
      await beforeChange?.();
      if (activeRoom.value !== currentRoom || screenShareResource !== resource) return false;
      await setMediaEnabled(Track.Source.ScreenShare, false);
      if (activeRoom.value !== currentRoom || currentRoom.state !== ConnectionState.Connected
        || screenShareResource || nativeScreenAudioSession
        || currentRoom.localParticipant.getTrackPublication(Track.Source.ScreenShare)?.track
        || screenAudioPublication(currentRoom.localParticipant)?.track) return false;
      await setMediaEnabled(Track.Source.ScreenShare, true, selection);
      return activeRoom.value === currentRoom && screenShareResource !== null
        && Boolean(currentRoom.localParticipant.getTrackPublication(Track.Source.ScreenShare)?.track);
    } catch (error) {
      if (activeRoom.value === currentRoom) {
        if (screenShareResource === resource) recordShareFailure('selection', 'unknown', error);
        notice.value = captureErrorMessage(error, Track.Source.ScreenShare);
      }
      return false;
    } finally {
      if (activeRoom.value === currentRoom) monitorSharePending.value = false;
      screenShareSourceBusy.value = false;
    }
  }

  function setScreenShareAudioEnabled(enabled: boolean): Promise<boolean> {
    if (screenShareResource?.controlTemporary) {
      notice.value = '远控画面不包含电脑声音，语音通话不受影响。';
      return Promise.resolve(false);
    }
    // 选择新来源期间保留原声音；新画面发布后的自动接入不受该选择器锁阻挡。
    if (screenShareSourceBusy.value) return Promise.resolve(false);
    return applyScreenShareAudioEnabled(enabled);
  }

  async function applyScreenShareAudioEnabled(enabled: boolean, preserveIntent = false): Promise<boolean> {
    const currentRoom = activeRoom.value;
    const resource = screenShareResource;
    const desktop = window.lycanDesktop;
    if (!desktop || !currentRoom || !resource?.captureSessionId || resource.audioChanging || resource.stopping
      || (enabled && applicationAudioBusy.value)
      || resource.controlTemporary || (resource.sourceChanging && !preserveIntent)
      || screenShareQualityBusy.value || pendingMedia.value.has(Track.Source.ScreenShare)
      || currentRoom.state !== ConnectionState.Connected
      || currentRoom.localParticipant.getTrackPublication(Track.Source.ScreenShare)?.track !== resource.videoTrack) return false;
    const operations = pendingMedia.value;
    if (!preserveIntent) resource.audioWanted = enabled;
    const isCurrentTask = () => activeRoom.value === currentRoom && pendingMedia.value === operations
      && screenShareResource === resource && !resource.stopping;
    resource.audioChanging = true;
    notice.value = '';
    let session: NativeScreenAudioSession | null = null;
    let audioTrack: LocalTrack | undefined;
    let published = false;
    let audioStartedAt: number | undefined;
    let audioStartupEndedAt: number | undefined;
    let publishStartedAt: number | undefined;
    let publishMs: number | undefined;
    try {
      const participant = currentRoom.localParticipant;
      const existingTrack = screenAudioPublication(participant)?.track;
      if (!enabled) {
        session = nativeScreenAudioSession;
        if (existingTrack) retireRoomTrack(currentRoom, existingTrack);
        if (nativeScreenAudioSession === session) nativeScreenAudioSession = null;
        const results = await Promise.allSettled([
          session?.stop(),
          existingTrack ? participant.unpublishTrack(existingTrack, existingTrack !== session?.track) : undefined,
        ]);
        const failure = results.find(result => result.status === 'rejected');
        if (failure) throw failure.reason;
        return isCurrentTask();
      }
      if (existingTrack) return true;
      if (nativeScreenAudioSession) throw new Error('nativeAudioStopNotConfirmed');
      if (resource.audioMode === 'unavailable') throw new Error('screenShareAudioUnsupported');
      session = createScreenShareAudioSession(currentRoom, resource, desktop);
      nativeScreenAudioSession = session;
      audioStartedAt = performance.now();
      audioTrack = await session.start(resource.sourceId, resource.captureSessionId);
      if (!isCurrentTask() || nativeScreenAudioSession !== session) return false;
      const roomTracks = tracksByRoom.get(currentRoom);
      publishStartedAt = performance.now();
      await participant.publishTrack(audioTrack, SCREEN_AUDIO_OPTIONS);
      audioStartupEndedAt = performance.now();
      publishMs = audioStartupEndedAt - publishStartedAt;
      if (!isCurrentTask() || nativeScreenAudioSession !== session) return false;
      // 发布失败保留伴奏；发布成功后先确认旧音源停止，再开放新共享声音。
      await stopApplicationAudio();
      if (!isCurrentTask() || nativeScreenAudioSession !== session) return false;
      const publication = [...participant.audioTrackPublications.values()].find(item => item.track === audioTrack);
      if (!publication) throw new Error('screenShareAudioPublicationUnavailable');
      roomTracks?.eligibleTracks.add(audioTrack);
      if (publication.trackSid) roomTracks?.publishedSids.set(audioTrack, publication.trackSid);
      updateTrackSubscriptionPermissions(currentRoom);
      published = true;
      return true;
    } catch (error) {
      audioStartupEndedAt = performance.now();
      if (publishStartedAt !== undefined) publishMs = audioStartupEndedAt - publishStartedAt;
      if (isCurrentTask()) {
        const code = error instanceof Error ? error.message : '';
        if (enabled && (isShareWindowClosed(resource, code) || (session && nativeScreenAudioSession !== session))) return false;
        if (!enabled || code === 'nativeAudioStopNotConfirmed' || code.includes('screenShareAudioAlreadyRunning')) {
          notice.value = '共享声音尚未确认停止，请稍后重试。';
        } else {
          let reason = '共享声音未能开启，请检查声音来源后重试';
          if (code === 'screenShareAudioUnsupported') reason = '当前 Windows 版本不支持共享电脑声音';
          else if (code === 'screenShareAudioTargetUnavailable') {
            reason = resource.audioMode === 'systemMix' ? '默认播放设备不可用或已切换' : '共享声音目标不可用';
          } else if (/(?:^|: )screenShareAudioFormatUnsupported$/.test(code)) reason = '当前系统音频格式暂不支持';
          notice.value = `仅共享画面：${reason}。`;
        }
      }
      return false;
    } finally {
      if (audioStartedAt !== undefined && audioStartupEndedAt !== undefined && session && isCurrentTask()) {
        // 首次声音尝试合并为一条摘要；停止、切房后的迟到结果不补写启动成功。
        desktop.recordScreenShareStartupTiming(resource.captureSessionId, 'screenAudioStartup', audioStartupEndedAt - audioStartedAt, {
          outcome: published ? 'published' : 'failed',
          phase: publishStartedAt !== undefined ? 'publish' : session.startupTiming ? 'graph' : 'capture',
          ...session.startupTiming,
          ...(publishMs !== undefined ? { publishMs } : {}),
        });
      }
      if (enabled && session && (!published || !isCurrentTask())) {
        let unpublishing;
        if (audioTrack) {
          retireRoomTrack(currentRoom, audioTrack);
          const publication = screenAudioPublication(currentRoom.localParticipant);
          if (publication?.track === audioTrack) {
            unpublishing = currentRoom.localParticipant.unpublishTrack(audioTrack, false).catch(reportNativeAudioCleanupFailure);
          }
        }
        try {
          await session.stop();
        } catch (error) {
          reportNativeAudioCleanupFailure(error);
          if (isCurrentTask()) notice.value = '共享声音尚未确认停止，请稍后重试。';
        } finally {
          await unpublishing;
          if (nativeScreenAudioSession === session) nativeScreenAudioSession = null;
        }
      }
      resource.audioChanging = false;
      revision.value++;
    }
  }

  function cancelPendingScreenShareSelection() {
    if (!pendingMedia.value.has(Track.Source.ScreenShare)) return;
    screenShareSelectionCancelled.value = true;
    screenShareStarting.value = false;
    const resource = screenShareResource;
    const currentRoom = activeRoom.value;
    if (resource && currentRoom) {
      resource.stopping = true;
      retireRoomTrack(currentRoom, resource.videoTrack);
    }
  }

  return { revision, speakerRevision, voiceGroups, room, playbackContext, status, joinStage, participants, notice, noticeEvent, needsAudioPlayback, busySources, screenShareActive,
    screenShareStarting, monitorSharePending, startApplicationAudio, stopApplicationAudio, applicationAudioSource, applicationAudioBusy,
    listening, microphoneIntent, microphoneEnabled,
    currentScreenShareQuality, currentCustomScreenShareQuality, screenShareQualityBusy, setScreenShareQuality,
    get screenShareNeedsFrameRateRecovery() { return screenShareResource?.videoSession.needsFrameRateRecovery === true; },
    currentScreenShareAudioMode, screenShareSourceBusy, changeScreenShareSource, setScreenShareAudioEnabled,
    screenShareAudioRestricted,
    remoteControlRequest: remoteControl.request, remoteControlOwner: remoteControl.owner, annotations,
    remoteControlShares: remoteControl.shares, shareTimings: remoteControl.shareTimings, remoteControlActive: remoteControl.active,
    remoteControlAvailable: remoteControl.available, remoteControlPresentations: remoteControl.presentations,
    remoteControlRestoring: remoteControl.restoring,
    remoteControlPending: remoteControl.pending, remoteControlGranting: remoteControl.granting,
    join, leave, toggleMedia, setMediaEnabled, setMicrophoneEnabled, enableAudioPlayback, updateListeningState,
    setMicrophoneVoiceMode, setPushToTalkHeld, setMicrophoneDeviceId, setMicrophoneInputGain, setMicrophoneProcessing, setRemoteAudioSubscribed, sendEntranceSound,
    requestRemoteControl: (identity: string) => remoteControl.requestControl(identity),
    sendRemoteControlInput: (input: RemoteControlInput) => remoteControl.sendInput(input),
    exitRemoteControl: () => remoteControl.exitControl(),
    revokeRemoteControl: () => remoteControl.revokeOwner(),
    discardQueuedRemotePointer: () => remoteControl.discardQueuedPointer(),
    retryRemoteControlCleanup: () => remoteControl.retryCleanup(),
    remoteControlCleanupPending: remoteControl.cleanupPending,
    allowRemoteControl: (sourceId: string, publicVideo: boolean) => remoteControl.allow(sourceId, publicVideo),
    rejectRemoteControl: () => remoteControl.reject(),
    cancelPendingRemoteControl: (identity?: string) => remoteControl.cancelPending(identity),
    cancelPendingScreenShareSelection };
}
