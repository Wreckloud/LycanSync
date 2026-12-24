<script setup lang="ts">
import '../settings/settings.css';
import { ChevronLeft, ChevronRight } from '@lucide/vue';
import IconButton from './IconButton.vue';
import { computed, nextTick, onMounted, onScopeDispose, ref, watch } from 'vue';
import type { UnwrapNestedRefs } from 'vue';
import type { AuthUser, ProfileUpdate } from '../auth/authApi';
import type { useAudioPreferences } from '../rtc/useAudioPreferences';
import type { useRtcRoom } from '../rtc/useRtcRoom';
import type { useMicrophoneTest } from '../rtc/useMicrophoneTest';
import type { useMicrophoneDevices } from '../rtc/useMicrophoneDevices';
import type { useAudioOutput } from '../rtc/useAudioOutput';
import type { useDiagnosticReport } from '../diagnostics/useDiagnosticReport';
import type { useActivityMappings } from '../settings/useActivityMappings';
import type { useVoiceOverlay } from '../overlay/useVoiceOverlay';
import AccountAppeal from './settings/AccountAppeal.vue';
import AccountSettings from './settings/AccountSettings.vue';
import OwnerSettings from './settings/OwnerSettings.vue';
import ActivitySettings from './settings/ActivitySettings.vue';
import AudioSettings from './settings/AudioSettings.vue';
import ClientSettings from './settings/ClientSettings.vue';
import DocumentReader from './DocumentReader.vue';
import packageInfo from '../../package.json';
import aboutMarkdown from './settings/about.md?raw';
import OverlaySettings from './settings/OverlaySettings.vue';
import ProfileSettings from './settings/ProfileSettings.vue';
import SoundSettings from './settings/SoundSettings.vue';
import ShortcutSettings from './settings/ShortcutSettings.vue';
import type { useAudioShortcuts } from '../settings/useAudioShortcuts';
import type { useCallSoundPreferences } from '../settings/useCallSoundPreferences';
import type { useCallSounds } from '../rtc/useCallSounds';
import RecordingSettings from './settings/RecordingSettings.vue';
import ScreenShareSettings from './settings/ScreenShareSettings.vue';
import type { CustomScreenShareQuality, ScreenShareQualityId } from '../rtc/screenShareQuality';
import type { useRecording } from '../recording/useRecording';
import { SETTINGS_SECTIONS, settingsSectionTitle, type SettingsSectionId } from '../settings/settingsSections';
import type { UserActivity, UserPresenceStatus } from '../presence/presenceApi';
import type { PresenceMode } from '../presence/usePresencePreference';
import type { GroupDetail } from '../group/groupApi';

const about = aboutMarkdown.replace('{{version}}', packageInfo.version);

