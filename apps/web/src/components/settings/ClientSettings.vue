<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import InlineFeedback from '../InlineFeedback.vue';
import ProjectAttribution from '../ProjectAttribution.vue';
import { useLoadingHint } from '../useLoadingHint';
import UpdateRestartDialog from '../UpdateRestartDialog.vue';
import DialogTransition from '../DialogTransition.vue';
import { chatLayoutError, ownMessagesRight, setOwnMessagesRight } from '../../settings/chatLayoutPreference';
import { desktopChatNotificationError, desktopChatNotificationsEnabled, desktopChatPreviewEnabled, hideChatPreviewOnMonitor,
  setDesktopChatNotificationsEnabled, setDesktopChatPreviewEnabled, setHideChatPreviewOnMonitor } from '../../settings/chatNotificationPreference';
import { useClientUpdate } from '../../settings/useClientUpdate';
import CacheSettings from './CacheSettings.vue';
import DiagnosticReportSettings from './DiagnosticReportSettings.vue';
import type { Room } from 'livekit-client';
import type { useDiagnosticReport } from '../../diagnostics/useDiagnosticReport';
import packageInfo from '../../../package.json';

const props = defineProps<{ desktop: boolean; active: boolean; userId?: string; room: Room | null;
  diagnosticViewingSuspended?: boolean; report: ReturnType<typeof useDiagnosticReport> }>();
const emit = defineEmits<{ openAbout: [button: HTMLButtonElement] }>();
const cacheSettings = ref<InstanceType<typeof CacheSettings> | null>(null);
const confirmingCache = computed(() => Boolean(cacheSettings.value?.confirming));
const autoStartSupported = ref<boolean>();
const autoStartEnabled = ref(false);
const autoStartBusy = ref(false);
const autoStartError = ref('');
const traySupported = ref<boolean>();
const closeToTray = ref(false);
const trayBusy = ref(false);
const trayError = ref('');
const autoUpdateBusy = ref(false);
const autoUpdateError = ref('');
const desktopBridge = window.lycanDesktop;
let loaded = false;
let trayLoaded = false;
const { state: updateState, error: updateError, busy: updateBusy, confirmationVersion,
  check: checkUpdates, cancel: cancelUpdate, restart: restartUpdate } = useClientUpdate(desktopBridge,
  () => props.active && props.desktop);
const confirmingUpdate = computed(() => Boolean(confirmationVersion.value));
const updateLoadingHint = useLoadingHint(() => props.active && (updateBusy.value || updateState.value?.phase === 'checking'));
const traySavingHint = useLoadingHint(() => props.active && trayBusy.value);
const updateDescription = computed(() => {
  if (updateState.value && ['downloading', 'preparing', 'installing'].includes(updateState.value.phase)) return updateState.value.message;
  if (updateBusy.value || updateState.value?.phase === 'checking') return updateLoadingHint.value ? '正在检查更新…' : '查看并安装新版本。';
  if (!updateError.value && !updateState.value?.error && updateState.value?.message) return updateState.value.message;
  return '查看并安装新版本。';
});
const autoStartDescription = computed(() => {
  if (autoStartSupported.value === undefined) return autoStartError.value ? '尚未确认开机自启支持情况。' : '登录 Windows 后自动启动。';
  return autoStartSupported.value
    ? '登录 Windows 后自动启动。'
    : '开机启动仅支持 Windows 安装版。';
});

async function updateAutoUpdate(event: Event) {
  const input = event.target as HTMLInputElement;
  if (!desktopBridge || !updateState.value?.supported || autoUpdateBusy.value) return;
  autoUpdateBusy.value = true;
  autoUpdateError.value = '';
  try {
    updateState.value = await desktopBridge.setAutoUpdate(input.checked);
  } catch {
    input.checked = updateState.value.autoUpdate;
    autoUpdateError.value = '无法保存自动更新设置，请重试。';
  } finally {
    autoUpdateBusy.value = false;
  }
}

// 弹窗通过 Teleport 展示；由设置页隔离背景，避免确认期间切栏或返回。
defineExpose({ confirmingUpdate, confirmingCache });

watch(() => [props.active, props.desktop] as const, ([active, desktop]) => {
  if (!active || !desktop || loaded) return;
  loaded = true;
  autoStartError.value = '';
  if (!desktopBridge?.getAutoStart) {
    loaded = false;
    autoStartError.value = '暂时无法读取开机启动设置。';
    return;
  }
  void desktopBridge.getAutoStart().then((settings) => {
    autoStartSupported.value = settings.supported;
    autoStartEnabled.value = settings.enabled;
  }).catch(() => { loaded = false; autoStartError.value = '无法读取开机自启设置，请重新进入此页面重试。'; });
}, { immediate: true });

