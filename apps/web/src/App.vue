<script setup lang="ts">
import { androidChat, androidVoice, type AndroidVoiceState } from './androidChat';
import MobileVoicePanel from './components/MobileVoicePanel.vue';
import MobileBar from './components/MobileBar.vue';
import './styles/mobile.css';
import { applicationAudioName, screenAudioPublication } from './rtc/applicationAudio';
import { createVoiceGroups, type VoiceGroups } from './rtc/voiceGroups';
import VoiceGroupTabs from './components/VoiceGroupTabs.vue';
import { computed, nextTick, onMounted, onScopeDispose, provide, reactive, ref, shallowReactive, shallowRef, toRaw, watch } from 'vue';
import { useChatActivity } from './chat/useChatActivity';
import { useGroupMessagePrefetch } from './chat/useGroupMessages';
import { ACCOUNT_CACHE, createAccountCache, pruneContentCacheOnLogin } from './cache/localCache';
import { useNotice } from './feedback/useNotice';
import { useInitialLoading } from './profile/useInitialLoading';
import { provideOwnVoiceTime } from './profile/useOwnVoiceTime';
import { ArrowLeft, AudioLines, Copy, CornerUpLeft, Headphones,
  LoaderCircle, LogOut, Minus,
  MessageSquareText, MousePointer2, Settings, Square, UserRound, Users, X } from '@lucide/vue';
import { RemoteAudioTrack, Track, type Participant } from 'livekit-client';
import ParticipantAccompaniment from './components/ParticipantAccompaniment.vue';
import AccompanimentPicker from './components/AccompanimentPicker.vue';
import ParticipantCard from './components/ParticipantCard.vue';
import CallControls from './components/CallControls.vue';
import PersonalStatusCard from './components/PersonalStatusCard.vue';
import RemoteAudio from './components/RemoteAudio.vue';
import IconButton from './components/IconButton.vue';
import SidebarToggle from './components/SidebarToggle.vue';
import GroupRail from './components/GroupRail.vue';
import { useLoadingHint } from './components/useLoadingHint';
import SettingsView from './components/SettingsView.vue';
import AppNotice from './components/AppNotice.vue';
import GroupEntryDialog from './components/GroupEntryDialog.vue';
import DialogTransition from './components/DialogTransition.vue';
import CaptureAccessDialog from './components/CaptureAccessDialog.vue';
import GroupMenu from './components/GroupMenu.vue';
import ViewingConnectionStatus from './components/ViewingConnectionStatus.vue';
import VoiceConnectionTower from './components/VoiceConnectionTower.vue';
import GroupManagementDialog from './components/GroupManagementDialog.vue';
import { updateFileTraffic } from '../electron/chat-pacing.mjs';
import { CHAT_TRANSFERS, createChatTransfers } from './chat/useChatTransfers';
import GroupChat from './components/GroupChat.vue';
import ScreenSharePicker from './components/ScreenSharePicker.vue';
import { motionDurationMs } from './styles/motion';
import { useInlineViewingMotion, useVoiceAvatarMotion } from './viewing/useInlineViewingMotion';
import { observeWindowLayoutRestore } from './viewing/windowLayoutRestore';
import { createGroup, updateGroup, findGroup, findGroups,
  type GroupDetail, type GroupMember, type GroupSummary } from './group/groupApi';
import { useRtcRoom } from './rtc/useRtcRoom';
import { accountIdentity } from './rtc/participantIdentity';
import { currentVoiceSession, type VoiceSession } from './rtc/tokenApi';
import { multiDeviceEnabled } from './auth/multiDevice';
import { screenAnnotationsKey } from './rtc/screenAnnotations';
import { readDesktopAnnotationPreference, readScreenAnnotationPreference, saveDesktopAnnotationPreference, saveScreenAnnotationPreference } from './settings/screenSharePreferences';
import { microphoneTestStopMessage, useMicrophoneTest } from './rtc/useMicrophoneTest';
import { useLocalVoiceActivity } from './rtc/useLocalVoiceActivity';
import { useMicrophoneDevices } from './rtc/useMicrophoneDevices';
import { useAudioOutput } from './rtc/useAudioOutput';
import RecordingLibrary from './components/settings/RecordingLibrary.vue';
import { useRecordingClipExport } from './recording/useRecordingClipExport';
import { useRecentGroups } from './group/useRecentGroups';
import { useGroupOrder } from './group/useGroupOrder';
import RecordingShareDialog from './components/settings/RecordingShareDialog.vue';
import { useRecordingShare, RECORDING_SHARE } from './recording/useRecordingShare';
import { useRecording } from './recording/useRecording';
import type { ScreenShareQualityId } from './rtc/screenShareQuality';
import { readScreenShareViewing } from './rtc/screenShareViewing';
import { useScreenShareSelection } from './rtc/useScreenShareSelection';
import { useRoomSummary } from './rtc/useRoomSummary';
import { requestRoomOccupancies } from './rtc/roomSummaryApi';
import { AUDIO_VOLUME_MAX, type MediaKind } from './rtc/audioPreferences';
import { mediaPlaybackGains } from './rtc/mediaPlaybackMix';
import { setRemotePlaybackVolume } from './rtc/remotePlaybackVolume';
import { useAudioPreferences, type AudioVolumeChange } from './rtc/useAudioPreferences';
import { entranceSoundToFile, loadEntranceSound } from './rtc/entranceSound';
import { useCallSounds } from './rtc/useCallSounds';
import { normalizeVoiceLevel } from './rtc/voiceLevel';
import { useGroupPresences } from './group/useGroupPresences';
import { useOwnPresence } from './presence/useOwnPresence';
import { PRESENCE_STATUS_LABELS } from './presence/presenceApi';
import { readWithRetry } from './auth/readWithRetry';
import { groupCodeFromInput } from './group/groupInvitation';
import type { AccessPreview } from './auth/accountAccess';
import { ApiRequestError, authRequest, joinAndroidVoice, type AuthUser, type ProfileUpdate } from './auth/authApi';
import type { SettingsSectionId } from './settings/settingsSections';
import { usePresenceVisibility } from './settings/usePresenceVisibility';
import { useActivityMappings } from './settings/useActivityMappings';
import { useAudioShortcuts, type VoiceMode } from './settings/useAudioShortcuts';
import { useCallSoundPreferences } from './settings/useCallSoundPreferences';
import ScreenShareWindows from './components/ScreenShareWindows.vue';
import RemoteControlRequest from './components/RemoteControlRequest.vue';
import GroupMembersPanel from './components/GroupMembersPanel.vue';
import { useDiagnosticReport } from './diagnostics/useDiagnosticReport';
import { useVoiceOverlay } from './overlay/useVoiceOverlay';

const props = defineProps<{
  user: AuthUser;
  windowMaximized: boolean;
  saveProfile: (profile: ProfileUpdate) => Promise<AuthUser>;
  startupUpdateWarning?: string;
  interactionBlocked?: boolean;
  serverOrigin: string;
  groupInvitation?: string;
}>();
const emit = defineEmits<{ logout: []; dismissUpdateWarning: []; ready: []; groupInvitationOpened: [] }>();
const accountCache = createAccountCache(props.user.id);
const messagePrefetch = useGroupMessagePrefetch(accountCache);
const cacheCleanup = new AbortController();
void pruneContentCacheOnLogin(props.user.id, cacheCleanup.signal).catch(() => {
  if (!cacheCleanup.signal.aborted) console.warn('login content cache cleanup failed');
});
onScopeDispose(() => { accountCache.dispose(); cacheCleanup.abort(); });
provide(ACCOUNT_CACHE, accountCache);
provideOwnVoiceTime();

const STATUS_LABELS = { idle: '未加入语音', joining: '正在加入语音…', connected: '语音已连接',
  reconnecting: '正在重连语音…', leaving: '正在退出' };
const JOIN_STAGE_LABELS = { microphone: '正在结束麦克风试听…',
  credentials: '正在获取入房凭证…', connecting: '正在连接语音服务器…' };
const GROUP_LIST_REFRESH_INTERVAL_MS = 30_000;
const ROOM_OCCUPANCY_REFRESH_INTERVAL_MS = 5_000;
const ROOM_OCCUPANCY_MAX_AGE_MS = 30_000;
const RECENT_GROUP_DETAILS = 2;
const audioPreferences = useAudioPreferences(props.user.id);
const { inputGain, outputVolume, musicVolume, backgroundMediaVolume, focusedShareVolume, focusedMediaBackground, voiceVolumeBalance } = audioPreferences;
const audioProcessing = audioPreferences.processing;
const callSoundPreferences = useCallSoundPreferences(props.user.id);
const desktop = window.lycanDesktop;
const captureAccessRequestId = ref<string | null>(null);
const removeCaptureAccessListener = desktop?.onCaptureAccessPrompt?.((requestId, open) => {
  if (open) captureAccessRequestId.value = requestId;
  else if (captureAccessRequestId.value === requestId) captureAccessRequestId.value = null;
});
function answerCaptureAccessPrompt(allowed: boolean) {
  const requestId = captureAccessRequestId.value;
  if (!requestId) return;
  captureAccessRequestId.value = null;
  desktop?.answerCaptureAccessPrompt(requestId, allowed);
}
onScopeDispose(() => {
  answerCaptureAccessPrompt(false);
  removeCaptureAccessListener?.();
});
const audioOutput = useAudioOutput(audioPreferences, navigator.mediaDevices, desktop);
const callSounds = useCallSounds(outputVolume, callSoundPreferences, audioOutput);
const { notice: viewerNotice, noticeEvent: viewerNoticeEvent } = useNotice();
const allowScreenAnnotations = ref(false);
try { allowScreenAnnotations.value = readScreenAnnotationPreference(props.user.id); }
catch { viewerNotice.value = '无法读取画面绘制设置，已关闭该权限。'; }
function setAllowScreenAnnotations(enabled: boolean) {
  if (!enabled) allowScreenAnnotations.value = false;
  try {
    saveScreenAnnotationPreference(props.user.id, enabled);
    allowScreenAnnotations.value = enabled;
  } catch {
    viewerNotice.value = enabled ? '画面绘制设置未能保存，请重试。' : '已关闭本次画面绘制，但下次启动可能恢复原设置。';
  }
}
const showDesktopAnnotations = ref(false);
if (desktop) {
  try { showDesktopAnnotations.value = readDesktopAnnotationPreference(props.user.id); }
  catch { viewerNotice.value = '无法读取桌面笔迹设置，已隐藏桌面笔迹。'; }
}
function setShowDesktopAnnotations(visible: boolean) {
  if (!visible) showDesktopAnnotations.value = false;
  try {
    saveDesktopAnnotationPreference(props.user.id, visible);
    showDesktopAnnotations.value = visible;
  } catch {
    viewerNotice.value = visible ? '桌面笔迹设置未能保存，请重试。' : '已隐藏桌面笔迹，但下次启动可能恢复原设置。';
  }
}
const mainWindowVisible = ref(true);
const windowLayout = observeWindowLayoutRestore(window);
watch(mainWindowVisible, visible => visible ? windowLayout.restore() : windowLayout.suspend(), { flush: 'sync' });
onScopeDispose(windowLayout.stop);
let appDisposed = false;
let nativeVisibilityReceived = false;
const removeVisibilityListener = desktop?.onWindowVisibility((visible) => {
  nativeVisibilityReceived = true;
  mainWindowVisible.value = visible;
});
void desktop?.getWindowVisibility().then((visible) => {
  if (!appDisposed && !nativeVisibilityReceived) mainWindowVisible.value = visible;
}).catch(() => { if (!appDisposed) viewerNotice.value = '无法确认主窗口显示状态，请重启客户端。'; });
onScopeDispose(() => { appDisposed = true; removeVisibilityListener?.(); });
const capturePicker = ref<InstanceType<typeof ScreenSharePicker> | null>(null);
let requestedGame: DetectedActivity | null = null;
const captureSelection = useScreenShareSelection({
  desktop, sourcesElement: () => capturePicker.value?.sourcesElement, notice: viewerNotice,
  room: () => rtc.status === 'connected' ? rtc.room : null,
  sharing: () => rtc.screenShareActive, activity: () => currentActivity.value,
});
const { captureRequest, captureSourceType, captureQuality, captureCustomQuality, selectedCaptureSourceId,
  captureFollowGameAvailable, captureSourceNotice, captureAudioCapabilityReady, captureAudioCapabilityFailed,
  captureAudioMode, captureShareAudio, nativeSourceLoading, nativeSourceError, nativeSourceChooserGeneration,
  selectCaptureSource, chooseCaptureSource, refreshVisibleSourceThumbnails, reportRenderedPreviews, updateCaptureShareAudio,
  saveCapturePreferences, preloadCaptureSources, quickShareWaiting, cancelQuickShare,
  preferredAudioMode, preferredShareAudio, refreshShareAudioMode, rememberShareAudio } = captureSelection;
function requestNativeScreenSource(capabilities: Promise<Record<string, { available: boolean; reason: string }>>) {
  return captureSelection.requestNativeScreenSource(capabilities, requestedGame);
}
async function changeScreenShareQuality(quality: ScreenShareQualityId,
  customQuality = localParticipant.value?.isScreenShareEnabled ? rtc.currentCustomScreenShareQuality : captureCustomQuality.value) {
  const snapshot = { ...customQuality };
  const applied = localParticipant.value?.isScreenShareEnabled ? await rtc.setScreenShareQuality(quality, snapshot) : true;
  if (applied) {
    captureQuality.value = quality;
    captureCustomQuality.value = snapshot;
    saveCapturePreferences(quality);
  }
  return applied;
}
async function changeScreenShareAudio(enabled: boolean) {
  const mode = rtc.screenShareActive ? rtc.currentScreenShareAudioMode : preferredAudioMode.value;
  if (!mode || mode === 'unavailable' || (mode === 'systemMix' && !rtc.screenShareActive)) return false;
  if (rtc.screenShareActive && !await rtc.setScreenShareAudioEnabled(enabled)) return false;
  rememberShareAudio(mode, enabled);
  return true;
}
const rtc = reactive(useRtcRoom({
  inputDeviceId: audioPreferences.inputDeviceId.value,
  screenShareQuality: captureQuality.value,
  customScreenShareQuality: captureCustomQuality.value,
  allowScreenAnnotations: () => allowScreenAnnotations.value,
  showDesktopAnnotations: () => showDesktopAnnotations.value,
  annotationAvatar: () => props.user.avatar,
  annotationAvatarFor: identity => participantAvatar(identity),
  inputGain: inputGain.value,
  processing: audioProcessing,
  events: {
    fileTraffic: state => {
      if (desktop?.updateFileTraffic) desktop.updateFileTraffic(state);
      else updateFileTraffic(state);
    },
    beforeMicrophoneChange: (): Promise<void> => microphoneTest.stop(),
    participantJoined: callSounds.participantJoined,
    participantLeft: callSounds.participantLeft,
    participantEntrancePending: callSounds.participantEntrancePending,
    participantEntranceFailed: callSounds.participantEntranceFailed,
    participantEntranceSound: (identity, bytes) => { void callSounds.participantEntranceSound(identity, bytes); },
    screenShareStarted: callSounds.screenShareStarted,
    screenShareStopped: callSounds.screenShareStopped,
    screenShareOutcome: (outcome): void => diagnosticReport.automaticUpload?.recordShareOutcome(outcome),
    disconnected: (reason): void => {
      diagnosticReport.recordRoomDisconnect(reason);
      callSounds.left();
    },
    selectNativeScreenSource: requestNativeScreenSource,
  },
}));
const publishedMicrophoneTrack = computed(() => {
  void rtc.revision;
  if (rtc.status !== 'connected' || !rtc.microphoneEnabled) return undefined;
  const publication = rtc.room?.localParticipant.getTrackPublication(Track.Source.Microphone);
  return publication && !publication.isMuted ? publication.track?.mediaStreamTrack : undefined;
});
const microphoneTest = reactive(useMicrophoneTest({
  preferences: audioPreferences,
  output: audioOutput,
  desktop,
  canStart: () => audioOutput.available.value && rtc.status !== 'joining' && rtc.status !== 'reconnecting'
    && !rtc.busySources.includes(Track.Source.Microphone),
  publishedTrack: () => publishedMicrophoneTrack.value,
}));