const props = defineProps<{
  section: SettingsSectionId | null;
  singlePane?: boolean;
  user: AuthUser;
  blocked?: boolean;
  desktop: boolean;
  audioShortcuts: UnwrapNestedRefs<ReturnType<typeof useAudioShortcuts>>;
  callSoundPreferences: ReturnType<typeof useCallSoundPreferences>;
  callSounds: ReturnType<typeof useCallSounds>;
  recording?: ReturnType<typeof useRecording>;
  shareQuality: ScreenShareQualityId;
  customShareQuality: CustomScreenShareQuality;
  sharedAudio: boolean;
  allowScreenAnnotations: boolean;
  changeScreenAnnotations: (enabled: boolean) => void;
  showDesktopAnnotations: boolean;
  changeDesktopAnnotations: (visible: boolean) => void;
  changeShareQuality: (quality: ScreenShareQualityId, custom?: CustomScreenShareQuality) => Promise<boolean>;
  changeShareAudio: (enabled: boolean) => Promise<boolean>;
  overlay?: ReturnType<typeof useVoiceOverlay>;
  preferences: ReturnType<typeof useAudioPreferences>;
  rtc: UnwrapNestedRefs<ReturnType<typeof useRtcRoom>>;
  microphoneTest: UnwrapNestedRefs<ReturnType<typeof useMicrophoneTest>>;
  microphoneDevices: UnwrapNestedRefs<ReturnType<typeof useMicrophoneDevices>>;
  audioOutput: ReturnType<typeof useAudioOutput>;
  diagnosticReport: ReturnType<typeof useDiagnosticReport>;
  inputLevelPercent: number;
  activity: (UserActivity & Pick<DetectedActivity, 'selectedExecutable'>) | null;
  publicActivity?: UserActivity | null;
  presenceStatus?: UserPresenceStatus;
  presenceMode?: PresenceMode;
  presenceReady?: boolean;
  presenceSyncing?: boolean;
  presenceError?: string;
  showActivity: boolean;
  showLastOnline: boolean;
  activityError: string;
  activityMappings: ReturnType<typeof useActivityMappings>;
  saveProfile: (profile: ProfileUpdate) => Promise<AuthUser>;
}>();
const emit = defineEmits<{ notice: [message: string]; recordingLibrary: []; close: []; logout: []; groupUpdated: [group: GroupDetail]; groupRemoved: [id: string]; 'update:section': [section: SettingsSectionId | null]; activityVisibility: [enabled: boolean]; lastOnlineVisibility: [enabled: boolean]; presenceMode: [mode: PresenceMode] }>();
const heading = ref<HTMLElement | null>(null);
const settingsContent = ref<HTMLElement | null>(null);
const aboutEntry = ref<HTMLButtonElement | null>(null);
const readingDocument = computed(() => aboutEntry.value !== null);
const aboutCoveredSettings = ref(false);
const sectionScrollTops = new Map<SettingsSectionId, number>();
let aboutScrollTop = 0;
const profileSettings = ref<InstanceType<typeof ProfileSettings> | null>(null);
const accountSettings = ref<InstanceType<typeof AccountSettings> | null>(null);
const activitySettings = ref<InstanceType<typeof ActivitySettings> | null>(null);
const clientSettings = ref<InstanceType<typeof ClientSettings> | null>(null);
const activeSection = ref(props.section);
const sectionOffset = ref(0);
const indexHeading = ref<HTMLElement>();
const leaving = ref(false);
const sectionTitle = computed(() => activeSection.value ? settingsSectionTitle(activeSection.value) : '');
const sectionDescription = computed(() => SETTINGS_SECTIONS.find(item => item.id === activeSection.value)?.description);
const visibleSections = computed(() => SETTINGS_SECTIONS.filter((item) => (item.id !== 'members' || props.user.administrator)
  && (item.id !== 'overlay' || (props.desktop && props.overlay))));
const interactionBlocked = computed(() => Boolean(props.blocked || profileSettings.value?.cropping
  || activitySettings.value?.editingName || clientSettings.value?.confirmingUpdate || clientSettings.value?.confirmingCache));

watch(() => props.section, (section) => { activeSection.value = section; });
watch(activeSection, async (section, previous) => {
  const index = (id: typeof section) => visibleSections.value.findIndex(item => item.id === id);
  sectionOffset.value = previous && section ? 6 * Math.sign(index(section) - index(previous)) : 0;
  if (previous && settingsContent.value) sectionScrollTops.set(previous, settingsContent.value.scrollTop);
  aboutEntry.value = null;
  await nextTick();
  if (activeSection.value !== section) return;
  if (!section) {
    indexHeading.value?.focus({ preventScroll: true });
    return;
  }
  if (settingsContent.value) settingsContent.value.scrollTop = sectionScrollTops.get(section) ?? 0;
  heading.value?.focus({ preventScroll: true });
});

onMounted(() => (activeSection.value ? heading : indexHeading).value?.focus());
onScopeDispose(() => { void props.microphoneTest.stop(); });

async function selectSection(section: SettingsSectionId | null) {
  if (section === 'members' && !props.user.administrator) return;
  if (interactionBlocked.value || leaving.value || section === activeSection.value) return;
  if (activeSection.value === 'account' && !await profileSettings.value?.finishEditing()) return;
  activeSection.value = section;
  emit('update:section', section);
}