watch(() => [props.active, props.desktop] as const, ([active, desktop]) => {
  if (!active || !desktop || trayLoaded) return;
  trayLoaded = true;
  trayError.value = '';
  if (!desktopBridge?.getTraySettings) {
    trayLoaded = false;
    trayError.value = '暂时无法读取托盘设置。';
    return;
  }
  void desktopBridge.getTraySettings().then((settings) => {
    traySupported.value = settings.supported;
    closeToTray.value = settings.enabled;
    trayError.value = settings.error;
    trayLoaded = !settings.error;
  }).catch(() => { trayLoaded = false; trayError.value = '无法读取托盘设置，请重新进入此页面重试。'; });
}, { immediate: true });

async function updateCloseToTray(event: Event) {
  if (trayBusy.value || !traySupported.value || !desktopBridge) return;
  const input = event.target as HTMLInputElement;
  const enabled = input.checked;
  // 原生复选框已先切换，主进程写入成功前关窗仍按原设置执行。
  input.checked = closeToTray.value;
  trayBusy.value = true;
  trayError.value = '';
  try {
    const settings = await desktopBridge.setCloseToTray(enabled);
    closeToTray.value = settings.enabled;
    traySupported.value = settings.supported;
    trayError.value = settings.error;
  } catch (exception) {
    trayError.value = exception instanceof Error ? exception.message : '无法保存托盘设置';
  } finally { trayBusy.value = false; }
}

function updateDesktopChatNotifications(event: Event) {
  setDesktopChatNotificationsEnabled((event.target as HTMLInputElement).checked);
}

function updateDesktopChatPreview(event: Event) {
  setDesktopChatPreviewEnabled((event.target as HTMLInputElement).checked);
}

const canHideChatPreview = computed(() => desktopChatNotificationsEnabled.value && desktopChatPreviewEnabled.value);
function updateHideChatPreview(event: Event) {
  setHideChatPreviewOnMonitor((event.target as HTMLInputElement).checked);
}

async function updateAutoStart(event: Event) {
  if (autoStartBusy.value || !autoStartSupported.value || !desktopBridge) return;
  const input = event.target as HTMLInputElement;
  const enabled = input.checked;
  const previous = autoStartEnabled.value;
  autoStartEnabled.value = enabled;
  autoStartBusy.value = true;
  autoStartError.value = '';
  try {
    const settings = await desktopBridge.setAutoStart(enabled);
    if (!settings?.supported) throw new Error('当前版本不支持开机自启');
    autoStartEnabled.value = settings.enabled;
  } catch {
    autoStartEnabled.value = previous;
    input.checked = previous;
    autoStartError.value = '无法确认开机自启设置，请检查 Windows 的「启动应用」。';
  } finally {
    autoStartBusy.value = false;
  }
}
</script>