watch(() => rtc.remoteControlGranting ? null : rtc.remoteControlRequest?.requestId ?? null,
  (requestId) => desktop?.setRemoteControlRequestNotice(requestId), { flush: 'sync' });
onScopeDispose(() => desktop?.setRemoteControlRequestNotice(null));

provide(screenAnnotationsKey, rtc.annotations);

const microphoneDevices = reactive(useMicrophoneDevices({
  preferences: audioPreferences,
  desktop,
  stopTest: () => microphoneTest.stop(),
  changeInput: (deviceId) => rtc.setMicrophoneDeviceId(deviceId),
  inputLost: async () => {
    const room = rtc.room;
    await rtc.setMicrophoneEnabled(false, 'deviceLost');
    if (room && rtc.room === room) rtc.notice = '所选麦克风已断开，已停止发声。请检查设备或在语音设置中重新选择。';
  },
}));

watch(() => rtc.playbackContext, (context, _, onCleanup) => {
  if (!context) return;
  const binding = audioOutput.bindContext(context);
  void binding.ready.catch(() => {});
  onCleanup(binding.release);
}, { flush: 'sync' });

// 预先恢复被静音成员的订阅策略；之后只有跨越 0% 时才更新网络订阅。
audioPreferences.mutedParticipantIdentities()
  .forEach((identity) => rtc.setRemoteAudioSubscribed(identity, false));
const removeCloseListener = desktop?.onClose(async () => {
  diagnosticReport.beginClose();
  selectCaptureSource(null);
  viewingWindows.value?.closeAll();
  try {
    // 离线通知独立于本机收尾；任一失败时仍等待另一项结束再确认关窗。
    const [offline, released] = await Promise.allSettled([reportOfflineBeforeClose(), releaseSession('shutdown')]);
    if (released.status === 'rejected') throw released.reason;
    if (offline.status === 'rejected') throw offline.reason;
  } finally { desktop.finishClose(); }
});
async function releaseSession(source: 'accountExit' | 'shutdown' = 'accountExit') {
  androidVoice?.leave();
  // 录像封装完成前保留采集与人声管道；最后等待诊断落盘，再允许卸载界面。
  const failures: unknown[] = [];
  for (const stop of [recording.stop, microphoneTest.stop, () => rtc.leave(false, source), diagnosticReport.flush]) {
    try { await stop(); }
    catch (error) { failures.push(error); }
  }
  if (failures.length) throw failures[0];
}
onScopeDispose(() => {
  joinAttempt++;
  viewingWindows.value?.closeAll();
  removeCloseListener?.();
  closeGroupEditor(); management.value = null;
  for (const request of detailRequests.values()) request.abort();
  listRequest.value?.abort();
});
watch(() => rtc.status, (status) => {
  if (status !== 'connected') cancelQuickShare();
  if (status === 'idle') selectCaptureSource(null);
});
const groups = ref<GroupSummary[]>([]);
const recentGroups = useRecentGroups(groups, accountCache, props.user.id);
const transfers = createChatTransfers(props.user, recentGroups.mark, rejectGroupAccess);
provide(CHAT_TRANSFERS, transfers);
onScopeDispose(transfers.dispose);
const selectedGroupId = ref<string | null>(null);
const recordingLibraryContext = ref<{ groupId?: string } | null>(null);
const recordingShare = useRecordingShare(groupId => {
  recordingLibraryContext.value = null;
  previewGroup(groupId);
  if (settingsOpen.value) void closeSettings();
}, () => recordingLibraryContext.value?.groupId === selectedGroup.value?.id ? selectedGroup.value?.id : undefined);
provide(RECORDING_SHARE, recordingShare);
const selectedGroupDetail = ref<GroupDetail | null>(null);
const joinedGroupDetail = ref<GroupDetail | null>(null);
const groupListError = ref('');
const groupDetailFailure = ref<{ groupId: string; message: string; memberRemoved?: boolean } | null>(null);
const groupDetailError = computed(() => {
  const failure = groupDetailFailure.value;
  return failure?.groupId === selectedGroupId.value ? failure.message : '';
});
const managementMembersError = computed(() => {
  if (!groupDetailError.value) return '';
  if (groupDetailFailure.value?.memberRemoved) return groupDetailError.value;
  return management.value?.group.members ? '成员名单更新失败。' : '成员名单加载失败。';
});
const groupError = computed(() => groupDetailError.value || groupListError.value);
const summaryError = ref<string | null>(null);
const groupLoading = ref(false);
const initialGroupsLoaded = ref(false);
const initialChatGroupId = ref<string | null>(null);
const reducedMotionPreference = window.matchMedia?.('(prefers-reduced-motion: reduce)');
const initialLoading = useInitialLoading(() => initialGroupsLoaded.value && !groupLoading.value
  && (!selectedGroupId.value || initialChatGroupId.value === selectedGroupId.value),
  (stage, durationMs) => desktop?.reportStartupTiming?.(stage, durationMs));
watch(initialLoading, loading => { if (!loading) emit('ready'); }, { flush: 'sync' });
const editorOpen = ref(false);
const editingGroup = ref<GroupSummary | null>(null);
const groupEntryInvitation = ref('');
const invitationName = ref('');
const management = ref<{ group: GroupSummary & Partial<Pick<GroupDetail, 'members'>>; mode: 'invite' | 'settings' | 'members' | 'transfer' | 'leave' | 'dissolve' } | null>(null);
const detailRequests = shallowReactive(new Map<string, AbortController>());
const recentGroupDetails = new Map<string, { detail: GroupDetail; revision: number; needsRefresh: boolean }>();
const listRequest = shallowRef<AbortController | null>(null);
let groupEditorGeneration = 0;
const { groupPresences, presenceConnectionLost, presenceSnapshotLoading, refreshGroupPresence, forgetGroupPresence } = useGroupPresences(selectedGroupId,
  () => selectedGroupDetail.value, (groupId, invalidatePending) => loadGroup(groupId, { invalidatePending }), rejectGroupAccess);
const groupSyncRetrying = computed(() => {
  if (groupDetailError.value && selectedGroupId.value) return detailRequests.has(selectedGroupId.value);
  if (groupListError.value) return !!listRequest.value;
  return presenceConnectionLost.value && presenceSnapshotLoading.value;
});
let roomOccupancyRequest: AbortController | null = null;
let joinAttempt = 0;
const visibility = usePresenceVisibility(props.user.id);
const { showActivity, showLastOnline } = visibility;
const ownPresence = useOwnPresence(props.user.id, visibility, desktop);
const { setShowActivity, setShowLastOnline } = ownPresence.device ?? visibility;
const activityVisibilityError = ownPresence.device ? '' : visibility.error;
const { currentActivity, sharedActivity, publicPresenceStatus, personalPresenceLabel,
  presenceMode, presenceReady, presencePreferenceError, presenceSyncing, presenceSyncError,
  sendHeartbeat, changePresenceMode, startPresenceHeartbeat, updateOwnPresenceStatus, prepareLogout, reportOfflineBeforeClose } = ownPresence;
defineExpose({ prepareLogout, releaseSession, logoutImpact, returnToChat });
const currentGame = computed(() => desktop && currentActivity.value?.type === 'GAME' ? currentActivity.value : null);
const gameShareBusy = computed(() => !connected.value || !!captureRequest.value || screenShareLimitReached.value
  || rtc.busySources.includes(Track.Source.ScreenShare) || rtc.screenShareQualityBusy || rtc.screenShareSourceBusy);
async function toggleScreenShare(recordAfterStart = false) {
  const room = rtc.room;
  const wasSharing = rtc.screenShareActive;
  await rtc.toggleMedia(Track.Source.ScreenShare);
  if (!wasSharing && !appDisposed && rtc.room === room && connected.value && rtc.screenShareActive
      && (recordAfterStart || recording.settings.value?.autoRecord)) await recording.start();
}
async function shareCurrentGame() {
  if (!currentGame.value || gameShareBusy.value || rtc.screenShareActive) return;
  viewerNotice.value = '';
  requestedGame = { ...currentGame.value };
  try {
    await toggleScreenShare();
  } finally { requestedGame = null; }
}
async function shareAndRecord() {
  if (!desktop || gameShareBusy.value || rtc.screenShareActive || recording.busy.value) return;
  await toggleScreenShare(true);
}
const activityMappings = useActivityMappings(props.user.id, desktop, undefined, () => currentActivity.value?.selectedExecutable);
const roomOccupancies = ref<Record<string, { participantCount: number; observedAt: number }>>({});
async function refreshRoomOccupancies(force = false) {
  const now = Date.now();
  for (const [groupId, snapshot] of Object.entries(roomOccupancies.value)) {
    if (now - snapshot.observedAt >= ROOM_OCCUPANCY_MAX_AGE_MS) delete roomOccupancies.value[groupId];
  }
  // 周期刷新复用在途请求；明确的离房/网络恢复才取消旧请求，避免慢网络下反复中止。
  if (roomOccupancyRequest && !roomOccupancyRequest.signal.aborted && !force) return;
  roomOccupancyRequest?.abort();
  const request = new AbortController();
  roomOccupancyRequest = request;
  try {
    const result = await requestRoomOccupancies(request.signal);
    if (!request.signal.aborted) {
      const groupIds = new Set(groups.value.map(group => group.id));
      const observedAt = Date.now();
      roomOccupancies.value = Object.fromEntries(result.filter(room => groupIds.has(room.groupId))
        .map(room => [room.groupId, { participantCount: room.participantCount, observedAt }]));
    }
  } catch {
    // RTC 摘要短暂不可用时保留最后一次人数，避免语音提示闪烁。
  } finally {
    if (roomOccupancyRequest === request) roomOccupancyRequest = null;
  }
}

function rememberGroupDetail(detail: GroupDetail) {
  recentGroupDetails.delete(detail.id);
  recentGroupDetails.set(detail.id, { detail, revision: accountCache.revision, needsRefresh: false });
  if (recentGroupDetails.size > RECENT_GROUP_DETAILS) recentGroupDetails.delete(recentGroupDetails.keys().next().value!);
}

function revokeGroupCache(groupId: string) {
  transfers.revokeGroup(groupId);
  forgetChatActivity(groupId);
  detailRequests.get(groupId)?.abort();
  detailRequests.delete(groupId);
  recentGroupDetails.delete(groupId);
  forgetGroupPresence(groupId);
  voicePreview.forget(groupId);
  delete roomOccupancies.value[groupId];
  void accountCache.revokeGroup(groupId);
}

function rejectGroupAccess(groupId: string) {
  if (nativeCall.value?.groupId === groupId) androidVoice?.leave();
  const leavingGroup = joinedGroupId.value === groupId || joiningGroupId.value === groupId;
  if (leavingGroup) leaveVoice();
  revokeGroupCache(groupId);
  groups.value = groups.value.filter(group => group.id !== groupId);
  if (selectedGroupId.value === groupId) {
    selectedGroupDetail.value = null;
    groupLoading.value = false;
    selectedGroupId.value = railGroups.value[0]?.id ?? null;
    if (selectedGroupId.value) void loadGroup(selectedGroupId.value, { preferCache: true });
  }
  if (management.value?.group.id === groupId) management.value = null;
  if (editingGroup.value?.id === groupId) closeGroupEditor();
  if (!leavingGroup) void refreshGroups(false, true, 'remaining');
}

function matchesGroupSummary(detail: GroupDetail, summary: GroupSummary | null | undefined) {
  return !!summary && detail.memberCount === summary.memberCount && detail.updatedAt === summary.updatedAt
    && detail.membersCanInvite === summary.membersCanInvite && detail.membersCanEditProfile === summary.membersCanEditProfile
    && detail.role === summary.role && (detail.suspendedAt ?? null) === (summary.suspendedAt ?? null);
}