function closeSettings() {
  void leaveSettings(false);
}

function openAbout(button: HTMLButtonElement) {
  if (interactionBlocked.value || leaving.value || activeSection.value !== 'client') return;
  aboutScrollTop = settingsContent.value?.scrollTop ?? 0;
  aboutEntry.value = button;
}

async function closeAbout() {
  const button = aboutEntry.value;
  aboutEntry.value = null;
  await nextTick();
  if (aboutEntry.value || activeSection.value !== 'client' || !button?.isConnected) return;
  if (settingsContent.value) settingsContent.value.scrollTop = aboutScrollTop;
  button.focus({ preventScroll: true });
}

function requestLogout() {
  void leaveSettings(true);
}

async function leaveSettings(logout: boolean) {
  if (interactionBlocked.value || leaving.value) return;
  leaving.value = true;
  try {
    if (!await profileSettings.value?.finishEditing()) {
      activeSection.value = 'account';
      emit('update:section', 'account');
      return;
    }
    if (logout) emit('logout');
    else emit('close');
  } finally {
    leaving.value = false;
  }
}
defineExpose({ selectSection, closeSettings, requestLogout, interactionBlocked, leaving, readingDocument });
</script>

<template>
  <main class="settings-view" :class="{ 'single-pane': singlePane }" aria-label="设置" :inert="interactionBlocked"
    @keydown.esc.stop="aboutEntry ? closeAbout() : singlePane && activeSection ? selectSection(null) : closeSettings()">
    <nav v-show="(!singlePane || !activeSection) && (!readingDocument || !aboutCoveredSettings)" class="settings-sidebar" aria-label="设置栏目" :inert="readingDocument">
      <header v-if="singlePane" class="settings-header"><h1 ref="indexHeading" tabindex="-1">设置</h1></header>
      <div class="settings-navigation">
        <button v-for="item in visibleSections" :key="item.id" type="button"
          :class="{ 'is-selected': activeSection === item.id }" :aria-current="activeSection === item.id ? 'page' : undefined"
          :disabled="leaving" @click="selectSection(item.id)">
          <component :is="item.icon" :size="16" :stroke-width="1.75" aria-hidden="true" />
          <span>{{ item.title }}</span>
          <ChevronRight v-if="singlePane" class="next" :size="17" aria-hidden="true" />
        </button>
      </div>
      <div class="settings-footer-space" aria-hidden="true" />
    </nav>
    <section v-show="activeSection && (!readingDocument || !aboutCoveredSettings)" class="settings-main" :inert="readingDocument">
      <header class="settings-header">
        <IconButton v-if="singlePane" label="返回设置" @click="selectSection(null)"><ChevronLeft :size="21" /></IconButton>
        <div class="settings-header-content">
          <h1 ref="heading" tabindex="-1">{{ sectionTitle }}</h1>
        </div>
      </header>
      <div ref="settingsContent" class="settings-content" :style="{ '--section-offset': sectionOffset + 'px' }">
        <p v-if="activeSection && sectionDescription" :key="activeSection" class="settings-intro settings-page-intro">{{ sectionDescription }}</p>
        <div v-if="user.administrator" v-show="activeSection === 'members'" class="owner-settings-page">
          <OwnerSettings :key="user.id" :user-id="user.id" @notice="emit('notice', $event)" @qq-settings-saved="accountSettings?.bindingChanged()"
            :active="activeSection === 'members'" :leaving="leaving" />
        </div>
        <div v-show="activeSection === 'account'" class="settings-account-page">
          <AccountAppeal v-if="user.restrictionReason" :key="user.id" :reason="user.restrictionReason" :blocked="user.downloadsBlocked" />
          <ProfileSettings ref="profileSettings" :user="user" :save-profile="saveProfile" />
          <ActivitySettings ref="activitySettings" :user="user" :status="presenceStatus" :desktop="desktop" :activity="activity" :show-activity="showActivity" :show-last-online="showLastOnline"
            :public-activity="publicActivity" :presence-mode="presenceMode" :presence-ready="presenceReady" :presence-syncing="presenceSyncing" :presence-error="presenceError"
            @presence-mode="emit('presenceMode', $event)"
            :mappings="activityMappings" :active="activeSection === 'account'"
            :error="activityError" @visibility="emit('activityVisibility', $event)" @last-online-visibility="emit('lastOnlineVisibility', $event)" />
          <AccountSettings :key="user.id" ref="accountSettings" @notice="emit('notice', $event)" :active="activeSection === 'account'" :leaving="leaving" :administrator="user.administrator" :user-id="user.id" :nickname="user.nickname" @logout="requestLogout"
            @group-updated="emit('groupUpdated', $event)" @group-removed="emit('groupRemoved', $event)" />
        </div>
        <AudioSettings v-show="activeSection === 'audio'" :active="activeSection === 'audio'"
          :desktop="desktop" :preferences="preferences" :audio-output="audioOutput" :rtc="rtc" :microphone-test="microphoneTest" :microphone-devices="microphoneDevices"
          :input-level-percent="inputLevelPercent" />
        <SoundSettings v-show="activeSection === 'sound'" :user-id="user.id" :active="activeSection === 'sound'" :output="audioOutput"
          :preferences="callSoundPreferences" :sounds="callSounds" />
        <ShortcutSettings v-show="activeSection === 'shortcuts'" :active="activeSection === 'shortcuts'" :shortcuts="audioShortcuts" />
        <OverlaySettings v-if="desktop && overlay" v-show="activeSection === 'overlay'" :overlay="overlay" :active="activeSection === 'overlay'" />
        <div v-show="activeSection === 'recording'" class="settings-recording-page">
          <ScreenShareSettings :active="activeSection === 'recording'" :desktop="desktop" :rtc="rtc" :shared-audio="sharedAudio" :quality="shareQuality" :custom-quality="customShareQuality"
            :change-quality="changeShareQuality" :change-audio="changeShareAudio"
            :allow-screen-annotations="allowScreenAnnotations" :change-screen-annotations="changeScreenAnnotations"
            :show-desktop-annotations="showDesktopAnnotations" :change-desktop-annotations="changeDesktopAnnotations" />
          <RecordingSettings v-if="desktop && recording" :recording="recording" :desktop="desktop" @open-library="emit('recordingLibrary')" />
        </div>
        <ClientSettings ref="clientSettings" v-show="activeSection === 'client'" :desktop="desktop" :active="activeSection === 'client'" :user-id="user.id"
          :diagnostic-viewing-suspended="readingDocument"
          :room="rtc.room" :report="diagnosticReport" @open-about="openAbout" />
      </div>
    </section>
    <Transition name="settings-page" @after-enter="aboutCoveredSettings = readingDocument"
      @before-leave="aboutCoveredSettings = false; ($event as HTMLElement).inert = true">
      <DocumentReader v-if="aboutEntry" class="settings-about" :content="about" back-label="返回" @back="closeAbout" />
    </Transition>
  </main>
