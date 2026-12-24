<script setup lang="ts">
import '../viewing/callViewing.css';
import { computed, onScopeDispose, reactive, ref, watch } from 'vue';
import { motionDurationMs } from '../styles/motion';
import type { UnwrapNestedRefs } from 'vue';
import type { MediaDiagnosticsSnapshot } from '../diagnostics/mediaDiagnostics';
import { Track } from 'livekit-client';
import { screenAudioPublication } from '../rtc/applicationAudio';
import type { useRtcRoom } from '../rtc/useRtcRoom';
import { useScreenShareWindows, type ControlWindow } from '../viewing/useScreenShareWindows';
import { useScreenShareLayout } from '../viewing/useScreenShareLayout';
import ScreenShareViewer from './ScreenShareViewer.vue';
import VoiceGroupTabs from './VoiceGroupTabs.vue';
import type { VoiceGroups } from '../rtc/voiceGroups';
import CallViewingPanel from './CallViewingPanel.vue';
import WatchingWindow from './WatchingWindow.vue';
import HorizontalScroll from './HorizontalScroll.vue';

const props = defineProps<{
  groups?: VoiceGroups | null;
  rtc: UnwrapNestedRefs<ReturnType<typeof useRtcRoom>>;
  inlineTarget: HTMLElement | null;
  inlineVisible: boolean;
  groupName: string;
  recordingElapsed?: string;
  snapshot?: MediaDiagnosticsSnapshot | null;
  avatar: (identity: string) => string;
  inputBlocked: boolean;
  shareVolume: (identity: string) => number;
  controlPlaceholder: (identity: string) => string;
}>();
const emit = defineEmits<{ notice: [message: string]; toggleShareAudio: [identity: string]; changeShareVolume: [identity: string, volume: number]; requestControl: [identity: string] }>();
const visibleParticipants = computed(() => {
  const groups = props.groups;
  return groups ? props.rtc.participants.filter(participant => groups.visible(participant.identity)) : props.rtc.participants;
});
const view = reactive(useScreenShareLayout({
  room: () => props.rtc.room, participants: () => visibleParticipants.value,
  revision: () => props.rtc.revision, status: () => props.rtc.status,
  session: identity => props.rtc.remoteControlShares[identity]?.shareSessionId,
  timings: () => props.rtc.shareTimings,
  privateControl: identity => props.controlPlaceholder(identity),
}));
let beforeDetach: { id: string; room: typeof props.rtc.room; mode: typeof view.mode; focused: number | null;
  membersVisible: boolean; height: typeof view.height; expanded: boolean } | undefined;
const windows = useScreenShareWindows({
  room: () => props.rtc.room, participants: () => props.rtc.participants,
  status: () => props.rtc.status, revision: () => props.rtc.revision,
  shareSessionId: identity => props.rtc.remoteControlShares[identity]?.shareSessionId,
  controlSessionId: identity => props.rtc.remoteControlActive?.identity === identity ? props.rtc.remoteControlActive.controlSessionId : undefined,
  notice: message => emit('notice', message),
  closed: entry => {
    if (entry.kind === 'watching') {
      if (!beforeDetach || beforeDetach.id !== entry.id) return;
      const previous = beforeDetach;
      beforeDetach = undefined;
      if (previous.room !== props.rtc.room) return;
      const valid = view.shares.length > 0 && (previous.mode === 'grid'
        || previous.mode === 'focus' && view.shares.some(share => share.key === previous.focused));
      if (!valid) { view.collapse(); return; }
      // 只恢复同一共享实例的布局，目标关闭、换源或撤权后不能接管新画面。
      view.focused = previous.focused;
      view.membersVisible = previous.membersVisible;
      view.height = previous.height;
      view.expanded = previous.expanded;
      view.mode = previous.mode;
      return;
    }
    if (props.rtc.remoteControlActive?.identity === entry.participant.identity
        && props.rtc.remoteControlActive.controlSessionId === entry.controlSessionId) void props.rtc.exitRemoteControl();
  },
});
const entries = windows.entries;
const watching = computed(() => entries.value.find(entry => entry.kind === 'watching'));
const detached = computed(() => entries.value.some(entry => entry.kind === 'watching' && entry.target));
const inlineWatching = computed(() => view.mode !== 'collapsed' && !detached.value);
const folded = ref(false);
const stageHidden = ref(false);
const inlinePanel = ref<InstanceType<typeof CallViewingPanel> | null>(null);
const watchingPanel = ref<InstanceType<typeof CallViewingPanel> | null>(null);
const watchingCardsOnly = computed(() => watchingPanel.value?.cardsOnly ?? false);
const resizing = computed(() => inlinePanel.value?.resizing ?? false);
const headerReveal = computed(() => inlinePanel.value?.memberBlend ?? 0);
const inlineExpanded = computed(() => inlineWatching.value && !folded.value && !stageHidden.value);
let resumeGrid = false;
watch([() => props.rtc.room, detached], () => {
  folded.value = false;
  stageHidden.value = false;
  resumeGrid = false;
});
const replacingMembers = ref(false);
watch([() => view.mode, inlineExpanded], ([mode, open], [previous, wasOpen]) => {
  if (mode === 'collapsed') stageHidden.value = false;
  // 只有从聚焦直接换组才交接成员行高度。手柄重新展开时应走原动画。
  replacingMembers.value = wasOpen && open && previous === 'focus' && mode === 'grid' && view.focused === null;
});
// 只在跨组预览时把聚焦切成网格，原地加入不能再打断正在看的画面。
watch([() => props.groups?.selected, () => props.groups?.joined, () => props.groups?.locked, () => props.groups?.version],
  ([selected], [previous]) => {
    if (!props.groups) return;
    const wasWatching = inlineExpanded.value || resumeGrid;
    if (selected !== previous && inlineExpanded.value && view.mode === 'focus' && view.membersVisible) {
      // 成员行收起后释放的高度留给网格，手柄仍在原位。
      const panel = props.inlineTarget?.querySelector<HTMLElement>('.call-viewing-panel');
      if (panel) view.height = panel.getBoundingClientRect().height;
    }
    view.refreshGroup(wasWatching && (selected !== previous || resumeGrid));
    resumeGrid = wasWatching && view.shares.length === 0;
  });