async function loadGroup(groupId: string, { preferCache = false, invalidatePending = false, memberRemoved = false } = {}): Promise<void> {
  const cacheRevision = accountCache.revision;
  // 切换预览时，正在加入或已连接的群仍需要这份成员资料。
  for (const [id, pending] of detailRequests) {
    if ((id === groupId && invalidatePending)
        || (id !== groupId && id !== selectedGroupId.value && id !== joinedGroupId.value && id !== joiningGroupId.value)) {
      pending.abort();
      detailRequests.delete(id);
    }
  }
  const previewing = selectedGroupId.value === groupId;
  const entry = recentGroupDetails.get(groupId);
  const cached = entry?.revision === cacheRevision ? entry : null;
  if (cached && invalidatePending) cached.needsRefresh = true;
  if (previewing && selectedGroupDetail.value?.id !== groupId) {
    selectedGroupDetail.value = cached?.detail ?? (joinedGroupDetail.value?.id === groupId ? joinedGroupDetail.value : null);
    if (cached) {
      recentGroupDetails.delete(groupId);
      recentGroupDetails.set(groupId, cached);
    }
  }
  if (previewing) groupLoading.value = !selectedGroupDetail.value;
  if (detailRequests.has(groupId)) return;
  if (preferCache && cached && !cached.needsRefresh && matchesGroupSummary(cached.detail, selectedGroup.value)) return;

  const request = new AbortController();
  detailRequests.set(groupId, request);
  const initialSummary = groups.value.find(group => group.id === groupId);
  if (previewing && !selectedGroupDetail.value) void accountCache.read<GroupDetail>('members', groupId).then(cached => {
    if (request.signal.aborted) return;
    const valid = cached?.id === groupId && Array.isArray(cached.members)
      && cached.members.every(member => member && typeof member.userId === 'string' && typeof member.nickname === 'string');
    if (cached && !valid) void accountCache.discard('members', groupId);
    if (valid && selectedGroupId.value === groupId && groupLoading.value && !selectedGroupDetail.value) {
      selectedGroupDetail.value = { ...cached, ...selectedGroup.value, members: cached.members };
      if (management.value?.group.id === groupId) management.value.group = selectedGroupDetail.value;
    }
  });
  try {
    const detail = await readWithRetry(() => findGroup(groupId, request.signal), () =>
      !request.signal.aborted && management.value?.group.id === groupId
        && (management.value.mode === 'members' || management.value.mode === 'transfer'));
    if (request.signal.aborted) return;
    const summary = groups.value.find(group => group.id === groupId);
    // 列表和详情可同时重试。仅在返回的详情与期间更新的列表冲突时，才需要重新核对。
    if (summary && summary !== initialSummary && !matchesGroupSummary(detail, summary)
        && Date.parse(summary.updatedAt) >= Date.parse(detail.updatedAt)) {
      return loadGroup(groupId, { invalidatePending: true, memberRemoved });
    }
    if (summary && Date.parse(summary.updatedAt) > Date.parse(detail.updatedAt)) return;
    if (accountCache.revision === cacheRevision) rememberGroupDetail(detail);
    if (summary && (!matchesGroupSummary(detail, summary) || detail.suspensionReason !== summary.suspensionReason
        || summary.name !== detail.name || summary.avatar !== detail.avatar || summary.description !== detail.description)) {
      // 群变更通知只刷新详情，菜单和标题也要立即使用这份资料。列表中不保留成员数组。
      const { members, ...updated } = detail;
      groups.value = groups.value.map(group => group.id === groupId ? updated : group);
    }
    if (detail.suspendedAt && (joinedGroupId.value === groupId || joiningGroupId.value === groupId)) leaveVoice();
    if (joinedGroupId.value === groupId || joiningGroupId.value === groupId) joinedGroupDetail.value = detail;
    if (selectedGroupId.value === groupId) {
      selectedGroupDetail.value = detail;
      if (groupDetailFailure.value?.groupId === groupId) groupDetailFailure.value = null;
      if (management.value?.group.id === groupId) management.value.group = detail;
      if (accountCache.revision === cacheRevision) void accountCache.write('members', groupId, detail);
    }
  } catch (error) {
    if (!request.signal.aborted) {
      if (cached) cached.needsRefresh = true;
      if (selectedGroupId.value === groupId) {
        groupDetailFailure.value = memberRemoved
          ? { groupId, memberRemoved, message: '成员已移出，名单更新失败。' }
          : { groupId, message: error instanceof Error && error.name !== 'TypeError' ? error.message : '无法读取群组资料' };
      }
      // 旧预览不覆盖当前提示；若它仍是通话群，失去成员资格仍须正常离房。
      if (error instanceof ApiRequestError && (error.status === 404 || error.status === 403)) {
        rejectGroupAccess(groupId);
      }
    }
  } finally {
    if (detailRequests.get(groupId) === request) detailRequests.delete(groupId);
    if (!request.signal.aborted && selectedGroupId.value === groupId) groupLoading.value = false;
  }
}

function retryGroupDetail() {
  const groupId = selectedGroupId.value;
  if (groupDetailError.value && groupId && !detailRequests.has(groupId)) void loadGroup(groupId);
}

function retryGroupSync() {
  retryGroupDetail();
  if (groupListError.value && !listRequest.value) void refreshGroups(false);
  if (presenceConnectionLost.value && !presenceSnapshotLoading.value) refreshGroupPresence();
}

async function refreshGroups(refreshDetail = true, refreshOccupancy = true, scope: 'all' | 'remaining' = 'all') {
  listRequest.value?.abort();
  const request = new AbortController();
  listRequest.value = request;
  try {
    const previous = toRaw(groups.value);
    const fetched = await findGroups(request.signal, previous);
    if (request.signal.aborted) return;
    if (previous !== toRaw(groups.value)) {
      void refreshGroups(refreshDetail, refreshOccupancy, scope);
      return;
    }
    // 失权后只核对剩余群，避免滞后的列表反复选回刚被拒绝的群。
    const result = scope === 'remaining' ? fetched.filter(group => previous.some(item => item.id === group.id)) : fetched;
    const removed = groups.value.filter(previous => !result.some(group => group.id === previous.id));
    groups.value = result;
    if (nativeCall.value && !result.some(group => group.id === nativeCall.value?.groupId && !group.suspendedAt)) {
      androidVoice?.leave();
    }
    if (joinedGroupId.value && !result.some((group) => group.id === joinedGroupId.value)) leaveVoice();
    if (joiningGroupId.value && !result.some((group) => group.id === joiningGroupId.value)) leaveVoice();
    for (const previous of removed) revokeGroupCache(previous.id);
    accountCache.allowGroups(result.map(group => group.id));
    if (management.value && !result.some((group) => group.id === management.value?.group.id)) management.value = null;
    if (editingGroup.value && !result.some((group) => group.id === editingGroup.value?.id)) closeGroupEditor();
    if (result.length > 0 && refreshOccupancy) void refreshRoomOccupancies();
    else if (result.length === 0) {
      roomOccupancyRequest?.abort();
      roomOccupancies.value = {};
    }
    groupListError.value = '';
    if (!selectedGroupId.value || !result.some((group) => group.id === selectedGroupId.value)) {
      selectedGroupId.value = railGroups.value[0]?.id ?? null;
    }
    if (selectedGroupId.value) {
      const selectedSummary = result.find((group) => group.id === selectedGroupId.value);
      const detail = selectedGroupDetail.value;
      if (refreshDetail || detail?.id !== selectedGroupId.value || !matchesGroupSummary(detail, selectedSummary)) {
        void loadGroup(selectedGroupId.value, { preferCache: !refreshDetail });
      }
    } else selectedGroupDetail.value = null;
  } catch (error) {
    if (!request.signal.aborted) {
      groupListError.value = error instanceof Error && error.name !== 'TypeError' ? error.message : '无法读取群组列表';
    }
  } finally {
    if (!request.signal.aborted) initialGroupsLoaded.value = true;
    if (listRequest.value === request) listRequest.value = null;
  }
}
let groupListRefreshTimer: ReturnType<typeof setInterval> | null = null;
let roomOccupancyRefreshTimer: ReturnType<typeof setInterval> | null = null;
let lastActivationRefreshAt = 0;
function refreshVisibleGroups() {
  if (document.visibilityState === 'hidden' || Date.now() - lastActivationRefreshAt < 2_000) return false;
  lastActivationRefreshAt = Date.now();
  roomSummaryRefreshVersion.value++;
  if (!listRequest.value) void refreshGroups(false);
  // 聚焦可沿用正在读取的成员快照。联网事件仍强制替换断网前的请求。
  if (selectedGroupId.value && !presenceSnapshotLoading.value) refreshGroupPresence();
  return true;
}
function refreshOnActivation() {
  if (!refreshVisibleGroups()) return;
  void updateOwnPresenceStatus();
  void sendHeartbeat();
}
function handleVisibilityChange() {
  refreshOnActivation();
}
onMounted(() => {
  void desktop?.prepareCapture().catch(() => { if (!appDisposed) console.warn('capture preparation request failed'); });
  startPresenceHeartbeat();
  refreshVisibleGroups();
  window.addEventListener('focus', refreshOnActivation);
  window.addEventListener('online', handlePresenceNetworkRestored);
  window.addEventListener('offline', handlePresenceNetworkLost);
  document.addEventListener('visibilitychange', handleVisibilityChange);
  groupListRefreshTimer = setInterval(() => {
    if (document.visibilityState !== 'hidden') void refreshGroups(false, false);
  }, GROUP_LIST_REFRESH_INTERVAL_MS);
  roomOccupancyRefreshTimer = setInterval(() => {
    if (document.visibilityState !== 'hidden') {
      if (groups.value.length > 0) void refreshRoomOccupancies();
    }
  }, ROOM_OCCUPANCY_REFRESH_INTERVAL_MS);
});
watch(selectedGroupId, id => {
  management.value = null;
  if (editingGroup.value && editingGroup.value.id !== id) closeGroupEditor();
});
function handlePresenceNetworkRestored() {
  void updateOwnPresenceStatus();
  void sendHeartbeat();
  roomSummaryRefreshVersion.value++;
  void refreshRoomOccupancies(true);
  if (selectedGroupId.value) refreshGroupPresence();
}
function handlePresenceNetworkLost() {
  presenceConnectionLost.value = true;
}
onScopeDispose(() => {
  window.removeEventListener('focus', refreshOnActivation);
  window.removeEventListener('online', handlePresenceNetworkRestored);
  window.removeEventListener('offline', handlePresenceNetworkLost);
  document.removeEventListener('visibilitychange', handleVisibilityChange);
  roomOccupancyRequest?.abort();
  if (groupListRefreshTimer) clearInterval(groupListRefreshTimer);
  if (roomOccupancyRefreshTimer) clearInterval(roomOccupancyRefreshTimer);
});

function openEditor() {
  management.value = null;
  groupEditorGeneration++;
  editingGroup.value = null;
  editorOpen.value = true;
}

function closeGroupEditor() {
  groupEditorGeneration++;
  editorOpen.value = false;
  editingGroup.value = null;
  groupEntryInvitation.value = '';
  invitationName.value = '';
}

watch(() => [props.groupInvitation, editorOpen.value, management.value, props.interactionBlocked, initialGroupsLoaded.value] as const,
  async ([invitation, editing, managing, blocked, loaded], _, onCleanup) => {
    if (!invitation || editing || managing || blocked || !loaded) return;
    const request = new AbortController();
    onCleanup(() => request.abort());
    try {
      const token = groupCodeFromInput(invitation, props.serverOrigin);
      const preview = await authRequest<AccessPreview>('access/preview', 'POST', { token }, request.signal);
      if (request.signal.aborted) return;
      if (preview.groupId && groups.value.some(group => group.id === preview.groupId)) {
        previewGroup(preview.groupId);
      } else {
        if (!preview.groupId || preview.status !== 'PENDING') throw new Error('群邀请已失效，请索取新链接。');
        groupEntryInvitation.value = invitation;
        invitationName.value = preview.groupName ?? '';
        editorOpen.value = true;
      }
    } catch (cause) {
      if (request.signal.aborted) return;
      viewerNotice.value = cause instanceof Error ? cause.message : '群邀请读取失败，请重新打开。';
    }
    emit('groupInvitationOpened');
  }, { immediate: true });

async function createGroupFromDialog(name: string, description: string, avatar: string) {
  const generation = groupEditorGeneration;
  const editing = editingGroup.value;
  const detail = editing ? await updateGroup(editing, name, description, avatar)
    : await createGroup(name, description, avatar);
  // 写入可能已在服务端完成；旧窗口只放弃更新界面，不能关闭新编辑窗口或再次请求群列表。
  if (!editorOpen.value || generation !== groupEditorGeneration) return;
  applyGroupDetail(detail);
  if (!editing) {
    selectedGroupId.value = detail.id;
    selectedGroupDetail.value = detail;
    groupLoading.value = false;
  }
  closeGroupEditor();
  // 用写入确认后的列表查询替换在途旧查询，弹窗无需等待。
  if (!editing) void refreshGroups(false);
}

function applyGroupDetail(detail: GroupDetail) {
  const current = groups.value.find(group => group.id === detail.id);
  if (current && Date.parse(current.updatedAt) > Date.parse(detail.updatedAt)) return;
  // 保存或管理操作已返回完整资料，同群更早的读取不能再覆盖它。
  detailRequests.get(detail.id)?.abort();
  detailRequests.delete(detail.id);
  rememberGroupDetail(detail);
  groups.value = groups.value.some((group) => group.id === detail.id)
    ? groups.value.map((group) => group.id === detail.id ? detail : group) : [...groups.value, detail];
  if (selectedGroupId.value === detail.id) {
    selectedGroupDetail.value = detail;
    if (groupDetailFailure.value?.groupId === detail.id) groupDetailFailure.value = null;
    groupLoading.value = false;
  }
  if (joinedGroupId.value === detail.id || joiningGroupId.value === detail.id) {
    if (detail.suspendedAt) leaveVoice();
    else joinedGroupDetail.value = detail;
  }
  if (management.value?.group.id === detail.id) management.value.group = detail;
  void accountCache.write('members', detail.id, detail);
}

function onMemberRemoved(groupId: string, userId: string) {
  const detail = selectedGroupDetail.value;
  if (detail?.id !== groupId) return;
  // 移出已提交。先同步本地名单，刷新失败时只需重读群资料。
  const members = detail.members.filter(member => member.userId !== userId);
  applyGroupDetail({ ...detail, members, memberCount: members.length });
  void loadGroup(groupId, { memberRemoved: true });
}

function joinedFromCode(detail: GroupDetail) {
  applyGroupDetail(detail);
  selectedGroupId.value = detail.id;
  selectedGroupDetail.value = detail;
  closeGroupEditor();
}

async function openGroupAction(action: 'edit' | NonNullable<typeof management.value>['mode']) {
  const groupId = selectedGroupId.value;
  if (!groupId) return;
  management.value = null;
  const summary = selectedGroup.value;
  if (!summary || summary.id !== groupId) return;
  if (action === 'edit') {
    groupEditorGeneration++;
    // 保留编辑起点以判断用户改了哪些字段，授权则跟随当前群的最新状态。
    editingGroup.value = summary;
    editorOpen.value = true;
    return;
  }
  const detail = selectedGroupDetail.value;
  management.value = { group: detail?.id === groupId ? { ...detail, ...summary } : summary, mode: action };
  // 首次打开复用当前群的成员请求，窗口可在请求完成前关闭或搜索。
  const needsMembers = action === 'members' || action === 'transfer';
  if (needsMembers && (!management.value.group.members || groupDetailError.value) && !groupLoading.value) {
    if (groupDetailFailure.value?.groupId === groupId) groupDetailFailure.value = null;
    await loadGroup(groupId);
  }
}

const joinedGroupId = ref<string | null>(null);
const locallyLeftVoiceGroupId = ref<string | null>(null);
let leavingIdentity = '';
const roomSummaryRefreshVersion = ref(0);
const joiningGroupId = ref<string | null>(null);
const pendingSwitchGroupId = ref<string | null>(null);
const previousVoice = ref<VoiceSession>();
const listening = computed(() => rtc.listening);
const settingsOpen = ref(false);
const settingsPresented = ref(false);
const settingsView = ref<InstanceType<typeof SettingsView> | null>(null);
// 覆盖只影响绘制；保留聊天和观看尺寸，视频需求由各个观看位置单独控制。
const settingsCovered = ref(false);
const chatWindowFocused = ref(document.hasFocus());
function syncChatWindowFocus() { chatWindowFocused.value = document.hasFocus() && document.visibilityState !== 'hidden'; }
window.addEventListener('focus', syncChatWindowFocus);
window.addEventListener('blur', syncChatWindowFocus);
document.addEventListener('visibilitychange', syncChatWindowFocus);
onScopeDispose(() => {
  window.removeEventListener('focus', syncChatWindowFocus);
  window.removeEventListener('blur', syncChatWindowFocus);
  document.removeEventListener('visibilitychange', syncChatWindowFocus);
});
const narrowWindow = window.matchMedia(androidChat ? '(max-width: 739px), (max-height: 539px)' : '(max-width: 600px)');
const compactLayout = ref(narrowWindow.matches);
const mobilePanel = ref<InstanceType<typeof MobileVoicePanel>>();
const mobileFocus = ref<string>();
const mobileHeight = ref<number>();
const mobileMuted = ref(false);
const drawer = ref<'groups' | 'members' | 'call'>();
const membersOpen = computed(() => drawer.value === 'members');
function returnToChat() {
  if (!drawer.value) return mobilePanel.value?.back() ?? false;
  drawer.value = undefined;
  return true;
}
let startTouch: Touch | undefined;
function startSwipe(event: TouchEvent) {
  startTouch = androidChat && compactLayout.value && event.touches.length === 1
    && !(event.target as Element).closest('button, input, textarea, a, video, [contenteditable], [role="dialog"], .voice-panel, .mobile-panel')
    ? event.touches[0] : undefined;
}
function finishSwipe(event: TouchEvent) {
  const start = startTouch;
  startTouch = undefined;
  if (!start || event.changedTouches[0]?.identifier !== start.identifier || personalMenuOpen.value || profileCardsBlocked.value) return;
  const dx = event.changedTouches[0].clientX - start.clientX;
  if (Math.abs(dx) < 72 || Math.abs(dx) < Math.abs(event.changedTouches[0].clientY - start.clientY) * 2) return;
  if (!drawer.value) drawer.value = dx > 0 ? 'groups' : selectedGroup.value ? 'members' : undefined;
  else if (drawer.value === (dx > 0 ? 'members' : 'groups')) returnToChat();
}
function syncLayout() {
  compactLayout.value = narrowWindow.matches;
  drawer.value = undefined;
}
narrowWindow.addEventListener('change', syncLayout);
onScopeDispose(() => narrowWindow.removeEventListener('change', syncLayout));
watch(selectedGroupId, () => { drawer.value = undefined; });
const readingGroup = computed(() => chatWindowFocused.value && mainWindowVisible.value && !initialLoading.value && !drawer.value
  && !settingsOpen.value && !settingsPresented.value && !props.interactionBlocked ? selectedGroupId.value : null);