<template>
  <div class="settings-section client-settings">
    <section class="settings-block">
      <h2>应用信息</h2>
      <div class="update-summary">
        <img class="app-icon" src="../../../electron/app.ico" width="72" height="72" alt="" />
        <div class="app-details">
          <div class="app-version-row">
            <strong>LycanSync · {{ updateState?.version || packageInfo.version }}</strong>
            <button type="button" class="about-entry" @click="emit('openAbout', $event.currentTarget as HTMLButtonElement)">关于</button>
          </div>
          <small role="status">{{ desktop ? updateDescription : '浏览器版随服务器更新。' }}</small>
          <ProjectAttribution>由 <a href="https://space.bilibili.com/177822535" target="_blank" rel="noopener noreferrer">Wreckloud</a> 设计与维护，GPT / OpenAI Codex 协助开发。应用图标由 <a href="https://space.bilibili.com/303103435" target="_blank" rel="noopener noreferrer">@Airthead</a> 设计。</ProjectAttribution>
        </div>
        <button v-if="desktop" type="button" class="settings-button settings-control" :disabled="updateBusy || !updateState?.supported || updateState.phase === 'checking'" @click="checkUpdates()">检查更新</button>
      </div>
      <InlineFeedback :message="confirmationVersion ? '' : updateError || (updateState?.error ? updateState.message : '')" />
      <template v-if="desktop">
        <div class="settings-toggle" :class="{ 'is-disabled': updateState?.supported === false || autoUpdateBusy }">
          <span><strong>自动更新</strong><small>每次打开应用时检查更新，发现新版会自动下载并安装。</small></span>
          <input v-if="updateState" type="checkbox" :checked="updateState.autoUpdate" :disabled="!updateState.supported || autoUpdateBusy"
            aria-label="自动更新" @change="updateAutoUpdate" />
        </div>
        <InlineFeedback :message="autoUpdateError" />
      </template>
      <DialogTransition>
      <UpdateRestartDialog v-if="confirmationVersion" :version="confirmationVersion" :busy="updateBusy" :error="updateError"
        @cancel="cancelUpdate" @confirm="restartUpdate" />
      </DialogTransition>
    </section>
    <section class="settings-block">
      <h2>系统设置</h2>
      <p v-if="!desktop">托盘和开机自启仅在 Windows 桌面版提供。</p>
      <div v-else class="settings-toggle-group">
        <div class="settings-toggle" :class="{ 'is-disabled': autoStartSupported === false || autoStartBusy }">
          <span><strong>开机自动启动</strong><small v-if="autoStartDescription">{{ autoStartDescription }}</small></span>
          <input v-if="autoStartSupported !== undefined" type="checkbox" :checked="autoStartEnabled" :disabled="!autoStartSupported || autoStartBusy"
            aria-label="开机自动启动" @change="updateAutoStart" />
        </div>
        <InlineFeedback :message="autoStartError" />
        <div class="settings-toggle" :class="{ 'is-disabled': traySupported === false || trayBusy }">
          <span><strong>关闭时收起到托盘</strong><small role="status">{{ traySavingHint ? '正在保存托盘设置，请稍后再关闭窗口。' : '关闭窗口后继续通话、共享和录制；从托盘菜单退出应用。' }}</small></span>
          <input v-if="traySupported !== undefined" type="checkbox" :checked="closeToTray" :disabled="!traySupported || trayBusy"
            aria-label="关闭时收起到托盘" @change="updateCloseToTray" />
        </div>
        <InlineFeedback :message="trayError" />
        <div class="settings-toggle">
          <span><strong>桌面消息通知</strong><small>切到其他程序、最小化或收进托盘时显示通知。查看其他群时也会响，可在「音效」中单独关闭提示音。</small></span>
          <input type="checkbox" :checked="desktopChatNotificationsEnabled"
            aria-label="桌面消息通知" @change="updateDesktopChatNotifications" />
        </div>
        <div class="settings-toggle" :class="{ 'is-disabled': !desktopChatNotificationsEnabled }">
          <span><strong>显示消息内容</strong><small>通知中显示发送人和消息摘要。关闭后只显示群名和未读数。</small></span>
          <input type="checkbox" :checked="desktopChatPreviewEnabled" :disabled="!desktopChatNotificationsEnabled"
            aria-label="显示消息内容" @change="updateDesktopChatPreview" />
        </div>
        <div class="settings-toggle" :class="{ 'is-disabled': !canHideChatPreview }">
          <span><strong>整屏共享时隐藏消息内容</strong><small>在 LycanSync 共享整个屏幕时，新通知只显示群名和未读数。共享窗口时不受影响。</small></span>
          <input type="checkbox" :checked="hideChatPreviewOnMonitor" :disabled="!canHideChatPreview"
            aria-label="整屏共享时隐藏消息内容" @change="updateHideChatPreview" />
        </div>
        <InlineFeedback :message="desktopChatNotificationError" />
      </div>
    </section>
    <section class="settings-block">
      <h2>聊天布局</h2>
      <div class="settings-toggle">
        <span><strong>自己的消息靠右显示</strong><small>仅影响本机。其他成员的消息仍在左侧。</small></span>
        <input type="checkbox" aria-label="自己的消息靠右显示" :checked="ownMessagesRight"
          @change="setOwnMessagesRight(($event.target as HTMLInputElement).checked)" />
      </div>
      <InlineFeedback :message="chatLayoutError" />
    </section>
    <DiagnosticReportSettings :report="report" :room="room" :active="active" :viewing-suspended="diagnosticViewingSuspended" />
    <CacheSettings v-if="userId" ref="cacheSettings" :user-id="userId" :active="active" />
  </div>
</template>

<style scoped>
.update-summary { display: flex; flex-wrap: wrap; align-items: center; gap: 12px 16px; }
.app-icon { flex: none; }
.app-details { flex: 1 1 180px; min-width: 0; display: grid; gap: 4px; }
.app-details strong { font-size: 14px; font-weight: 500; }
.app-version-row { display: flex; align-items: baseline; flex-wrap: wrap; column-gap: 10px; }
.about-entry { padding: 0; border: 0; background: transparent; color: var(--muted); font: inherit; font-size: 12px; cursor: pointer; }
.about-entry:is(:hover, :focus-visible) { color: var(--link-hover); }
.app-details :deep(.project-attribution a[href^="https://space.bilibili.com/"])::before {
  content: '';
  display: inline-block;
  width: 1em;
  height: 1em;
  margin-inline-end: 4px;
  vertical-align: -0.13em;
  background: currentColor;
  mask: url('../../assets/bilibili.svg') center / contain no-repeat;
}
</style>