</template>

<style scoped>
.owner-settings-page { display: grid; justify-items: start; gap: 16px; }
.settings-recording-page { display: grid; gap: 24px; }
.settings-view {
  --settings-sidebar-width: var(--member-panel-width);
  position: fixed;
  z-index: 3;
  inset: var(--titlebar-height) 0 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) var(--settings-sidebar-width);
  grid-template-areas: 'main sidebar';
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--panel);
  font-size: 14px;
}
.settings-sidebar {
  grid-area: sidebar;
  display: grid;
  grid-template-rows: minmax(0, 1fr) auto;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  border-left: 1px solid var(--border);
  background: var(--panel-sidebar);
}
.settings-navigation { display: flex; flex-direction: column; gap: 4px; min-height: 0; overflow-y: auto; padding: 20px 14px; }
.settings-navigation > button { flex: 0 0 auto; display: flex; align-items: center; gap: 8px; min-height: 38px; padding: 8px 11px; border: 0; border-radius: 5px; background: transparent; color: var(--muted); text-align: left; cursor: pointer; }
.settings-navigation > button > svg { flex: none; }
.settings-navigation > button:hover { background: var(--panel-soft); color: var(--text); }
.settings-navigation > button.is-selected { background: var(--panel-raised); color: var(--text); }
.settings-footer-space { height: calc(var(--voice-bar-height) + var(--voice-bar-bottom-space)); }
.settings-main { grid-area: main; min-width: 0; min-height: 0; display: grid; grid-template-rows: auto minmax(0, 1fr); background: var(--panel); }
.settings-header { display: flex; align-items: center; justify-content: space-between; gap: 16px; min-height: 64px; padding: 12px 24px; border-bottom: 1px solid var(--border-soft); }
.settings-header-content { width: 100%; max-width: 820px; margin-inline: auto; }
.settings-header h1 { margin: 0; font-size: 19px; font-weight: 600; }
.settings-header h1:focus { outline: none; }
.settings-content { min-width: 0; min-height: 0; overflow: auto; scrollbar-gutter: stable both-edges; padding: 20px 24px 24px; }
.settings-content > * { width: 100%; max-width: 820px; margin-inline: auto; }
.settings-page-intro { color: var(--muted); font-size: 14px; line-height: 1.6; margin-bottom: 24px; }
.settings-account-page { display: grid; gap: 24px; width: 100%; max-width: 820px; }
.settings-about { grid-row: 1; grid-column: 1 / -1; z-index: 1; }
.settings-about :deep(.markdown-text a:is([href="https://github.com/Wreckloud/LycanSync"], [href="https://github.com/Wreckloud"]))::before {
  content: '';
  display: inline-block;
  width: 1em;
  height: 1em;
  margin-inline-end: 4px;
  vertical-align: -0.13em;
  background: currentColor;
  mask: url('../assets/github.svg') center / contain no-repeat;
}
@media (max-width: 760px) {
  .settings-view { --settings-sidebar-width: 176px; }
  .settings-navigation { padding: 14px 8px; }
  .settings-header { min-height: 56px; padding: 10px 16px; }
  .settings-content { padding: 16px; }
}
@media (max-width: 600px) {
  .settings-view {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr);
    grid-template-areas: 'sidebar' 'main';
    padding-bottom: calc(var(--voice-bar-height) + var(--voice-bar-bottom-space));
  }
  .settings-sidebar { border: 0; }
  .settings-navigation { flex-direction: row; overflow-x: auto; padding: 6px 10px; }
  .settings-navigation > button { padding: 7px 10px; font-size: 13px; }
  .settings-footer-space { display: none; }
  .settings-about { grid-row: 1 / -1; }
  .settings-header { min-height: 44px; padding-block: 6px; }
  .settings-content { padding: 14px; scrollbar-gutter: auto; }
}
.settings-view.single-pane {
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  grid-template-areas: none;
  padding-bottom: calc(var(--voice-bar-height) + var(--voice-bar-bottom-space));
}
.single-pane :is(.settings-sidebar, .settings-main, .settings-about) { grid-area: 1 / 1 / 2 / 2; }
.single-pane .settings-sidebar { grid-template-rows: auto minmax(0, 1fr); border: 0; }
.single-pane .settings-navigation { flex-direction: column; overflow: auto; padding: 8px 12px; gap: 0; }
.single-pane .settings-navigation > button { min-height: 52px; font-size: 15px; gap: 12px; color: var(--text); }
.single-pane .settings-navigation svg { color: var(--muted); }
.single-pane .next { margin-left: auto; }
.single-pane .settings-footer-space { display: none; }
.single-pane .settings-header { min-height: 56px; gap: 4px; padding: 6px 20px; }
.single-pane .settings-main .settings-header { padding-left: 6px; }
.single-pane .icon-button { width: 44px; height: 44px; flex: none; background: transparent; border: none; }
</style>