const chatNoticeTarget = ref<{ groupId: string; messageId: string }>();
watch(selectedGroupId, id => {
  if (chatNoticeTarget.value?.groupId !== id) chatNoticeTarget.value = undefined;
});
const { unread: unreadGroups, snapshots: chatSnapshots, forgetGroup: forgetChatActivity,
  notifications: groupNotifications, setNotificationMode } = useChatActivity({ desktop,
  monitorSharePending: () => rtc.monitorSharePending,
  playMessageSound: callSounds.messageReceived,
  getReadingGroup: () => readingGroup.value,
  getGroupName: groupId => groups.value.find(group => group.id === groupId)?.name,
  openGroup: (groupId, messageId) => { void openChatFromNotice(groupId, messageId); },
});
const personalMenuOpen = ref(false);
const memberSidebarCollapsed = ref(false);
const hideMemberSidebar = computed(() => selectedGroupId.value !== null
  && (compactLayout.value ? !membersOpen.value : memberSidebarCollapsed.value));
watch(hideMemberSidebar, hidden => { if (hidden) personalMenuOpen.value = false; });
const readingSettingsDocument = computed(() => settingsView.value?.readingDocument === true);
const profileCardsBlocked = computed(() => Boolean(props.interactionBlocked || settingsOpen.value || !mainWindowVisible.value
  || editorOpen.value || management.value || captureRequest.value || pendingSwitchGroupId.value || rtc.remoteControlRequest));
const personalCardActive = computed(() => settingsOpen.value
  ? Boolean(settingsView.value)
    && !settingsView.value?.interactionBlocked && !settingsView.value?.leaving
  : !profileCardsBlocked.value && (androidChat ? !drawer.value : !hideMemberSidebar.value));
function toggleMemberSidebar() {
  memberSidebarCollapsed.value = !memberSidebarCollapsed.value;
}
watch(profileCardsBlocked, blocked => { if (blocked) personalMenuOpen.value = false; });
watch(readingSettingsDocument, reading => {
  if (reading) personalMenuOpen.value = false;
});
const recording = useRecording({
  track: () => rtc.room?.localParticipant.getTrackPublication(Track.Source.ScreenShare)?.track?.mediaStreamTrack,
  canStart: () => rtc.screenShareActive && !rtc.screenShareAudioRestricted && !rtc.screenShareQualityBusy
    && !rtc.screenShareSourceBusy && !rtc.busySources.includes(Track.Source.ScreenShare),
  voices: (settings) => {
    void rtc.revision;
    const tracks: { track: MediaStreamTrack; gain: number }[] = [];
    const room = rtc.room;
    if (!room) return tracks;
    if (settings.microphone && rtc.microphoneIntent && rtc.microphoneEnabled) {
      const publication = room.localParticipant.getTrackPublication(Track.Source.Microphone);
      if (publication?.track && !publication.isMuted) tracks.push({ track: publication.track.mediaStreamTrack, gain: 1 });
    }
    if (settings.friends && rtc.listening) {
      for (const participant of room.remoteParticipants.values()) {
        const publication = participant.getTrackPublication(Track.Source.Microphone);
        const track = publication?.track;
        const gain = remotePlaybackVolume(participant.identity);
        if (track instanceof RemoteAudioTrack && publication?.isSubscribed && !publication.isMuted && gain > 0) {
          tracks.push({ track: track.mediaStreamTrack, gain: Math.min(gain, track.getVolume()) });
        }
      }
    }
    return tracks;
  },
});
async function toggleRecording() {
  if (recording.busy.value) return;
  if (recording.active.value) await recording.stop();
  else await recording.start();
}
const singlePaneSettings = computed(() => androidChat && compactLayout.value);
const settingsSection = ref<SettingsSectionId | null>('account');
watch(singlePaneSettings, single => {
  if (!single && settingsSection.value === null) settingsSection.value = 'account';
});
const hasRecordings = ref<boolean | null>(null);
let recordingLibraryRevision = 0;
async function refreshRecordingAvailability() {
  if (!desktop) return;
  const revision = ++recordingLibraryRevision;
  try {
    const available = await desktop.hasAvailableRecording();
    if (!appDisposed && revision === recordingLibraryRevision) hasRecordings.value = available;
  } catch (error) {
    if (!appDisposed && revision === recordingLibraryRevision) {
      hasRecordings.value = null;
      console.warn('[recording-library] availability check failed', error);
    }
  }
}
watch(personalMenuOpen, open => { if (open) void refreshRecordingAvailability(); });
const appNotice = ref<{ id: number; message: string; kind?: 'success'; source: string; recordingSaved?: boolean } | null>(null);
let appNoticeId = 0;
function showAppNotice(message: string, source: string, kind?: 'success') {
  appNotice.value = { id: ++appNoticeId, message, source, kind };
}
const clipExport = useRecordingClipExport((message, kind) => showAppNotice(message, 'clipExport', kind));
function dismissAppNotice() {
  if (appNotice.value?.source === 'update') emit('dismissUpdateWarning');
  appNotice.value = null;
}
watch(() => rtc.noticeEvent, event => { if (event) showAppNotice(event.message, 'rtc'); }, { immediate: true });
watch(viewerNoticeEvent, event => { if (event) showAppNotice(event.message, 'viewer'); }, { immediate: true });
watch(recording.noticeEvent, event => {
  if (event && (!settingsOpen.value || settingsSection.value !== 'recording')) showAppNotice(event.message, 'recording');
});
watch(audioOutput.notice, message => {
  if (message && (!settingsOpen.value || settingsSection.value !== 'audio')) showAppNotice(message, 'audioOutput');
}, { flush: 'sync' });
watch(audioPreferences.persistenceError, message => {
  if (message && (!settingsOpen.value || settingsSection.value !== 'audio')) showAppNotice(message, 'audioPreferences');
  else if (!message && appNotice.value?.source === 'audioPreferences') dismissAppNotice();
});
watch([settingsOpen, settingsSection], () => {
  if (settingsOpen.value && ((settingsSection.value === 'audio'
      && (appNotice.value?.source === 'audioOutput' || appNotice.value?.source === 'audioPreferences'))
      || (settingsSection.value === 'recording' && appNotice.value?.source === 'recording' && !appNotice.value.kind))) {
    dismissAppNotice();
  }
});
watch(recording.successNotice, notice => {
  if (!notice) return;
  if (notice.saved) { recordingLibraryRevision++; hasRecordings.value = true; }
  showAppNotice(notice.message, 'recording', 'success');
  appNotice.value!.recordingSaved = notice.saved;
});
watch(() => props.startupUpdateWarning, message => { if (message) showAppNotice(message, 'update'); }, { immediate: true });
const settingsReturnFocus = ref<HTMLElement | null>(null);
const viewingWindows = ref<InstanceType<typeof ScreenShareWindows> | null>(null);
const viewingTarget = ref<HTMLElement | null>(null);
const voicePreviewTarget = ref<HTMLElement | null>(null);
const voiceSurface = computed(() => viewingTarget.value ?? voicePreviewTarget.value);
const voicePanelMotion = useInlineViewingMotion(voiceSurface, () => viewingWindows.value?.inlineExpanded ?? false,
  () => viewingWindows.value?.resizing ?? false);
const viewerInputBlocked = computed(() => Boolean(props.interactionBlocked || settingsOpen.value || editorOpen.value
  || management.value || captureRequest.value || pendingSwitchGroupId.value || rtc.remoteControlRequest || rtc.status !== 'connected'));
watch(viewerInputBlocked, (blocked) => { if (blocked) viewingWindows.value?.disarmAll(); }, { flush: 'sync' });
const departingGroupId = ref<string | null>(null);
const callbarLeaving = ref(false);

async function openSettings(section: SettingsSectionId | null, event: Event | HTMLElement) {
  if (settingsOpen.value) { await settingsView.value?.selectSection(section); return; }
  settingsReturnFocus.value = event instanceof HTMLElement ? event
    : event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
  settingsSection.value = section;
  settingsPresented.value = true;
  settingsOpen.value = true;
  await nextTick();
  document.querySelector<HTMLElement>('.settings-header h1')?.focus();
}

async function openSavedRecordings(event: MouseEvent) {
  const noticeId = appNotice.value?.id;
  await openSettings('recording', event);
  if (appDisposed || !settingsOpen.value || settingsSection.value !== 'recording'
      || settingsView.value?.interactionBlocked || settingsView.value?.leaving) return;
  recordingLibraryContext.value = {};
  if (appNotice.value?.id === noticeId) dismissAppNotice();
}

async function closeSettings() {
  // 停止会立即撤销试听资格；资源收尾与退场并行，不能让原生停止等待挡住动画。
  const stopped = microphoneTest.stop();
  settingsOpen.value = false;
  await nextTick();
  settingsReturnFocus.value?.focus();
  try { await stopped; }
  catch (error) { if (!appDisposed) viewerNotice.value = microphoneTestStopMessage(error); }
}

async function finishSettingsLeave() {
  if (settingsOpen.value) return;
  const target = settingsReturnFocus.value;
  const restoreFocus = document.activeElement === target || document.activeElement === document.body;
  settingsPresented.value = false;
  await nextTick();
  if (settingsOpen.value) return;
  // 移回同一名片会让浏览器丢失焦点；用户已经操作其他区域时不再抢回焦点。
  if (restoreFocus && target?.isConnected) target.focus();
  settingsReturnFocus.value = null;
}

const selectedGroup = computed(() => groups.value.find((group) => group.id === selectedGroupId.value) ?? null);
const { railGroups, moveGroup } = useGroupOrder(groups, props.serverOrigin, props.user.id, message => showAppNotice(message, 'group'));
const groupOffset = ref(0);
watch(selectedGroupId, (next, previous) => {
  const index = (id: string | null) => railGroups.value.findIndex(group => group.id === id);
  const from = index(previous);
  const to = index(next);
  groupOffset.value = from < 0 || to < 0 ? 0 : 8 * Math.sign(to - from);
});
const joinedGroup = computed(() => groups.value.find((group) => group.id === joinedGroupId.value) ?? null);
// 安卓所有媒体使用前台服务的同一间房。切群可保留观看选择，但不能跨通话或换源恢复。
const mobileGroups = shallowRef<VoiceGroups | null>(null);
const voiceGroups = computed(() => androidChat ? mobileGroups.value : rtc.voiceGroups);
watch(() => voiceGroups.value?.error, message => { if (message) showAppNotice(message, 'rtc'); });
const nativeCall = shallowRef<AndroidVoiceState | null>(null);
const mobileMembers = computed(() => {
  const rooms = mobileGroups.value;
  const members = nativeCall.value?.members ?? [];
  return rooms ? members.filter(person => (rooms.membership[person.identity] ?? 0) === rooms.selected) : members;
});
watch(() => mobileGroups.value?.selected, () => { mobileFocus.value = undefined; });
if (androidVoice) {
  const update = (event: Event) => {
    const state = (event as CustomEvent<AndroidVoiceState>).detail;
    if (state.phase !== 'connected' || nativeCall.value?.groupId !== state.groupId) {
      mobileMuted.value = false;
      mobileHeight.value = undefined;
      mobileFocus.value = undefined;
    } else if (mobileFocus.value && !state.members.some(person => person.screen === mobileFocus.value)) {
      mobileFocus.value = undefined;
    }
    const self = state.phase === 'connected' && state.members.find(person => person.self);
    if (!self || !state.groupId || !state.participantSid) {
      mobileGroups.value = null;
    } else {
      if (!mobileGroups.value || nativeCall.value?.participantSid !== state.participantSid) {
        mobileGroups.value = createVoiceGroups(self.identity, state.groupId, () => nativeCall.value?.participantSid ?? '');
      }
      if (state.voiceGroups !== nativeCall.value?.voiceGroups || !mobileGroups.value.version) {
        mobileGroups.value.sync(state.voiceGroups);
      }
    }
    nativeCall.value = state.phase === 'idle' ? null : state;
    if (!nativeCall.value) {
      pendingSwitchGroupId.value = null;
      if (drawer.value === 'call') returnToChat();
    }
    if (state.screenFailed) mobilePanel.value?.closeScreen();
    if (state.notice) showAppNotice(state.notice, 'rtc');
  };
  window.addEventListener('lycan:voice', update);
  onMounted(() => androidVoice?.sync());
  onScopeDispose(() => {
    window.removeEventListener('lycan:voice', update);
    androidVoice?.leave();
  });
}
const callbarGroup = computed(() => joinedGroup.value
  ?? groups.value.find(group => group.id === nativeCall.value?.groupId)
  ?? groups.value.find((group) => group.id === joiningGroupId.value)
  ?? groups.value.find((group) => group.id === departingGroupId.value)
  ?? null);
const callbarConnection = computed(() => nativeCall.value?.phase ?? (callbarLeaving.value ? 'leaving'
  : joiningGroupId.value && rtc.status === 'idle' ? 'joining' : rtc.status));
