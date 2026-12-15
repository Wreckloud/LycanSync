<script setup lang="ts">
import { computed, ref, watch, type UnwrapNestedRefs } from 'vue';
import { Track } from 'livekit-client';
import type { useRtcRoom } from '../../rtc/useRtcRoom';
import { SCREEN_SHARE_QUALITIES, screenShareQuality, type CustomScreenShareQuality, type ScreenShareQualityId } from '../../rtc/screenShareQuality';
import { readScreenSharePreferences, saveScreenSharePreferences } from '../../settings/screenSharePreferences';
import SegmentedControl from '../SegmentedControl.vue';
import ScreenShareCustomQuality from '../ScreenShareCustomQuality.vue';
import ExpandSection from '../ExpandSection.vue';
import InlineFeedback from '../InlineFeedback.vue';

const props = defineProps<{
  active: boolean;
  desktop: boolean;
  rtc: Pick<UnwrapNestedRefs<ReturnType<typeof useRtcRoom>>, 'screenShareActive' | 'currentScreenShareAudioMode'
    | 'screenShareQualityBusy' | 'screenShareNeedsFrameRateRecovery' | 'screenShareSourceBusy'
    | 'busySources' | 'notice' | 'screenShareAudioRestricted'>;
  sharedAudio: boolean;
  allowScreenAnnotations: boolean;
  changeScreenAnnotations: (enabled: boolean) => void;
  showDesktopAnnotations: boolean;
  changeDesktopAnnotations: (visible: boolean) => void;
  quality: ScreenShareQualityId; customQuality: CustomScreenShareQuality;
  changeQuality: (quality: ScreenShareQualityId, customQuality?: CustomScreenShareQuality) => Promise<boolean>;
  changeAudio: (enabled: boolean) => Promise<boolean>;
}>();
const busy = ref(false);
const hideCursor = ref(false);
const qualityError = ref('');
const audioError = ref('');
const cursorError = ref('');
const captureAccess = ref(false);
const captureAccessBusy = ref(false);
const captureAccessError = ref('');
const captureAccessAvailable = ref<boolean>();
let captureAccessReadVersion = 0;
const audioMode = computed(() => props.rtc.currentScreenShareAudioMode);
const shareBusy = computed(() => busy.value || props.rtc.screenShareQualityBusy || props.rtc.screenShareSourceBusy
  || props.rtc.busySources.includes(Track.Source.ScreenShare));
const selectedQuality = computed(() => screenShareQuality(props.quality, props.customQuality));

async function selectQuality(quality: ScreenShareQualityId, custom = props.customQuality) {
  if (shareBusy.value) return;
  if (!props.rtc.screenShareNeedsFrameRateRecovery && quality === props.quality && custom.resolution === props.customQuality.resolution
    && custom.fps === props.customQuality.fps && custom.bitrateMbps === props.customQuality.bitrateMbps) return;
  busy.value = true; qualityError.value = '';
  try { if (!await props.changeQuality(quality, custom) && !props.rtc.notice) qualityError.value = '画质未能切换，已保留原画质。'; }
  catch { qualityError.value = '画质未能保存，请重试。'; }
  finally { busy.value = false; }
}
async function toggleAudio(event: Event) {
  const input = event.target as HTMLInputElement;
  const enabled = input.checked;
  input.checked = props.sharedAudio;
  if (shareBusy.value || audioMode.value === 'unavailable') return;
  busy.value = true; audioError.value = '';
  try {
    if (!await props.changeAudio(enabled) && !props.rtc.notice) audioError.value = '共享声音未能切换，请重试。';
  } catch { audioError.value = '共享声音未能切换，请重试。'; }
  finally { busy.value = false; input.checked = props.sharedAudio; }
}
function toggleCursor(event: Event) {
  const input = event.target as HTMLInputElement;
  cursorError.value = '';
  try {
    saveScreenSharePreferences({ hideCursor: input.checked, hideBorder: false });
    hideCursor.value = input.checked;
  } catch { cursorError.value = '光标设置未能保存，请重试。'; }
  input.checked = hideCursor.value;
}
function toggleScreenAnnotations(event: Event) {
  const input = event.target as HTMLInputElement;
  const enabled = input.checked;
  input.checked = props.allowScreenAnnotations;
  props.changeScreenAnnotations(enabled);
}
function toggleDesktopAnnotations(event: Event) {
  const input = event.target as HTMLInputElement;
  const visible = input.checked;
  input.checked = props.showDesktopAnnotations;
  props.changeDesktopAnnotations(visible);
}
async function toggleCaptureAccess(event: Event) {
  const input = event.target as HTMLInputElement;
  const enabled = input.checked;
  input.checked = captureAccess.value;
  if (captureAccessBusy.value || shareBusy.value || props.rtc.screenShareActive) return;
  captureAccessReadVersion++;
  captureAccessBusy.value = true; captureAccessError.value = '';
  try {
    const updated = await window.lycanDesktop?.setCaptureAccess(enabled);
    if (!updated) throw new Error('captureAccessUnavailable');
    captureAccess.value = updated.enabled;
    captureAccessAvailable.value = updated.available;
  } catch (error) {
    captureAccessError.value = String(error).includes('captureAccessCancelled')
      ? '已取消 Windows 授权，设置未更改。'
      : '游戏兼容设置未能更改，请确认使用当前 Windows 账号完成授权后重试。';
    try {
      const current = await window.lycanDesktop?.getCaptureAccess();
      if (current) { captureAccess.value = current.enabled; captureAccessAvailable.value = current.available; }
    } catch { captureAccessAvailable.value = false; captureAccessError.value = '无法确认当前授权状态，请重新进入此页面检查。'; }
  } finally { captureAccessBusy.value = false; input.checked = captureAccess.value; }
}
watch(() => [props.active, props.desktop] as const, async ([active, desktop], _, onCleanup) => {
  if (!active || !desktop || captureAccessBusy.value || typeof window === 'undefined') return;
  if (!window.lycanDesktop?.getCaptureAccess) {
    captureAccessError.value = '无法读取游戏兼容授权，请更新客户端后重试。';
    return;
  }
  const readVersion = ++captureAccessReadVersion;
  onCleanup(() => { captureAccessReadVersion++; });
  try {
    const updated = await window.lycanDesktop.getCaptureAccess();
    if (readVersion !== captureAccessReadVersion) return;
    captureAccess.value = updated.enabled; captureAccessAvailable.value = updated.available;
    captureAccessError.value = updated.available ? '' : '当前 Windows 账号没有管理员资格，暂不能开启此功能。';
  } catch {
    if (readVersion === captureAccessReadVersion) captureAccessError.value = captureAccessAvailable.value === undefined
      ? '无法读取游戏兼容授权，请更新客户端后重试。' : '无法刷新游戏兼容授权，当前显示上次结果。';
  }
}, { immediate: true });
watch(() => [props.active, props.rtc.screenShareActive], ([active]) => {
  if (!active || !props.desktop) return;
  cursorError.value = '';
  try { hideCursor.value = readScreenSharePreferences().hideCursor; }
  catch { cursorError.value = '无法读取光标设置，请重新选择。'; }
  audioError.value = '';
}, { immediate: true });