const returning = ref(false);
let returnTimer: ReturnType<typeof setTimeout> | undefined;
const focusedIdentity = computed(() => view.mode === 'focus' ? view.focusedShare?.participant.identity : undefined);
const audioFocusIdentity = computed(() => (detached.value && !watchingCardsOnly.value) || (props.inlineTarget && inlineExpanded.value)
  ? focusedIdentity.value : undefined);
const controls = computed(() => entries.value.filter((entry): entry is ControlWindow => entry.kind === 'control'));
const count = computed(() => entries.value.length);
const controlAvailable = (identity: string) => props.rtc.remoteControlAvailable[identity] === true;
let openedControlSession: string | undefined;

function controlVideoReady(identity: string) {
  const active = props.rtc.remoteControlActive;
  if (active?.identity !== identity) return true;
  return props.rtc.participants.find(participant => participant.identity === identity)
    ?.getTrackPublication(Track.Source.ScreenShare)?.trackSid === active.trackSid;
}

function select(identity: string) {
  if (watching.value) return windows.openWatching();
  if (stageHidden.value && view.mode === 'focus' && view.focusedShare?.participant.identity === identity) {
    stageHidden.value = false;
    return true;
  }
  const selected = view.select(identity);
  if (selected) stageHidden.value = false;
  return selected;
}

function selectWatching(identity: string) {
  if (view.select(identity)) watchingPanel.value?.restoreStage();
}

function detachWatching() {
  if (watching.value) { windows.openWatching(); return; }
  const previous = { room: props.rtc.room, mode: view.mode, focused: view.focused,
    membersVisible: view.membersVisible, height: view.height, expanded: view.expanded };
  const source = view.displayed.length === 1
    ? view.displayed[0]?.participant.getTrackPublication(Track.Source.ScreenShare)?.dimensions : undefined;
  if (windows.openWatching(source)) {
    const entry = entries.value.find(entry => entry.kind === 'watching');
    if (!entry) return;
    beforeDetach = { ...previous, id: entry.id };
    view.expanded = false;
    view.membersVisible = false;
  }
}

function returnWatching() {
  if (!watching.value || returning.value) return;
  returning.value = true;
  const duration = props.inlineTarget ? motionDurationMs(getComputedStyle(props.inlineTarget).getPropertyValue('--motion-layout-duration')) : 0;
  clearTimeout(returnTimer);
  returnTimer = setTimeout(() => { returning.value = false; }, duration);
  // 主动返回沿用观看窗当前布局，直接关窗恢复弹出前的主界面布局。
  beforeDetach = undefined;
  windows.closeWatching();
}
onScopeDispose(() => clearTimeout(returnTimer));

function closeAll() {
  beforeDetach = undefined;
  windows.closeAll();
}

watch([
  () => entries.value.find(entry => entry.kind === 'watching' && entry.target)?.window,
  () => props.groupName,
], ([viewer, groupName]) => {
  if (viewer) viewer.document.title = `${groupName} · 观看 · LycanSync`;
}, { flush: 'sync' });
watch(() => view.mode, mode => { if (mode === 'collapsed') windows.closeWatching(); }, { flush: 'sync' });
watch(() => [props.rtc.remoteControlActive, props.rtc.revision] as const, ([active]) => {
  if (!active) { openedControlSession = undefined; windows.closeControl(); return; }
  if (openedControlSession !== active.controlSessionId && controlVideoReady(active.identity)) {
    openedControlSession = active.controlSessionId;
    if (!windows.openControl(active.identity)) void props.rtc.exitRemoteControl();
  }
}, { flush: 'post' });
defineExpose({ closeAll, disarmAll: windows.disarmAll, count, inlineExpanded, inlineFolded: folded, audioFocusIdentity, headerReveal, resizing, detached, returning, returnWatching });
</script>