const showJoinStage = useLoadingHint(() => callbarConnection.value === 'joining' && Boolean(rtc.joinStage));
const callbarJoinDetail = computed(() => showJoinStage.value && rtc.joinStage ? JOIN_STAGE_LABELS[rtc.joinStage] : '');
const pendingSwitchGroup = computed(() => groups.value.find((group) => group.id === pendingSwitchGroupId.value) ?? null);
const localParticipant = computed(() => rtc.room?.localParticipant);
const memberVolumes = computed(() => {
  void rtc.revision;
  return rtc.participants.filter(participant => participant !== localParticipant.value)
    .map(participant => ({ identity: participant.identity, name: participant.name || participant.identity,
      volume: participantVolume(participant.identity) }));
});
const sharingAudio = computed(() => {
  void rtc.revision;
  return Boolean(localParticipant.value && screenAudioPublication(localParticipant.value)?.track);
});
const connected = computed(() => rtc.status === 'connected');
const pausedPreviewIdentities = ref<string[]>([]);
watch([() => rtc.room, () => rtc.status], ([room, status], [previousRoom, previousStatus], onCleanup) => {
  if (!room || room !== previousRoom || status === 'idle') pausedPreviewIdentities.value = [];
  if (!room) return;
  if (status === 'reconnecting') {
    // 卡片卸载前记住实际可见的共享，恢复时先给这些画面分配带宽。
    const visible: string[] = [], others: string[] = [];
    for (const participant of room.remoteParticipants.values()) {
      const publication = participant.getTrackPublication(Track.Source.ScreenShare);
      if (!publication) continue;
      const viewing = readScreenShareViewing(publication);
      (viewing?.visibleViews ? visible : others).push(participant.identity);
    }
    pausedPreviewIdentities.value = [...visible, ...others];
  } else if (status === 'connected' && room === previousRoom && previousStatus === 'reconnecting') {
    // 只分批恢复缩略图；聚焦和弹出观看沿用独立的观看需求。
    function resumeNext() {
      while (pausedPreviewIdentities.value.length) {
        const identity = pausedPreviewIdentities.value.shift()!;
        if (room?.remoteParticipants.get(identity)?.isScreenShareEnabled) break;
      }
      if (pausedPreviewIdentities.value.length) timer = setTimeout(resumeNext, 2_000);
    }
    let timer: ReturnType<typeof setTimeout>;
    if (pausedPreviewIdentities.value.length) timer = setTimeout(resumeNext, 1_000);
    onCleanup(() => clearTimeout(timer));
  }
}, { flush: 'sync' });
const microphoneBusy = computed(() => rtc.busySources.includes(Track.Source.Microphone));
const preparingMicrophone = computed(() => connected.value && listening.value && microphoneBusy.value
  && rtc.microphoneIntent && !rtc.microphoneEnabled);
watch(() => connected.value ? rtc.room : null, (room, _, onCleanup) => {
  if (!desktop || !room) return;
  const capabilities = desktop.getNativeMediaCapabilities?.();
  if (capabilities) void refreshShareAudioMode(capabilities);
  // 避开入房建链与声音初始化；这里只准备图形环境，不创建采集来源。
  const timer = setTimeout(() => {
    void desktop.prepareCapture(true).catch(() => console.warn('capture graphics preparation failed'));
  }, 1000);
  onCleanup(() => clearTimeout(timer));
});
const showingJoinedGroup = computed(() => joinedGroupId.value !== null && selectedGroupId.value === joinedGroupId.value);
useVoiceAvatarMotion(voiceSurface, () => showingJoinedGroup.value, () => selectedGroupId.value);
const nativeHere = computed(() => nativeCall.value?.phase === 'connected' && nativeCall.value.groupId === selectedGroupId.value);
const voicePreview = useRoomSummary(selectedGroupId, computed(() => !showingJoinedGroup.value && !nativeHere.value),
  (message) => { summaryError.value = message; }, roomSummaryRefreshVersion, (groupId, summary) => {
    if (locallyLeftVoiceGroupId.value === groupId
      && !summary.participants.some(participant => participant.participantIdentity === leavingIdentity)) {
      locallyLeftVoiceGroupId.value = null;
    }
  });
const roomSummary = computed(() => {
  const summary = voicePreview.summary.value;
  if (!summary || locallyLeftVoiceGroupId.value !== selectedGroupId.value) return summary;
  // 离房清理和服务端成员移除可能尚未完成，本机不能用旧快照重新显示自己在语音中。
  const participants = summary.participants.filter((participant) => participant.participantIdentity !== leavingIdentity);
  return { participantCount: participants.length, participants };
});
function roomOccupancyCount(groupId: string) {
  const snapshot = roomOccupancies.value[groupId];
  return snapshot && Date.now() - snapshot.observedAt < ROOM_OCCUPANCY_MAX_AGE_MS ? snapshot.participantCount : null;
}
const previewCount = computed(() => roomSummary.value?.participantCount
  ?? (selectedGroupId.value && !summaryError.value && !groupError.value ? roomOccupancyCount(selectedGroupId.value) ?? 0 : 0));
const groupHasVoiceActivity = (groupId: string): boolean | null => {
  if (joinedGroupId.value === groupId) return true;
  if (selectedGroupId.value === groupId && roomSummary.value) return roomSummary.value.participantCount > 0;
  const count = roomOccupancyCount(groupId);
  return count === null ? null : count > 0;
};
const currentMembers = computed(() => joinedGroupDetail.value?.members ?? []);
const memberOnlineStatus = (member: Pick<GroupMember, 'userId'>) => {
  if (member.userId === props.user.id) return publicPresenceStatus.value;
  return groupPresences.value[member.userId]?.status ?? null;
};
const memberActivity = (member: Pick<GroupMember, 'userId'>) => {
  const activity = member.userId === props.user.id
    ? sharedActivity.value
    : (groupPresences.value[member.userId]?.activityType === 'GAME' || groupPresences.value[member.userId]?.activityType === 'MUSIC')
      && groupPresences.value[member.userId]?.activityName
      && groupPresences.value[member.userId]?.activityStartedAt
      ? { type: groupPresences.value[member.userId].activityType!, name: groupPresences.value[member.userId].activityName!,
          startedAt: groupPresences.value[member.userId].activityStartedAt! }
      : null;
  if (memberOnlineStatus(member) === 'OFFLINE' || !activity) return null;
  return { type: activity.type, text: activity.type === 'MUSIC' ? `正在听 ${activity.name}` : `正在玩 ${activity.name}`,
    startedAt: activity.type === 'GAME' ? activity.startedAt : undefined };
};
const personalActivityStatus = computed(() => memberActivity({ userId: props.user.id }));
const orderedMembers = computed(() => {
  const members = selectedGroupDetail.value?.members ?? [];
  return [...members.filter((member) => memberOnlineStatus(member) !== 'OFFLINE'),
    ...members.filter((member) => memberOnlineStatus(member) === 'OFFLINE')];
});
const memberStatusLabel = (member: GroupMember) => {
  const status = memberOnlineStatus(member);
  const activity = memberActivity(member);
  const label = status ? PRESENCE_STATUS_LABELS[status] : '状态未同步';
  return activity ? `${label} · ${activity.text}` : label;
};
const participantAvatar = (identity: string) => accountIdentity(identity) === `user-${props.user.id}` ? props.user.avatar
  : currentMembers.value.find((member) => `user-${member.userId}` === accountIdentity(identity))?.avatar ?? '';
const previewParticipantName = (identity: string, displayName: string) =>
  selectedGroupDetail.value?.members.find((member) => `user-${member.userId}` === accountIdentity(identity))?.nickname ?? displayName;
const previewParticipantAvatar = (identity: string) =>
  selectedGroupDetail.value?.members.find((member) => `user-${member.userId}` === accountIdentity(identity))?.avatar ?? '';
const groupParticipants = computed(() => showingJoinedGroup.value ? rtc.participants : []);
const activeScreenShareCount = computed(() => {
  void rtc.revision;
  return rtc.participants.filter((participant) => participant.isScreenShareEnabled).length;
});
const remoteControlCanRequest = (identity: string) => rtc.remoteControlAvailable[identity] === true;
const remoteControlPlaceholder = (identity: string) => {
  const presentation = rtc.remoteControlPresentations[identity];
  if (!presentation || presentation.public || presentation.identity === rtc.room?.localParticipant.identity) return '';
  return '正在被 ' + previewParticipantName(presentation.identity,
    rtc.participants.find(participant => participant.identity === presentation.identity)?.name || presentation.identity) + ' 控制中';
};
const remoteControlIsPending = (identity: string) => rtc.remoteControlPending?.identity === identity;
const remoteControlIsActive = (identity: string) => rtc.remoteControlActive?.identity === identity;
const controlActionLabel = (identity: string) => remoteControlIsActive(identity) ? '退出远程控制'
  : remoteControlIsPending(identity) ? '取消远程控制申请' : '请求远程控制';
// 测试期的客户端软限制，不代表服务端并发容量；后续按实测逐步移除。
const screenShareLimitReached = computed(() => activeScreenShareCount.value >= 8 && !localParticipant.value?.isScreenShareEnabled);
watch(() => [joinedGroupId.value, joiningGroupId.value, rtc.status, rtc.room], () => {
  if (joinedGroupId.value && rtc.status === 'idle' && rtc.room === null && joiningGroupId.value === null) {
    departingGroupId.value = joinedGroupId.value;
    callbarLeaving.value = true;
    joinedGroupId.value = null;
  }
});
watch(callbarLeaving, (leaving, _, onCleanup) => {
  if (!leaving) return;
  const finish = () => {
    callbarLeaving.value = false;
    departingGroupId.value = null;
  };
  const duration = motionDurationMs(getComputedStyle(document.documentElement).getPropertyValue('--motion-callbar-duration'));
  if (!duration || reducedMotionPreference?.matches) { finish(); return; }
  const timer = setTimeout(finish, duration);
  reducedMotionPreference?.addEventListener('change', finish);
  onCleanup(() => {
    clearTimeout(timer);
    reducedMotionPreference?.removeEventListener('change', finish);
  });
});
function audible(identity: string) {
  return rtc.voiceGroups?.sameGroup(identity) ?? false;
}
const remoteAudioTracks = computed(() => rtc.participants
  .filter(participant => participant !== localParticipant.value && audible(participant.identity))
  .flatMap(participant => [...participant.audioTrackPublications.values()].flatMap(publication => {
    const { track, source } = publication;
    if (!(track instanceof RemoteAudioTrack) || (source !== Track.Source.Microphone && source !== Track.Source.ScreenShareAudio)) return [];
    return [{ participantIdentity: participant.identity, source, track, publication }];
  })));
const remoteMediaTracks = computed(() => remoteAudioTracks.value
  .filter(item => item.source === Track.Source.ScreenShareAudio)
  .map(({ participantIdentity, track, publication }) => {
    const kind: MediaKind = applicationAudioName(publication) ? 'music' : 'share';
    return { participantIdentity, track, kind, muted: publication.isMuted, volume: mediaVolume(participantIdentity, kind) };
  }));
const memberMedia = computed(() => new Map(remoteMediaTracks.value.map(item => [item.participantIdentity, item])));
const mediaTrackVolumes = computed(() => {
  const tracks = remoteMediaTracks.value;
  const gains = mediaPlaybackGains(tracks, {
    focusIdentity: viewingWindows.value?.audioFocusIdentity,
    outputVolume: outputVolume.value,
    musicVolume: musicVolume.value,
    backgroundVolume: backgroundMediaVolume.value,
    focusedVolume: focusedShareVolume.value,
    focusedBackground: focusedMediaBackground.value,
  });
  return new Map(tracks.map((item, index) => [item.track, gains[index]!]));
});
// 先直接静音现有播放轨道，不能等 Vue 更新音频组件后才停止本机收听。
watch([listening, remoteAudioTracks], ([enabled, tracks]) => {
  if (!enabled) tracks.forEach((item) => setRemotePlaybackVolume(item.track, 0, { immediate: true }));
}, { flush: 'sync' });
async function joinGroup(groupId: string, previous?: VoiceSession) {
  if (props.user.restrictionReason) {
    showAppNotice('账号已限制使用，可在账号设置查看原因或申诉。', 'rtc');
    return;
  }
  if (groups.value.some(group => group.id === groupId && group.suspendedAt)) {
    showAppNotice('群组已停用，暂时无法加入语音。', 'rtc');
    return;
  }
  const startedAt = performance.now();
  selectCaptureSource(null);
  viewingWindows.value?.closeAll();
  const attempt = ++joinAttempt;
  selectedGroupId.value = groupId;
  pendingSwitchGroupId.value = null;
  joiningGroupId.value = groupId;
  viewerNotice.value = '';
  callbarLeaving.value = false;
  departingGroupId.value = null;

  // 离房会清掉麦克风状态。停止收听时保留暂停前的选择，正常收听时只延续已经开启的麦克风。
  const switchAudio = joinedGroupId.value === null ? undefined : {
    listening: rtc.listening,
    microphone: rtc.listening ? rtc.microphoneEnabled : rtc.microphoneIntent,
  };
  if (joinedGroupId.value !== null) {
    void callSounds.left();
    rememberLeavingMembers(joinedGroupId.value);
    try { await rtc.leave(Boolean(previous), 'switchRoom'); }
    catch {
      if (attempt !== joinAttempt) return;
      joiningGroupId.value = null;
      viewerNotice.value = '退出当前语音时发生问题，未切换群组。请重试或重启应用。';
      return;
    }
    if (attempt !== joinAttempt) return;
    locallyLeftVoiceGroupId.value = joinedGroupId.value;
    joinedGroupId.value = null;
  }

  if (attempt !== joinAttempt) return;
  // 服务端签发语音凭证时校验成员资格；头像和成员资料可以并行加载。
  joinedGroupDetail.value = selectedGroupDetail.value?.id === groupId ? selectedGroupDetail.value : null;
  if (!joinedGroupDetail.value && !detailRequests.has(groupId)) void loadGroup(groupId);

  await rtc.join(groupId, () => {
    if (attempt !== joinAttempt) return;
    joinedGroupId.value = groupId;
    joiningGroupId.value = null;
    recentGroups.mark(groupId);
    if (locallyLeftVoiceGroupId.value === groupId) locallyLeftVoiceGroupId.value = null;
    void callSounds.joined();
    const entranceSound = loadEntranceSound(props.user.id);
    if (entranceSound) {
      try { void rtc.sendEntranceSound(entranceSoundToFile(entranceSound)); }
      catch { viewerNotice.value = '本机保存的入场音效已损坏，请在“音效”设置中重新选择。'; }
    }
    void refreshGroups(false);
  }, startedAt, previous, switchAudio);
  if (attempt === joinAttempt) joiningGroupId.value = null;
}

function joinNative(groupId: string, confirmed = false) {
  if (!multiDeviceEnabled() || !groups.value.some(group => group.id === groupId && !group.suspendedAt)) return;
  if (nativeCall.value && !confirmed) {
    pendingSwitchGroupId.value = groupId;
    return;
  }
  pendingSwitchGroupId.value = null;
  try { joinAndroidVoice(groupId); }
  catch (error) { showAppNotice(error instanceof Error ? error.message : '无法加入语音。', 'rtc'); }
}