</script>


<template>
  <section class="settings-section">
    <section class="settings-block">
      <h2>共享画面</h2>
      <template v-if="desktop">
        <p>调整当前及下次共享的画质。录像画质可单独设置。</p>
        <SegmentedControl :model-value="quality" :options="SCREEN_SHARE_QUALITIES" label="共享画质"
          :disabled="shareBusy" :aria-busy="shareBusy" @update:model-value="selectQuality" />
        <p class="share-quality-description"><strong>{{ selectedQuality.description }}</strong><span>{{ selectedQuality.guidance }}</span></p>
        <ExpandSection :open="quality === 'custom'">
          <ScreenShareCustomQuality :model-value="customQuality" :disabled="shareBusy" @update:model-value="selectQuality('custom', $event)" />
        </ExpandSection>
        <InlineFeedback :message="qualityError" />
      </template>
      <div class="settings-toggle-group">
        <div v-if="desktop && rtc.screenShareActive" class="settings-toggle">
          <span><strong>共享声音</strong><small>{{ rtc.screenShareAudioRestricted ? '远控画面不包含电脑声音，语音通话不受影响。'
            : audioMode === 'systemMix' ? '当前系统将共享全部电脑声音。'
              : audioMode === 'process' ? '共享所选应用的声音，与录制声音分开控制。' : '当前系统不支持共享声音。' }}</small></span>
          <input type="checkbox" aria-label="共享声音" :checked="sharedAudio" :disabled="shareBusy || audioMode === 'unavailable' || rtc.screenShareAudioRestricted" @change="toggleAudio" />
        </div>
        <InlineFeedback :message="audioError" />
        <label class="settings-toggle">
          <span><strong>允许观看者绘制</strong><small>能看到你共享画面的成员可以直接使用画笔。设置会用于当前和之后的共享。</small></span>
          <input type="checkbox" aria-label="允许观看者绘制" :checked="allowScreenAnnotations" @change="toggleScreenAnnotations" />
        </label>
        <label v-if="desktop" class="settings-toggle">
          <span><strong>在本机桌面显示笔迹</strong><small>桌面笔迹可能出现在录屏和即时回放里。关闭后，LycanSync 内仍会显示笔迹。单独共享窗口时，需要能准确定位到窗口。</small></span>
          <input type="checkbox" aria-label="在本机桌面显示笔迹" :checked="showDesktopAnnotations" @change="toggleDesktopAnnotations" />
        </label>
        <div v-if="desktop" class="settings-toggle">
          <span><strong>隐藏共享画面中的光标</strong><small>开启后，下次共享时朋友看不到你的指针。</small></span>
          <input type="checkbox" aria-label="隐藏共享画面中的光标" :checked="hideCursor" @change="toggleCursor" />
        </div>
        <InlineFeedback :message="cursorError" />
        <div v-if="desktop" class="settings-toggle">
          <span><strong>管理员游戏兼容</strong><small>首次开启需 Windows 授权，之后自动共享以管理员身份运行的游戏，无须切换采集方式。关闭时也需授权，更新后可能需要重新开启。</small></span>
          <input v-if="captureAccessAvailable !== undefined" type="checkbox" aria-label="管理员游戏兼容" :checked="captureAccess"
            :aria-busy="captureAccessBusy"
            :disabled="!captureAccessAvailable || captureAccessBusy || shareBusy || rtc.screenShareActive" @change="toggleCaptureAccess" />
          <span v-else class="settings-toggle-placeholder" role="status" aria-label="游戏兼容授权尚未确认">—</span>
        </div>
        <InlineFeedback :message="captureAccessError" :pending="captureAccessBusy ? '正在更新游戏兼容设置…' : ''" />
      </div>
    </section>
  </section>
</template>

<style scoped>
.share-quality-description { display: grid; gap: 2px; min-height: 3em; }
.share-quality-description strong { color: var(--text); font-size: 14px; }
</style>