<template>
  <Teleport v-if="inlineTarget" :to="inlineTarget">
    <CallViewingPanel ref="inlinePanel" :active="inlineWatching && !stageHidden" v-model:folded="folded" v-model:stage-hidden="stageHidden" :hidden="detached" :video-active="inlineVisible && !folded && !stageHidden" :view="view" :room="rtc.room" :revision="rtc.revision" :snapshot="snapshot"
      :avatar="avatar" :listening="rtc.listening" :recording-elapsed="recordingElapsed"
      :share-volume="shareVolume" @change-share-volume="(id, volume) => emit('changeShareVolume', id, volume)" @toggle-share-audio="emit('toggleShareAudio', $event)"
      :private-control="controlPlaceholder" :reconnecting="rtc.status === 'reconnecting'"
      @detach="detachWatching" @notice="emit('notice', $event)">
      <template #control="{ identity }"><slot name="control" :identity="identity" /></template>
      <template #default="{ previewsMounted }">
        <div v-if="groups?.locked" class="voice-preview-list" aria-label="仅组内可看">
          <span class="private-preview-label">仅组内可看</span>
          <template v-for="participant in rtc.participants" :key="participant.identity">
            <span v-if="groups.membership[participant.identity] === groups.selected" class="voice-preview-member">
              <img v-if="avatar(participant.identity)" :src="avatar(participant.identity)" alt="" />
              <i v-else>{{ participant.name?.slice(0, 1) }}</i>
              <strong>{{ participant.name }}</strong>
            </span>
          </template>
        </div>
        <HorizontalScroll v-else label="语音成员" :center-key="watching ? undefined : focusedIdentity"><TransitionGroup name="member-card" tag="div" class="viewing-member-strip" appear @before-leave="($event as HTMLElement).inert = true"><slot :participants="visibleParticipants" :select="select" :visible="inlineVisible && !folded" :previews-mounted="previewsMounted" :focused-identity="stageHidden ? undefined : focusedIdentity" :watching-elsewhere="!!watching" /></TransitionGroup></HorizontalScroll>
      </template>
    </CallViewingPanel>
    <VoiceGroupTabs v-if="groups && !detached && !view.expanded" :rooms="groups" :replacing-members="replacingMembers"
      :will-collapse="id => !visibleParticipants.length || !rtc.participants.some(member =>
        (!inlineExpanded || member.isScreenShareEnabled) && groups?.visible(member.identity, id))" />
  </Teleport>
  <Teleport v-if="watching?.target" :to="watching.target">
    <WatchingWindow :viewer-window="watching.window" :group-name="groupName">
      <CallViewingPanel ref="watchingPanel" :view="view" :room="rtc.room" :revision="rtc.revision" :snapshot="snapshot" :avatar="avatar" :listening="rtc.listening"
        :private-control="controlPlaceholder" :recording-elapsed="recordingElapsed"
        :share-volume="shareVolume" @change-share-volume="(id, volume) => emit('changeShareVolume', id, volume)" @toggle-share-audio="emit('toggleShareAudio', $event)"
        :reconnecting="rtc.status === 'reconnecting'" detached
        @return="returnWatching" @notice="emit('notice', $event)">
        <template #control="{ identity }"><slot name="control" :identity="identity" /></template>
        <template #default="{ previewsMounted }">
          <HorizontalScroll label="语音成员" :center-key="watchingCardsOnly ? undefined : focusedIdentity"><TransitionGroup name="member-card" tag="div" class="viewing-member-strip" @before-leave="($event as HTMLElement).inert = true"><slot :participants="visibleParticipants" :select="selectWatching" :visible="true" :previews-mounted="previewsMounted" :focused-identity="watchingCardsOnly ? undefined : focusedIdentity" :watching-elsewhere="false" /></TransitionGroup></HorizontalScroll>
        </template>
      </CallViewingPanel>
    </WatchingWindow>
  </Teleport>
  <template v-for="entry in controls" :key="entry.id">
    <Teleport v-if="entry.target" :to="entry.target">
      <ScreenShareViewer :entry="entry" :revision="rtc.revision" :group-name="groupName"
        :avatar="avatar(entry.participant.identity)" :is-local="entry.participant === rtc.room?.localParticipant"
        :ended="entry.ended" :reconnecting="rtc.status === 'reconnecting'"
        :input-blocked="inputBlocked || rtc.status !== 'connected' || !controlVideoReady(entry.participant.identity)"
        :control-available="controlAvailable(entry.participant.identity)" :private-control="controlPlaceholder(entry.participant.identity)"
        :control-pending="rtc.remoteControlPending?.identity === entry.participant.identity"
        :control-active="rtc.remoteControlActive?.identity === entry.participant.identity"
        :share-audio="Boolean(screenAudioPublication(entry.participant)?.track)"
        :listening="rtc.listening" :share-muted="shareVolume(entry.participant.identity) === 0"
        @toggle-share-audio="emit('toggleShareAudio', entry.participant.identity)"
        @request-control="emit('requestControl', entry.participant.identity)"
        @cancel-control="rtc.cancelPendingRemoteControl(entry.participant.identity)" @stop-control="rtc.exitRemoteControl"
        @enter-annotation-mode="rtc.discardQueuedRemotePointer"
        @remote-input="rtc.sendRemoteControlInput" />
    </Teleport>
  </template>
</template>