function requestJoin(groupId: string) {
  // 群栏的回车和双击只预览。手机上只有明确点击加入才可接管。
  if (androidChat) return previewGroup(groupId);
  if (joiningGroupId.value !== null) return;
  selectedGroupId.value = groupId;
  viewerNotice.value = '';
  if (groups.value.some(group => group.id === groupId && group.suspendedAt)) {
    pendingSwitchGroupId.value = null;
    showAppNotice('群组已停用，暂时无法加入语音。', 'rtc');
    return;
  }

  if (joinedGroupId.value === groupId) {
    pendingSwitchGroupId.value = null;
    return;
  }
  if (multiDeviceEnabled()) {
    pendingSwitchGroupId.value = null;
    previousVoice.value = undefined;
    const attempt = ++joinAttempt;
    void currentVoiceSession().then(current => {
      if (attempt !== joinAttempt || selectedGroupId.value !== groupId || appDisposed) return;
      if (current.state === 'GRANTING') {
        showAppNotice('语音正在确认连接，请稍后再加入。', 'rtc');
      } else if (!joinedGroupId.value && !current.currentDevice) {
        // 只有主动加入才接管其他设备。本机切群仍先确认，避免误停正在共享的画面。
        void joinGroup(groupId, current);
      } else {
        previousVoice.value = current;
        pendingSwitchGroupId.value = groupId;
      }
    }).catch(() => {
      if (attempt === joinAttempt && selectedGroupId.value === groupId && !appDisposed) {
        showAppNotice('暂时无法确认其他设备的语音状态，请稍后重试。', 'rtc');
      }
    });
    return;
  }
  if (joinedGroupId.value !== null) {
    pendingSwitchGroupId.value = groupId;
    return;
  }
  void joinGroup(groupId);
}

function rememberLeavingMembers(groupId: string) {
  leavingIdentity = localParticipant.value?.identity || `user-${props.user.id}`;
  const participants = rtc.participants.filter(participant => participant.identity !== leavingIdentity)
    .map(participant => ({ participantIdentity: participant.identity, displayName: participant.name || participant.identity }));
  voicePreview.remember(groupId, { participantCount: participants.length, participants });
  roomOccupancies.value[groupId] = { participantCount: participants.length, observedAt: Date.now() };
}

watch(() => props.user.restrictionReason, reason => {
  if (reason && (joinedGroupId.value || joiningGroupId.value)) leaveVoice();
});

function leaveVoice() {
  cancelQuickShare();
  selectCaptureSource(null);
  viewingWindows.value?.closeAll();
  const attempt = ++joinAttempt;
  const leavingGroupId = joinedGroupId.value ?? joiningGroupId.value;
  if (leavingGroupId !== null) {
    locallyLeftVoiceGroupId.value = leavingGroupId;
    roomOccupancyRequest?.abort();
    if (joinedGroupId.value !== null) rememberLeavingMembers(leavingGroupId);
    // 本机先更新离房意愿，真实断开等待资源清理；底栏只保留退场动画快照。
    departingGroupId.value = leavingGroupId;
    callbarLeaving.value = true;
  }
  if (rtc.status === 'connected' || rtc.status === 'reconnecting') void callSounds.left();
  void rtc.leave().then(() => {
    if (ownPresence.stopped || attempt !== joinAttempt) return;
    roomSummaryRefreshVersion.value++;
    void refreshRoomOccupancies(true);
  }).catch(() => {
    if (!ownPresence.stopped && attempt === joinAttempt && joinedGroupId.value === null && joiningGroupId.value === null) {
      viewerNotice.value = '退出语音时发生问题，请重启应用后再试。';
    }
  });
  joinedGroupId.value = null;
  joinedGroupDetail.value = null;
  joiningGroupId.value = null;
  pendingSwitchGroupId.value = null;
  viewerNotice.value = '';
  void refreshGroups(true, false);
}

let audioToggleVersion = 0;
async function toggleMicrophone(source: 'microphoneButton' | 'microphoneCard' | 'microphoneShortcut' = 'microphoneButton') {
  if (!connected.value || !localParticipant.value) return;
  const version = ++audioToggleVersion;
  const room = rtc.room;
  const wasEnabled = rtc.microphoneEnabled;
  await rtc.toggleMedia(Track.Source.Microphone, source);
  if (version === audioToggleVersion && room === rtc.room && connected.value && wasEnabled !== rtc.microphoneEnabled) {
    void callSounds.microphoneChanged(rtc.microphoneEnabled);
  }
}

async function toggleListening(source: 'listeningButton' | 'listeningCard' | 'listeningShortcut' = 'listeningButton') {
  if (!connected.value) return;
  const version = ++audioToggleVersion;
  const room = rtc.room;
  const enabled = !listening.value;
  const changing = rtc.updateListeningState(enabled, source);
  if (rtc.needsAudioPlayback && enabled) {
    await rtc.enableAudioPlayback();
  }
  await changing;
  if (version === audioToggleVersion && room === rtc.room && connected.value && listening.value === enabled) {
    // 收听切换包含联动禁麦或恢复，只播放一次收听提示。
    void callSounds.listeningChanged(enabled);
  }
}

const audioShortcutRoomId = ref<string | null>(null);
let audioShortcutRoomVersion = 0;
watch(() => connected.value ? rtc.room : null, room => {
  audioToggleVersion++;
  audioShortcutRoomId.value = room ? String(++audioShortcutRoomVersion) : null;
}, { immediate: true, flush: 'sync' });
const audioShortcuts = reactive(useAudioShortcuts(props.user.id, {
  roomId: () => audioShortcutRoomId.value,
  microphone: () => toggleMicrophone('microphoneShortcut'),
  listening: () => toggleListening('listeningShortcut'),
  recording: toggleRecording,
  modeChanged: rtc.setMicrophoneVoiceMode,
  transmissionChanged: rtc.setPushToTalkHeld,
}));
const microphoneTransmitting = computed(() => Boolean(publishedMicrophoneTrack.value)
  && audioShortcuts.transmitting);
const { level: localMicrophoneLevel, speaking: localSpeaking } = useLocalVoiceActivity({
  context: () => rtc.playbackContext,
  track: () => publishedMicrophoneTrack.value,
  transmitting: () => microphoneTransmitting.value,
});
const localInputLevelPercent = computed(() => Math.round(normalizeVoiceLevel(localMicrophoneLevel.value) * 100));
const voiceOverlay = useVoiceOverlay({
  audible,
  legacyUserId: props.user.id, room: () => rtc.room, revision: () => rtc.revision,
  status: () => rtc.status, microphone: () => rtc.microphoneEnabled, listening: () => rtc.listening,
  localSpeaking: () => localSpeaking.value, avatar: participantAvatar, bridge: window.lycanVoiceOverlay,
});

function participantVolume(identity: string) {
  return audioPreferences.participantVolume(accountIdentity(identity));
}

function synchronizeParticipantSubscription(identity: string, change: AudioVolumeChange | null) {
  if (change && (change.previous > 0) !== (change.current > 0)) {
    rtc.setRemoteAudioSubscribed(identity, change.current > 0);
  }
}

function updateParticipantVolume(identity: string, volume: number) {
  synchronizeParticipantSubscription(identity, audioPreferences.setParticipantVolume(accountIdentity(identity), volume));
}

function toggleParticipantAudio(identity: string) {
  synchronizeParticipantSubscription(identity, audioPreferences.toggleParticipantVolume(accountIdentity(identity)));
}

function updateInputGain(volume: number) {
  if (audioPreferences.setInputGain(volume)) rtc.setMicrophoneInputGain(inputGain.value);
}

watch(audioProcessing, settings => { void rtc.setMicrophoneProcessing(settings); });
function updateVoiceMode(mode: VoiceMode, opener: HTMLElement) {
  if (mode === 'pushToTalk' && !audioShortcuts.bindings.pushToTalk) {
    void openSettings('shortcuts', opener);
    return;
  }
  void audioShortcuts.setVoiceMode(mode);
}

function updateOutputVolume(volume: number) {
  audioPreferences.setOutputVolume(volume);
}
function remotePlaybackVolume(identity: string) {
  if (!audible(identity)) return 0;
  return Math.min(AUDIO_VOLUME_MAX, participantVolume(identity) * outputVolume.value);
}
function mediaVolume(identity: string, kind: MediaKind = 'share') {
  return audioPreferences.participantMediaVolume(accountIdentity(identity), kind);
}
function updateMediaVolume(identity: string, value: number, kind: MediaKind = 'share') {
  audioPreferences.setParticipantMediaVolume(accountIdentity(identity), kind, value);
}

function requestParticipantControl(identity: string) {
  void rtc.requestRemoteControl(identity);
}

function toggleMediaAudio(identity: string, kind: MediaKind = 'share') {
  audioPreferences.toggleParticipantMediaVolume(accountIdentity(identity), kind);
}

async function openChatFromNotice(groupId: string, messageId?: string) {
  if (!groups.value.some(group => group.id === groupId)) await refreshGroups(false, false);
  if (appDisposed || !groups.value.some(group => group.id === groupId && !group.suspendedAt)) return;
  if (settingsOpen.value) void closeSettings();
  previewGroup(groupId);
  if (messageId && selectedGroupId.value === groupId) chatNoticeTarget.value = { groupId, messageId };
}

function groupUnreadLabel(groupId: string) {
  const count = unreadGroups.get(groupId);
  return count ? `${count} 条新消息未读` : '';
}

const touchPointer = window.matchMedia('(pointer: coarse)');
function groupRailLabel(group: GroupSummary) {
  const unread = groupUnreadLabel(group.id);
  const hint = androidChat ? '打开群聊' : touchPointer.matches ? '点按预览，进入群聊后可加入语音' : '单击预览，双击加入语音';
  return `${group.name}${unread ? '，' + unread : ''}${groupHasVoiceActivity(group.id) ? '，当前有语音成员' : ''}，${hint}`;
}

function groupRailDetail(groupId: string) {
  const active = groupHasVoiceActivity(groupId);
  const voice = joinedGroupId.value === groupId ? '语音中' : active === null ? '语音人数暂不可用'
    : active ? (androidChat ? '当前有语音成员' : '双击加入语音') : '';
  return [groupUnreadLabel(groupId), voice].filter(Boolean).join(' · ') || undefined;
}

function previewGroup(groupId: string) {
  drawer.value = undefined;
  const changed = selectedGroupId.value !== groupId;
  selectedGroupId.value = groupId;
  if (changed || selectedGroupDetail.value?.id !== groupId || groupDetailError.value) {
    void loadGroup(groupId, { preferCache: true });
  }
  pendingSwitchGroupId.value = null;
  viewerNotice.value = '';
}
function transferringFiles() {
  return [...transfers.outgoing.values()].some(transfer => transfer.item && transfer.state !== 'failed')
    || [...transfers.downloads.values()].some(transfer => transfer.controller);
}

function logoutImpact() {
  const ending: string[] = [];
  if (nativeCall.value || rtc.status !== 'idle' || rtc.room || joinedGroupId.value || joiningGroupId.value) ending.push('语音通话');
  if (rtc.screenShareActive || captureRequest.value || captureAccessRequestId.value) ending.push('屏幕共享');
  if (rtc.remoteControlActive || rtc.remoteControlOwner || rtc.remoteControlPending || rtc.remoteControlRequest
    || rtc.remoteControlGranting || rtc.remoteControlCleanupPending || rtc.remoteControlRestoring) ending.push('远程控制');
  const effects: string[] = [];
  if (ending.length) effects.push(`退出将结束${ending.join('、')}。`);
  if (recording.active.value || recording.pending.value) effects.push('正在录制的录像会停止并保存。');
  else if (desktop && !recording.statusKnown.value) effects.push('暂时无法确认录制状态，退出会停止录制。');
  // 后台自动诊断随会话保存，不需要用户每次退出都确认。
  if (diagnosticReport.saving.value || (diagnosticReport.recording.value && !diagnosticReport.automaticEnabled.value)) {
    effects.push('退出时会保存诊断记录。');
  }
  if (clipExport.task.value) effects.push('片段导出可能中断。');
  if (transferringFiles()) effects.push('文件传输可能中断。');
  return effects.join('');
}

const diagnosticReport = useDiagnosticReport({
  room: () => rtc.room, participants: () => rtc.participants,
  backgroundUpload: desktop && { userId: props.user.id, ready: () => !initialLoading.value,
    busy: () => rtc.status !== 'idle' || Boolean(joiningGroupId.value)
      || Boolean(captureRequest.value || rtc.remoteControlActive || rtc.remoteControlGranting || rtc.remoteControlCleanupPending)
      || recording.state.value.phase !== 'idle' || Boolean(clipExport.task.value)
      || transferringFiles(),
  },
  settings: () => ({ quality: rtc.currentScreenShareQuality, customQuality: rtc.currentCustomScreenShareQuality,
    inputGain: inputGain.value, outputVolume: outputVolume.value,
    screenShareVolume: focusedShareVolume.value, voiceVolumeBalance: voiceVolumeBalance.value,
    ...audioProcessing, viewerCount: viewingWindows.value?.count ?? 0 }),
});

function participantListening(participant: Participant) {
  if (participant === localParticipant.value) return listening.value;
  const state = participant.attributes['lycansync.listening'];
  return state === 'true' ? true : state === 'false' ? false : null;
}

</script>

<template>
  <div class="app-shell">
    <header class="titlebar" :class="{ 'desktop-titlebar': desktop }">
      <div class="brand">LycanSync</div>
      <div v-if="desktop" class="window-actions">
        <button aria-label="最小化窗口" @click="desktop.minimize()"><Minus :size="14" /></button>
        <button :aria-label="windowMaximized ? '还原窗口' : '最大化窗口'" @click="desktop.toggleMaximize()">
          <Copy v-if="windowMaximized" :size="14" /><Square v-else :size="14" />
        </button>
        <button aria-label="关闭窗口" @click="desktop.close()"><X :size="14" /></button>
      </div>
      <div v-else class="window-actions" aria-hidden="true"><span><Minus :size="14" /></span><span><Square :size="11" /></span><span><X :size="14" /></span></div>
    </header>
    <Teleport to="body" :disabled="appNotice?.source !== 'clipExport'">
    <Transition name="app-notice-motion" mode="out-in" appear @before-leave="($event as HTMLElement).inert = true">
    <AppNotice v-if="appNotice" :key="appNotice.id" :message="appNotice.message" :kind="appNotice.kind"
      :data-dialog-notice="appNotice.source === 'clipExport' ? '' : undefined"
      :action-label="appNotice.recordingSaved ? '打开录像管理' : undefined"
      @action="openSavedRecordings" @dismiss="dismissAppNotice" />
    </Transition>
    </Teleport>
    <DialogTransition>
    <RemoteControlRequest v-if="rtc.remoteControlRequest" :key="rtc.remoteControlRequest.requestId"
      :name="previewParticipantName(rtc.remoteControlRequest.identity,
        rtc.participants.find(participant => participant.identity === rtc.remoteControlRequest?.identity)?.name || rtc.remoteControlRequest.identity)"
      :busy="rtc.remoteControlGranting" @reject="rtc.rejectRemoteControl" @allow="rtc.allowRemoteControl" />
    </DialogTransition>
    <div v-if="rtc.remoteControlOwner" class="remote-control-owner-status" role="status">
      正在由 {{ previewParticipantName(rtc.remoteControlOwner.identity,
        rtc.participants.find((participant) => participant.identity === rtc.remoteControlOwner?.identity)?.name || rtc.remoteControlOwner.identity) }} 控制
      <span>{{ rtc.remoteControlOwner.public ? '画面向频道公开' : '画面仅控制方可见' }}</span>
      <button type="button" @click="rtc.revokeRemoteControl">停止控制</button>
    </div>
    <div v-else-if="rtc.remoteControlCleanupPending" class="remote-control-owner-status" role="alert">
      远程输入尚未释放
      <button type="button" @click="rtc.retryRemoteControlCleanup">重试撤销</button>
    </div>
    <div v-else-if="rtc.remoteControlPending" class="remote-control-owner-status" role="status">
      {{ rtc.remoteControlPending.phase === 'preparing' ? '正在准备远程控制…' : '等待对方接受远程控制…' }}
      <button type="button" @click="rtc.cancelPendingRemoteControl()">取消申请</button>
    </div>
    <div v-else-if="rtc.remoteControlRestoring" class="remote-control-owner-status" role="status">正在恢复原共享…</div>
    <!-- 减少动态效果时不再等待 Vue 的 CSS 退场帧，数据就绪便移除加载层。 -->
    <Transition name="app-loading" :css="!reducedMotionPreference?.matches">
      <div v-if="initialLoading" class="app-loading" role="status" aria-live="polite">
        <div class="app-loading-identity" data-identity="loading">
          <img v-if="user.avatar" :src="user.avatar" alt="" referrerpolicy="no-referrer" data-identity-avatar />
          <span v-else class="app-loading-avatar" data-identity-avatar><UserRound :size="26" aria-hidden="true" /></span>
          <strong data-identity-name>{{ user.nickname }}</strong>
          <span class="app-loading-status"><LoaderCircle :size="16" aria-hidden="true" />正在准备群聊…</span>
        </div>
      </div>
    </Transition>
    <div class="app-content" v-show="mainWindowVisible" :style="{ visibility: settingsCovered ? 'hidden' : undefined }" :inert="initialLoading || settingsOpen || !!rtc.remoteControlRequest"
      :aria-hidden="initialLoading || settingsOpen || undefined">
    <div class="workspace" :class="{ 'mobile-workspace': androidChat, 'is-compact': compactLayout && androidChat }"
      :data-drawer="drawer" @keydown.esc="returnToChat" @touchstart.passive="startSwipe" @touchend.passive="finishSwipe" :inert="editorOpen || !!management">
      <button v-if="androidChat && drawer" class="mobile-shade" type="button" aria-label="返回群聊" @click="returnToChat" />
      <GroupRail :expanded="androidChat && compactLayout" :inert="androidChat && (compactLayout ? drawer !== 'groups' : !!drawer)" :groups="railGroups" :selected-id="selectedGroupId" :joined-id="nativeCall?.groupId ?? joinedGroupId" :unread="unreadGroups"
        :label="groupRailLabel" :detail="groupRailDetail"
        @prepare="messagePrefetch.prepare" @cancel-preparation="messagePrefetch.cancel"
        :blocked="settingsOpen || editorOpen || !!management || !mainWindowVisible || initialLoading || !!rtc.remoteControlRequest || !!interactionBlocked"
        @move="moveGroup" @preview="previewGroup" @join="requestJoin" @create="returnToChat(); openEditor()" />
      <main class="group-main">
        <div v-if="selectedGroup" class="group-heading-content" :inert="androidChat && !!drawer">
        <div class="group-header-region" :class="{ 'is-drag-revealed': showingJoinedGroup && viewingWindows?.headerReveal }"
          :style="showingJoinedGroup && viewingWindows?.headerReveal ? { opacity: viewingWindows.headerReveal } : undefined" :aria-hidden="showingJoinedGroup && viewingWindows?.inlineExpanded || undefined" :inert="showingJoinedGroup && viewingWindows?.inlineExpanded">
          <div class="group-header-clip">
            <header class="group-header">
              <div :key="selectedGroup.id" class="group-copy group-content-ready">
                <div class="group-title-row">
                  <GroupMenu :key="selectedGroup.id" :group="selectedGroup" @select="openGroupAction" />
                  <small v-if="selectedGroup.suspendedAt" class="group-suspended-label">已停用</small>
                </div>
                <p :title="selectedGroup.description || undefined">{{ selectedGroup.description }}</p>
              </div>
              <IconButton v-if="compactLayout && !androidChat" :label="membersOpen ? '返回群聊' : '群成员和设置'"
                aria-controls="group-members-sidebar group-personal-card" :aria-expanded="membersOpen" @click="drawer = membersOpen ? undefined : 'members'">
                <MessageSquareText v-if="membersOpen" :size="18" /><Users v-else :size="18" />
              </IconButton>
              <IconButton v-if="!androidChat" class="group-voice-action" :label="showingJoinedGroup && viewingWindows?.detached ? '收回画面' : joinedGroupId === selectedGroup.id ? '离开当前群组语音' : '加入当前群组语音'"
                :class="{ 'is-danger': joinedGroupId === selectedGroup.id && !viewingWindows?.detached }"
                :disabled="!!user.restrictionReason || !!selectedGroup.suspendedAt || joiningGroupId !== null || showingJoinedGroup && viewingWindows?.returning"
                @click="showingJoinedGroup && viewingWindows?.detached ? viewingWindows.returnWatching() : joinedGroupId === selectedGroup.id ? leaveVoice() : requestJoin(selectedGroup.id)">
                <template v-if="showingJoinedGroup && viewingWindows?.detached"><CornerUpLeft :size="18" /><span>收回</span></template>
                <template v-else-if="joinedGroupId === selectedGroup.id"><LogOut :size="18" /><span>离开</span></template>
                <template v-else><Headphones :size="18" /><span>加入</span></template>
              </IconButton>
              <IconButton v-else-if="androidVoice && multiDeviceEnabled() && selectedGroup.id !== nativeCall?.groupId"
                class="group-voice-action" label="加入当前群组语音" :disabled="!!user.restrictionReason || !!selectedGroup.suspendedAt"
                @click="joinNative(selectedGroup.id)"><Headphones :size="18" /><span>加入</span></IconButton>
            </header>
          </div>
        </div>
        <Transition name="layout-reveal" @before-leave="($event as HTMLElement).inert = true">
          <div v-if="(pendingSwitchGroup && (nativeCall || joinedGroup || previousVoice)) || summaryError" class="layout-reveal">
            <div class="layout-reveal-inner">
              <div v-if="pendingSwitchGroup && nativeCall" class="group-feedback-bar switch-confirm" role="alert">
                <span>离开当前语音，切换到“{{ pendingSwitchGroup.name }}”？</span>
                <button type="button" @click="pendingSwitchGroupId = null">取消</button>
                <button type="button" class="confirm-button" @click="joinNative(pendingSwitchGroup.id, true)">切换</button>
              </div>
              <div v-else-if="pendingSwitchGroup && (joinedGroup || previousVoice)" class="group-feedback-bar switch-confirm" role="alert">
                <span v-if="previousVoice">切换到本机的“{{ pendingSwitchGroup.name }}”语音？{{ previousVoice.currentDevice ? '本机' : previousVoice.deviceName || '其他设备' }}的原通话、共享、远控和关联录像将结束。</span>
                <span v-else>切换到“{{ pendingSwitchGroup.name }}”？当前共享将停止。</span>
                <button type="button" @click="pendingSwitchGroupId = null">取消</button>
                <button type="button" class="confirm-button" @click="joinGroup(pendingSwitchGroup.id, previousVoice)">切换</button>
              </div>
              <div v-else class="group-feedback-bar" role="status">{{ summaryError }}</div>
            </div>
          </div>
        </Transition>
        </div>
        <Transition :css="false" @before-enter="voicePanelMotion.beforeEnter" @leave="voicePanelMotion.leave">
          <section v-if="showingJoinedGroup && groupParticipants.length > 0" key="call" ref="viewingTarget" class="voice-panel"
            :class="{ 'is-viewing': viewingWindows?.inlineExpanded }" aria-label="当前语音成员" />
          <section v-else-if="nativeHere && nativeCall" key="native" ref="viewingTarget" class="voice-panel mobile-panel"
            :inert="!!drawer" aria-label="当前语音成员">
            <MobileVoicePanel ref="mobilePanel" v-model:focus="mobileFocus" v-model:wanted="mobileHeight"
              v-model:muted="mobileMuted" :group-id="nativeCall.groupId!" :members="mobileMembers" :locked="mobileGroups?.locked"
              :covered="!!drawer" :blocked="profileCardsBlocked || personalMenuOpen || settingsPresented"
              :name="previewParticipantName" :avatar="previewParticipantAvatar" />
            <VoiceGroupTabs v-if="mobileGroups" :rooms="mobileGroups" :replacing-members="false" :will-collapse="() => false" />
          </section>
          <section v-else-if="!showingJoinedGroup && previewCount > 0" key="preview" ref="voicePreviewTarget" class="voice-panel voice-preview" aria-label="当前语音成员预览">
            <div class="voice-preview-content">
              <div class="voice-heading"><span><AudioLines :size="15" />语音中</span><small data-testid="room-summary-count">{{ previewCount }} 人</small></div>
              <div class="voice-preview-list">
                <span v-for="member in roomSummary?.participants" :key="member.participantIdentity" :data-scroll-key="member.participantIdentity" class="voice-preview-member group-content-ready">
                  <img v-if="previewParticipantAvatar(member.participantIdentity)" :src="previewParticipantAvatar(member.participantIdentity)" alt="" />
                  <i v-else aria-hidden="true">{{ previewParticipantName(member.participantIdentity, member.displayName).slice(0, 1) }}</i>
                  <strong>{{ previewParticipantName(member.participantIdentity, member.displayName) }}</strong>
                </span>
              </div>
            </div>
          </section>
        </Transition>
        <div class="group-conversation" :class="{ 'member-sidebar-collapsed': hideMemberSidebar, 'is-switching-group': groupOffset }"
          :style="{ '--group-offset': groupOffset + 'px' }">
          <div class="conversation-main" :inert="!!drawer" :class="{ 'is-covered': !androidChat && membersOpen }">
            <GroupChat v-if="selectedGroup" :key="selectedGroup.id" :group="selectedGroup"
              :take-prefetch="messagePrefetch.take"
              :mentions-enabled="groupNotifications.has(selectedGroup.id)"
              :notice-target="chatNoticeTarget?.groupId === selectedGroup.id ? chatNoticeTarget : undefined"
              @notice-consumed="chatNoticeTarget = undefined"
              :read-state="chatSnapshots.get(selectedGroup.id)" :reading="readingGroup === selectedGroup.id && !profileCardsBlocked"
              :switching-group="!initialLoading"
              :recording-attachment="recordingShare.pending.value?.groupId === selectedGroup.id ? recordingShare.pending.value.entry : undefined"
              @recording-consumed="recordingShare.pending.value = null"
              :sync-error="groupError || (presenceConnectionLost ? '暂时无法更新成员状态。' : '')"
              :sync-retrying="groupSyncRetrying" @retry-sync="retryGroupSync"
              :members="groupLoading || groupDetailError || selectedGroupDetail?.id !== selectedGroup.id ? [] : selectedGroupDetail.members" :user="user" @initial-load="initialChatGroupId = $event"
              @group-access-lost="rejectGroupAccess">
              <template #heading-action="{ preservePosition }">
                <SidebarToggle v-if="!compactLayout && !(showingJoinedGroup && viewingWindows?.inlineExpanded)" class="member-sidebar-toggle"
                  :label="hideMemberSidebar ? '展开右侧栏' : '收起右侧栏'"
                  :inert="!!voicePreviewTarget || (showingJoinedGroup && !!viewingTarget && !viewingWindows?.inlineFolded && !viewingWindows?.detached)"
                  aria-controls="group-members-sidebar group-personal-card" :expanded="!hideMemberSidebar"
                  @click="preservePosition(); toggleMemberSidebar()" />
              </template>
            </GroupChat>
            <div v-else class="group-empty">
              <p v-if="groupListError" role="alert">{{ groupListError }}</p>
              <p v-else class="group-empty-hint">{{ androidChat && compactLayout ? '打开下方「群聊」创建群组。' : '还没有群组，点击左侧的 + 创建一个开黑小队。' }}</p>
              <button v-if="groupListError" type="button" @click="retryGroupSync">重新读取群组</button>
            </div>
            <Transition enter-active-class="callbar-enter-active">
              <div v-if="!androidChat && (callbarGroup || joiningGroupId)" class="callbar-reveal" :class="{ 'is-leaving': callbarLeaving }" data-testid="callbar">
                <div class="callbar-content">
                  <footer class="callbar">
                    <div class="call-state" role="status">
                      <VoiceConnectionTower :status="callbarConnection" />
                      <span><span class="call-state-summary"><strong :class="{ 'is-waiting': callbarConnection !== 'connected' }">{{ STATUS_LABELS[callbarConnection] }}</strong>
                        <ViewingConnectionStatus v-if="connected && localParticipant && !callbarLeaving" :participant="localParticipant"
                          local :revision="rtc.revision" :active="mainWindowVisible && !settingsPresented"
                          voice-only />
                      </span>
                        <small v-if="!callbarLeaving && quickShareWaiting">正在等待游戏窗口…</small>
                        <small v-else-if="!callbarLeaving && connected && rtc.screenShareStarting">正在启动屏幕共享…</small>
                        <small v-else-if="!callbarLeaving && preparingMicrophone">正在准备麦克风…</small>
                        <small v-else-if="callbarJoinDetail">{{ callbarJoinDetail }}</small>
                        <small v-else>
                          <button v-if="joinedGroup && !showingJoinedGroup && !callbarLeaving" type="button" class="call-group-return"
                            :aria-label="'返回当前通话群组：' + joinedGroup.name" @click="previewGroup(joinedGroup.id)">{{ joinedGroup.name }}</button>
                          <template v-else>{{ callbarGroup?.name }}</template>
                          <template v-if="voiceGroups && voiceGroups.groups.length > 1"> · {{ voiceGroups.current?.name }}</template>
                        </small>
                      </span>
                    </div>
                    <CallControls :connected="connected" :desktop="Boolean(desktop)"
                      :microphone-enabled="rtc.microphoneEnabled" :microphone-intent="rtc.microphoneIntent" :microphone-busy="microphoneBusy"
                      :microphone-level="localMicrophoneLevel" :microphone-transmitting="microphoneTransmitting" :input-level-percent="localInputLevelPercent"
                      :listening="listening" :input-gain="inputGain" :output-volume="outputVolume"
                      :member-volumes="memberVolumes" @member-volume="updateParticipantVolume"
                      :voice-volume-balance="voiceVolumeBalance" @voice-volume-balance="audioPreferences.setVoiceVolumeBalance"
                      :game-name="currentGame?.name" @share-game="shareCurrentGame" @share-and-record="shareAndRecord"
                      :voice-mode="audioShortcuts.voiceMode" :push-to-talk-binding="audioShortcuts.bindings.pushToTalk"
                      :shortcuts-ready="audioShortcuts.ready" :shortcuts-busy="audioShortcuts.busy" :shortcuts-supported="audioShortcuts.supported"
                      :processing-enabled="audioPreferences.processingEnabled.value" :processing-partial="audioPreferences.processingPartial.value"
                      :echo-cancellation="audioProcessing.echoCancellation" @echo-cancellation="audioPreferences.setEchoCancellation"
                      :microphone-error="audioShortcuts.error" @voice-mode="updateVoiceMode" @processing="audioPreferences.setSmartProcessing"
                      :sharing="rtc.screenShareActive" :share-limit-reached="screenShareLimitReached" :choosing-source="Boolean(captureRequest) || quickShareWaiting"
                      :waiting-for-game="quickShareWaiting"
                      :share-busy="rtc.busySources.includes(Track.Source.ScreenShare) || rtc.screenShareQualityBusy || rtc.screenShareSourceBusy"
                      :quality="rtc.screenShareActive ? rtc.currentScreenShareQuality : captureQuality"
                      :custom-quality="rtc.screenShareActive ? rtc.currentCustomScreenShareQuality : captureCustomQuality"
                      :share-audio="rtc.screenShareActive ? sharingAudio : preferredShareAudio"
                      :allow-screen-annotations="allowScreenAnnotations" @allow-screen-annotations="setAllowScreenAnnotations"
                      :show-desktop-annotations="showDesktopAnnotations" @show-desktop-annotations="setShowDesktopAnnotations"
                      :audio-mode="rtc.screenShareActive ? rtc.currentScreenShareAudioMode : preferredAudioMode"
                      :share-audio-restricted="rtc.screenShareAudioRestricted"
                      :recording-active="recording.active.value" :recording-busy="recording.busy.value" :recording-elapsed="recording.elapsed.value"
                      @recording="toggleRecording"
                      @recording-settings="openSettings('recording', $event)"
                      @microphone="toggleMicrophone" @listening="toggleListening"
                      @prepare-share="preloadCaptureSources"
                      @share="quickShareWaiting ? cancelQuickShare() : captureRequest ? selectCaptureSource(null) : toggleScreenShare()"
                      @change-source="recording.withSourceChange(before => rtc.changeScreenShareSource(before))"
                      @quality="changeScreenShareQuality" @share-audio="changeScreenShareAudio"
                      @input-gain="updateInputGain" @output-volume="updateOutputVolume" @settings="openSettings('audio', $event)">
                      <template v-if="desktop?.listApplicationAudioSources" #accompaniment="{ close }">
                        <AccompanimentPicker :source="rtc.applicationAudioSource" :busy="rtc.applicationAudioBusy"
                          :start="rtc.startApplicationAudio" :stop="rtc.stopApplicationAudio" @close="close" @notice="viewerNotice = $event" />
                      </template>
                    </CallControls>
                    <IconButton :label="joiningGroupId ? '取消连接' : '离开语音'" class="is-danger"
                      :disabled="callbarLeaving || (!joinedGroup && joiningGroupId === null)" @click="leaveVoice"><LogOut :size="17" /></IconButton>
                  </footer>
                </div>
              </div>
            </Transition>
          </div>
          <GroupMembersPanel v-if="selectedGroup" id="group-members-sidebar" :key="selectedGroup.id" :members="orderedMembers" :user="user" :loading="groupLoading"
            :group-id="selectedGroup.id" :inert="hideMemberSidebar || (!!drawer && !membersOpen)" :profile-blocked="profileCardsBlocked || hideMemberSidebar || personalMenuOpen"
            :member-count="selectedGroupDetail?.memberCount"
            :failed="!!groupDetailError" :status="memberOnlineStatus"
            :status-label="memberStatusLabel" :activity="memberActivity" :presences="groupPresences" />
        <aside v-else class="members-directory members-directory-empty" aria-label="群组成员" />
        <MobileBar v-if="androidChat" :compact="compactLayout" :drawer="drawer" :unread="unreadGroups.size > 0"
          :group="selectedGroup" :call="nativeCall" :call-name="callbarGroup?.name" :count="previewCount"
          :can-join="!!androidVoice && multiDeviceEnabled() && !!selectedGroup && !user.restrictionReason && !selectedGroup.suspendedAt"
          @drawer="drawer = $event" @preview="previewGroup" @join="returnToChat(); joinNative($event)" />
        <div v-if="settingsPresented" class="personal-card-space" aria-hidden="true" />
        <Teleport to="body" :disabled="!settingsPresented">
        <PersonalStatusCard id="group-personal-card" :user="user" :status="publicPresenceStatus" :status-label="personalPresenceLabel"
          :aria-label="settingsOpen ? '个人状态与返回应用' : '个人状态与设置'"
          :class="{ 'settings-footer': settingsPresented }" :style="settingsPresented && singlePaneSettings ? { width: '100%' } : undefined"
          :inert="!settingsPresented && (androidChat ? !!drawer : hideMemberSidebar)" @keydown.esc="settingsOpen && settingsView?.closeSettings()"
          v-model:menu-open="personalMenuOpen" menu-enabled :active="personalCardActive"
          :presence-mode="presenceMode" :presence-ready="presenceReady" :presence-syncing="presenceSyncing"
          :presence-error="presencePreferenceError || presenceSyncError" @presence-mode="changePresenceMode"
          :has-recordings="hasRecordings === true" @recordings="recordingLibraryContext = { groupId: settingsPresented ? undefined : selectedGroup?.id }"
          :activity-status="personalActivityStatus" @settings="openSettings" @logout="settingsOpen ? settingsView?.requestLogout() : emit('logout')">
          <IconButton :label="settingsOpen ? '返回应用' : '设置'" :disabled="settingsOpen && !personalCardActive"
            @click="settingsOpen ? settingsView?.closeSettings() : openSettings(singlePaneSettings ? null : 'account', $event)">
            <component :is="settingsOpen ? ArrowLeft : Settings" :size="16" />
          </IconButton>
        </PersonalStatusCard>
        </Teleport>
        </div>
      </main>
    </div>
    <DialogTransition>
    <GroupEntryDialog v-if="editorOpen" :group="editingGroup ? selectedGroup ?? undefined : undefined" :create-group="createGroupFromDialog"
      :server-origin="serverOrigin" :invitation="groupEntryInvitation" :invitation-name="invitationName"
      @joined="joinedFromCode" @close="closeGroupEditor" />
    </DialogTransition>
    <DialogTransition>
    <GroupManagementDialog v-if="management" :group="management.group" :mode="management.mode" :user-id="user.id"
      :notification-mode="groupNotifications.get(management.group.id)?.mode" :set-notification-mode="setNotificationMode"
      :members-error="managementMembersError" @navigate="openGroupAction"
      @member-removed="onMemberRemoved"
      @notice="showAppNotice($event, 'group', 'success')" @updated="applyGroupDetail" @removed="rejectGroupAccess" @close="management = null" />
    </DialogTransition>
    </div>
    <Transition name="settings-page" @after-enter="settingsCovered = settingsOpen" @enter-cancelled="settingsCovered = false"
      @after-leave="finishSettingsLeave" @leave-cancelled="settingsPresented = true"
      @before-leave="settingsCovered = false; ($event as HTMLElement).inert = true">
    <SettingsView @recording-library="recordingLibraryContext = {}" @notice="showAppNotice($event, 'account', 'success')" v-if="settingsOpen" ref="settingsView" :blocked="Boolean(props.interactionBlocked || rtc.remoteControlRequest || !mainWindowVisible)" :single-pane="singlePaneSettings" v-model:section="settingsSection" :user="user" :desktop="Boolean(desktop)"
      @group-updated="applyGroupDetail" @group-removed="rejectGroupAccess"
      :audio-shortcuts="audioShortcuts" :call-sound-preferences="callSoundPreferences" :call-sounds="callSounds"
      :overlay="desktop ? voiceOverlay : undefined"
      :share-quality="rtc.screenShareActive ? rtc.currentScreenShareQuality : captureQuality"
      :custom-share-quality="rtc.screenShareActive ? rtc.currentCustomScreenShareQuality : captureCustomQuality"
      :change-share-quality="changeScreenShareQuality" :change-share-audio="changeScreenShareAudio" :shared-audio="sharingAudio"
      :allow-screen-annotations="allowScreenAnnotations" :change-screen-annotations="setAllowScreenAnnotations"
      :show-desktop-annotations="showDesktopAnnotations" :change-desktop-annotations="setShowDesktopAnnotations"
      :recording="recording" :preferences="audioPreferences" :audio-output="audioOutput" :rtc="rtc" :microphone-test="microphoneTest" :microphone-devices="microphoneDevices" :diagnostic-report="diagnosticReport" :input-level-percent="localInputLevelPercent"
      :activity="currentActivity" :public-activity="sharedActivity" :presence-status="publicPresenceStatus" :show-activity="showActivity" :show-last-online="showLastOnline" :activity-error="activityVisibilityError || presenceSyncError"
      :presence-mode="presenceMode" :presence-ready="presenceReady" :presence-syncing="presenceSyncing"
      :presence-error="presencePreferenceError" @presence-mode="changePresenceMode"
      :activity-mappings="activityMappings"
      @activity-visibility="setShowActivity" @last-online-visibility="setShowLastOnline"
      :save-profile="saveProfile" @close="closeSettings" @logout="emit('logout')" />
    </Transition>
    <DialogTransition>
    <RecordingLibrary v-if="recordingLibraryContext" :status="recording.state.value" :clip-export="clipExport" @close="recordingLibraryContext = null" />
    </DialogTransition>
    <DialogTransition>
    <RecordingShareDialog v-if="recordingShare.visible.value" :key="recordingShare.entry.value?.id" :share="recordingShare" :groups="recentGroups.sorted.value" />
    </DialogTransition>
    <DialogTransition>
    <ScreenSharePicker v-if="captureRequest" :key="nativeSourceChooserGeneration" ref="capturePicker" :sources="captureRequest.sources"
      v-model:source-type="captureSourceType" v-model:quality="captureQuality" v-model:custom-quality="captureCustomQuality" :share-audio="captureShareAudio"
      @update:share-audio="updateCaptureShareAudio"
      :selected-id="selectedCaptureSourceId" :audio-mode="captureAudioMode" :audio-ready="captureAudioCapabilityReady"
      :audio-failed="captureAudioCapabilityFailed" :loading="nativeSourceLoading" :error="nativeSourceError" :notice="captureSourceNotice"
      :accompaniment="rtc.applicationAudioSource?.name" :follow-game-available="captureFollowGameAvailable"
      @choose="chooseCaptureSource" @refresh-thumbnails="refreshVisibleSourceThumbnails" @preview-loaded="reportRenderedPreviews"
      @close="selectCaptureSource(null)" @confirm="(settings, pictureOnly) => selectCaptureSource(selectedCaptureSourceId, settings, pictureOnly)" />
    </DialogTransition>
    <ScreenShareWindows v-if="!androidChat" :groups="voiceGroups" ref="viewingWindows" :snapshot="diagnosticReport.latest.value" :rtc="rtc" :group-name="joinedGroup?.name ?? ''"
      :recording-elapsed="recording.state.value.phase === 'recording' ? recording.elapsed.value : undefined"
      :inline-target="viewingTarget" :inline-visible="mainWindowVisible && !settingsPresented"
      :avatar="participantAvatar"
      :share-volume="mediaVolume" @change-share-volume="updateMediaVolume"
      :control-placeholder="remoteControlPlaceholder"
      :input-blocked="viewerInputBlocked"
      @notice="viewerNotice = $event" @toggle-share-audio="toggleMediaAudio" @request-control="requestParticipantControl">
      <template #control="{ identity }">
        <button v-if="identity !== localParticipant?.identity && remoteControlCanRequest(identity)" type="button"
          class="viewing-control-action" :title="controlActionLabel(identity)" :class="{ 'is-engaged': remoteControlIsActive(identity) || remoteControlIsPending(identity) }"
          @click.stop="remoteControlIsActive(identity) ? rtc.exitRemoteControl() : remoteControlIsPending(identity) ? rtc.cancelPendingRemoteControl(identity) : requestParticipantControl(identity)">
          <Square v-if="remoteControlIsActive(identity)" :size="15" /><X v-else-if="remoteControlIsPending(identity)" :size="15" /><MousePointer2 v-else :size="15" />
          {{ controlActionLabel(identity) }}
        </button>
      </template>
      <template #default="{ select, visible, previewsMounted, focusedIdentity, watchingElsewhere, participants }">
        <div v-for="participant in participants" :key="participant.identity" class="member-card" :data-scroll-key="participant.identity">
        <ParticipantCard :participant="participant"
          :focused="focusedIdentity === participant.identity" :watching-elsewhere="watchingElsewhere"
          :view-active="visible" :snapshot="diagnosticReport.latest.value"
          :preview-mounted="previewsMounted"
          :pause-remote-preview="participant !== localParticipant && (rtc.status === 'reconnecting' || pausedPreviewIdentities.includes(participant.identity))"
          :revision="rtc.revision" :speaker-revision="rtc.speakerRevision" :avatar="participantAvatar(participant.identity)" :is-local="participant === localParticipant"
          :recording-elapsed="recording.state.value.phase === 'recording' ? recording.elapsed.value : undefined"
          :is-listening="participantListening(participant)" :local-microphone-enabled="rtc.microphoneEnabled"
          :local-speaking="participant === localParticipant && localSpeaking"
          :private-control="remoteControlPlaceholder(participant.identity)"
          :playback-volume="participantVolume(participant.identity)"
          :media-audio="listening ? memberMedia.get(participant.identity) : undefined"
          @change-media-volume="(volume, kind) => updateMediaVolume(participant.identity, volume, kind)"
          @change-voice-volume="updateParticipantVolume(participant.identity, $event)"
          @toggle-media-audio="toggleMediaAudio(participant.identity, $event)" @select="viewerNotice = ''; select(participant.identity)"
          @toggle-audio="toggleParticipantAudio(participant.identity)"
          @toggle-microphone="toggleMicrophone('microphoneCard')" @toggle-listening="toggleListening('listeningCard')">
          <template #accompaniment="{ screen }">
            <ParticipantAccompaniment :local="participant === localParticipant" :screen="screen" :visible="visible"
              :publication="participant.getTrackPublication(Track.Source.ScreenShareAudio)" :revision="rtc.revision"
              :source="participant === localParticipant ? rtc.applicationAudioSource : null" :context="rtc.playbackContext"
              :busy="rtc.applicationAudioBusy" :start="rtc.startApplicationAudio" :stop="rtc.stopApplicationAudio"
              @notice="viewerNotice = $event" />
          </template>
        </ParticipantCard>
        </div>
      </template>
    </ScreenShareWindows>
    <Teleport to="body">
      <DialogTransition>
        <CaptureAccessDialog v-if="captureAccessRequestId" :key="captureAccessRequestId" @answer="answerCaptureAccessPrompt" />
      </DialogTransition>
    </Teleport>
    <RemoteAudio v-for="item in remoteAudioTracks" :key="item.track.sid" :track="item.track"
      :shared-audio="item.source === Track.Source.ScreenShareAudio"
      :output="audioOutput"
      :context="rtc.playbackContext" :balance="voiceVolumeBalance && item.source === Track.Source.Microphone"
      @balance-error="audioPreferences.setVoiceVolumeBalance(false); viewerNotice = '成员语音音量平衡未能运行，已关闭该功能，语音继续按原音量播放。'"
      @playback-error="viewerNotice = '远端声音未能开始播放，请检查输出设备或重新连接语音。'"
      :volume="listening && audioOutput.available.value ? (item.source === Track.Source.ScreenShareAudio
        ? (mediaTrackVolumes.get(item.track) ?? 0) : remotePlaybackVolume(item.participantIdentity)) : 0" />
  </div>
</template>
