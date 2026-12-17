<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, useId, watch } from 'vue';
import type { UnwrapNestedRefs } from 'vue';
import { Track } from 'livekit-client';
import { ChevronRight } from '@lucide/vue';
import InlineFeedback from '../InlineFeedback.vue';
import ProjectAttribution from '../ProjectAttribution.vue';
import RangeValue from '../RangeValue.vue';
import ExpandSection from '../ExpandSection.vue';
import DialogTransition from '../DialogTransition.vue';
import { useBackdropDismiss } from '../useBackdropDismiss';
import { keepDialogFocus } from '../dialogFocus';
import type { useAudioPreferences } from '../../rtc/useAudioPreferences';
import type { useRtcRoom } from '../../rtc/useRtcRoom';
import type { useMicrophoneTest } from '../../rtc/useMicrophoneTest';
import type { useMicrophoneDevices } from '../../rtc/useMicrophoneDevices';
import type { useAudioOutput } from '../../rtc/useAudioOutput';
import { AUDIO_VOLUME_MAX, AUDIO_VOLUME_STEP, MEDIA_VOLUME_STEP, SHARE_VOLUME_MAX, type FocusedMediaBackground } from '../../rtc/audioPreferences';

const props = defineProps<{
  desktop: boolean;
  preferences: ReturnType<typeof useAudioPreferences>;
  rtc: Pick<UnwrapNestedRefs<ReturnType<typeof useRtcRoom>>,
    'status' | 'busySources' | 'setMicrophoneProcessing' | 'setMicrophoneInputGain'
    | 'directVoiceBlocked' | 'directVoiceCount' | 'microphoneEnabled'>;
  microphoneTest: UnwrapNestedRefs<ReturnType<typeof useMicrophoneTest>>;
  microphoneDevices: UnwrapNestedRefs<ReturnType<typeof useMicrophoneDevices>>;
  audioOutput: ReturnType<typeof useAudioOutput>;
  inputLevelPercent: number;
  active: boolean;
}>();
const processing = computed(() => props.preferences.processing);
const confirmingDirect = ref(false);
const cancelDirect = ref<HTMLButtonElement | null>(null);
const backdropEvents = useBackdropDismiss(() => { confirmingDirect.value = false; });
watch(cancelDirect, button => button?.focus(), { flush: 'post' });

function toggleDirect(event: Event) {
  const enabled = props.preferences.directVoice.value;
  (event.target as HTMLInputElement).checked = enabled;
  if (enabled) props.preferences.setDirectVoice(false);
  else confirmingDirect.value = true;
}
const supportedProcessing = computed(() => [processing.value.noiseSuppression,
  processing.value.autoGainControl, processing.value.voiceEnhancement,
  processing.value.echoCancellation]);
const processingEnabled = computed(() => supportedProcessing.value.every(Boolean));
const processingPartial = computed(() => !processingEnabled.value && supportedProcessing.value.some(Boolean));
const inputGain = computed(() => props.preferences.inputGain.value);
const outputVolume = computed(() => props.preferences.outputVolume.value);
const shareVolumeOpen = ref(false);
const shareVolumeId = useId();
const mediaVolumes = computed(() => [
  { key: 'background', label: '背景音量', volume: props.preferences.backgroundMediaVolume.value,
    description: '调整共享声音和伴奏的背景音量。多路声音叠加过响时会自动调低。' },
  { key: 'focused', label: '聚焦画面音量', volume: props.preferences.focusedShareVolume.value,
    description: '聚焦有声画面时，单独调整该画面的声音。' },
] as const);
const levelSegments = Array.from({ length: 16 }, (_, index) => index + 1);
const displayedInputLevel = computed(() => props.microphoneTest.state === 'idle'
  ? props.inputLevelPercent : props.microphoneTest.inputLevelPercent);

function refreshDevices() {
  if (!props.active) return;
  void props.microphoneDevices.refresh();
  void props.audioOutput.refresh();
}

watch(() => props.active, (isActive) => {
  if (isActive) refreshDevices();
  else {
    confirmingDirect.value = false;
    void props.microphoneTest.stop();
  }
});
onMounted(() => {
  refreshDevices();
  window.addEventListener('focus', refreshDevices);
});
onUnmounted(() => window.removeEventListener('focus', refreshDevices));

function toggleTest() {
  if (props.microphoneTest.state === 'idle') void props.microphoneTest.start();
  else void props.microphoneTest.stop();
}

function updateProcessing(event: Event) {
  const enabled = (event.target as HTMLInputElement).checked;
  if (props.preferences.setProcessing({ echoCancellation: enabled, noiseSuppression: enabled,
    autoGainControl: enabled, voiceEnhancement: enabled })) {
    void props.rtc.setMicrophoneProcessing(props.preferences.processing);
  }
}

function updateInputGain(gain: number) {
  if (props.preferences.setInputGain(gain)) {
    void props.rtc.setMicrophoneInputGain(props.preferences.inputGain.value);
  }
}
</script>

<template>
  <div class="settings-section audio-settings">
    <InlineFeedback :message="preferences.persistenceError.value" />
    <button v-if="preferences.persistenceError.value" type="button" @click="preferences.retrySave">重试保存</button>
    <section v-if="desktop" class="settings-block">
      <h2>语音直连</h2>
      <div class="settings-toggle">
        <span><strong>自动直连</strong>
          <small id="direct-help">双方开麦后尝试直连。服主同房时自动分享连接方式、丢包和切换记录。</small>
          <small role="status">{{ rtc.status !== 'connected' ? '此设置保存在本机，适用于当前账号的后续通话。'
            : !preferences.directVoice.value ? '当前使用服务器转发。'
            : !rtc.microphoneEnabled ? '开麦后尝试直连。'
            : rtc.directVoiceBlocked ? '检测到代理或无法确认网络设置，继续使用服务器转发。'
            : rtc.directVoiceCount ? '正在直连收听 ' + rtc.directVoiceCount + ' 人。' : '暂无直连，继续使用服务器转发。' }}</small>
        </span>
        <input type="checkbox" aria-label="自动直连" aria-describedby="direct-help"
          :checked="preferences.directVoice.value" @change="toggleDirect" />
      </div>
      <DialogTransition>
        <div v-if="confirmingDirect" class="dialog-backdrop" v-on="backdropEvents" @keydown.esc.stop="confirmingDirect = false">
          <section class="dialog-panel dialog-confirm" role="dialog" aria-modal="true" aria-labelledby="direct-title"
            aria-describedby="direct-network" tabindex="-1" @keydown="keepDialogFocus">
            <header><h2 id="direct-title">开启语音直连？</h2></header>
            <p id="direct-network">双方开启直连后，可能看到彼此的公网 IP。直连不稳定时会自动切回服务器转发。</p>
            <footer class="card-actions">
              <button ref="cancelDirect" type="button" @click="confirmingDirect = false">取消</button>
              <button type="button" class="confirm-button card-actions-end"
                @click="preferences.setDirectVoice(true); confirmingDirect = false">开启直连</button>
            </footer>
          </section>
        </div>
      </DialogTransition>
    </section>
    <section class="settings-block">
      <h2>输入</h2>
      <label class="settings-range-row"><span>麦克风</span>
        <select aria-label="麦克风设备" :value="preferences.inputDeviceId.value" :disabled="microphoneDevices.changing"
          @focus="microphoneDevices.refresh()"
          @pointerdown="($event.currentTarget as HTMLElement).matches(':focus') && microphoneDevices.refresh()"
          @change="microphoneDevices.select(($event.target as HTMLSelectElement).value)">
          <option value="default">{{ desktop ? '系统默认通讯设备' : '系统默认麦克风' }}</option>
          <option v-if="preferences.inputDeviceId.value !== 'default'
            && !microphoneDevices.devices.some(device => device.id === preferences.inputDeviceId.value)"
            :value="preferences.inputDeviceId.value" disabled>所选设备不可用</option>
          <option v-for="device in microphoneDevices.devices" :key="device.id" :value="device.id">{{ device.label }}</option>
        </select>
      </label>
      <p>选择用于语音通话和麦克风试听的输入设备。</p>
      <InlineFeedback :message="microphoneDevices.notice" />
      <div class="settings-range-row">
        <span><label for="settings-input-gain">麦克风输入音量</label><RangeValue :value="inputGain" :active="active" label="重置麦克风输入音量" @reset="updateInputGain($event)">{{ Math.round(inputGain * 100) }}%</RangeValue></span>
        <input id="settings-input-gain" type="range" min="0" :max="AUDIO_VOLUME_MAX" :step="AUDIO_VOLUME_STEP"
          :value="inputGain" @input="updateInputGain(Number(($event.target as HTMLInputElement).value))" />
      </div>
      <div class="settings-meter">
        <span>输入等级 <strong>{{ displayedInputLevel }}%</strong></span>
        <div role="meter" aria-label="麦克风输入等级" aria-valuemin="0" aria-valuemax="100" :aria-valuenow="displayedInputLevel">
          <i v-for="segment in levelSegments" :key="segment" :class="{ 'is-active': segment * 100 / levelSegments.length <= displayedInputLevel }" />
        </div>
      </div>
      <ProjectAttribution>通话与共享使用 <a href="https://github.com/livekit/livekit" target="_blank" rel="noopener noreferrer">LiveKit</a>。</ProjectAttribution>
    </section>
    <section class="settings-block">
      <h2>麦克风试听</h2>
      <p>听听自己的麦克风效果，建议戴上耳机试听。</p>
      <button type="button" class="settings-button" :disabled="microphoneTest.state === 'stopping'
        || (microphoneTest.state === 'idle' && (rtc.status === 'joining' || rtc.status === 'reconnecting'
          || rtc.busySources.includes(Track.Source.Microphone)))"
        @click="toggleTest">
        {{ microphoneTest.state === 'starting' ? '取消试听' : microphoneTest.state === 'listening' ? '停止麦克风试听'
          : microphoneTest.state === 'stopping' ? '停止麦克风试听' : '开始试听' }}
      </button>
      <InlineFeedback :message="microphoneTest.notice" :pending="microphoneTest.state === 'starting' ? '正在准备麦克风试听…' : microphoneTest.state === 'stopping' ? '正在停止试听…' : ''" />
    </section>
    <section class="settings-block">
      <h2>声音处理</h2>
      <div class="settings-toggle">
        <span><strong>智能声音处理</strong><small>减少噪声和回声，让说话的音量更平稳。</small></span>
        <input type="checkbox" aria-label="智能声音处理" :checked="processingEnabled" :indeterminate="processingPartial"
          :aria-checked="processingPartial ? 'mixed' : processingEnabled" @change="updateProcessing" />
      </div>
      <p v-if="processingPartial">当前沿用之前的单项设置。开启后应用完整的声音处理。</p>
      <ProjectAttribution v-if="desktop">降噪由 <a href="https://github.com/xiph/rnnoise" target="_blank" rel="noopener noreferrer">RNNoise</a> 提供，回声消除与音量处理使用 <a href="https://github.com/dignifiedquire/sonora" target="_blank" rel="noopener noreferrer">Sonora</a>。</ProjectAttribution>
      <p v-if="!desktop">声音处理由浏览器提供。</p>
    </section>
    <section class="settings-block">
      <h2>输出</h2>
      <label class="settings-range-row"><span>输出设备</span>
        <select aria-label="声音输出设备" :value="preferences.outputDeviceId.value" :disabled="audioOutput.changing.value"
          @focus="audioOutput.refresh()"
          @pointerdown="($event.currentTarget as HTMLElement).matches(':focus') && audioOutput.refresh()"
          @change="audioOutput.select(($event.target as HTMLSelectElement).value)">
          <option value="default">系统默认输出设备</option>
          <option v-if="preferences.outputDeviceId.value !== 'default'
            && !audioOutput.devices.value.some(device => device.id === preferences.outputDeviceId.value)"
            :value="preferences.outputDeviceId.value" disabled>所选设备不可用</option>
          <option v-for="device in audioOutput.devices.value" :key="device.id" :value="device.id"
            :disabled="!audioOutput.supported">{{ device.label }}</option>
        </select>
      </label>
      <p>{{ audioOutput.supported ? '选择播放通话、共享画面的声音、提示音和试听的设备。' : '当前浏览器只能使用系统默认输出。' }}</p>
      <InlineFeedback :message="audioOutput.notice.value" />
      <div class="settings-range-row"><span><label for="settings-output-volume">LycanSync 总输出音量</label><RangeValue :value="outputVolume" :active="active" label="重置总输出音量" @reset="preferences.setOutputVolume($event)">{{ Math.round(outputVolume * 100) }}%</RangeValue></span>
        <input id="settings-output-volume" type="range" min="0" :max="AUDIO_VOLUME_MAX" :step="AUDIO_VOLUME_STEP" :value="outputVolume"
          aria-label="LycanSync 总输出音量" @input="preferences.setOutputVolume(Number(($event.target as HTMLInputElement).value))" /></div>
      <p>调整本应用的整体播放音量。</p>
      <div class="settings-toggle"><span><strong>平衡成员语音音量</strong>
        <small>让不同成员的说话音量更接近，也可继续单独调节。</small></span>
        <input type="checkbox" aria-label="平衡成员语音音量" :checked="preferences.voiceVolumeBalance.value"
          @change="preferences.setVoiceVolumeBalance(($event.target as HTMLInputElement).checked)" /></div>
      <div>
        <ExpandSection :open="shareVolumeOpen" :id="shareVolumeId">
          <div class="media-sound-settings">
            <p>调节你听到的共享画面声音和伴奏。</p>
            <div v-for="item in mediaVolumes" :key="item.key" class="settings-range-row">
              <div class="media-sound-copy">
                <label :for="`${shareVolumeId}-${item.key}`">{{ item.label }}</label>
                <small :id="`${shareVolumeId}-${item.key}-help`">{{ item.description }}</small>
              </div>
              <div class="media-sound-range">
                <input :id="`${shareVolumeId}-${item.key}`" type="range" min="0" :max="SHARE_VOLUME_MAX" :step="MEDIA_VOLUME_STEP" :value="item.volume"
                  :aria-describedby="`${shareVolumeId}-${item.key}-help`" :aria-valuetext="Math.round(item.volume * 100) + '%'"
                  @input="preferences.setMediaVolume(item.key, ($event.target as HTMLInputElement).valueAsNumber)" />
                <RangeValue :value="item.volume" :active="active" :label="`重置${item.label}`"
                  @reset="preferences.setMediaVolume(item.key, $event)">{{ Math.round(item.volume * 100) }}%</RangeValue>
              </div>
            </div>
            <div class="settings-range-row">
              <div class="media-sound-copy">
                <label :for="`${shareVolumeId}-policy`">聚焦时的背景声音</label>
                <small :id="`${shareVolumeId}-policy-help`">聚焦有声画面时生效。选「降低」会把背景音量调到原来的四分之一。</small>
              </div>
              <select :id="`${shareVolumeId}-policy`" :value="preferences.focusedMediaBackground.value" :aria-describedby="`${shareVolumeId}-policy-help`"
                @change="preferences.setFocusedMediaBackground(($event.target as HTMLSelectElement).value as FocusedMediaBackground)">
                <option value="reduce">降低</option><option value="mute">静音</option><option value="keep">保持</option>
              </select>
            </div>
          </div>
        </ExpandSection>
        <button type="button" class="disclosure-trigger" :aria-expanded="shareVolumeOpen" :aria-controls="shareVolumeId"
          @click="shareVolumeOpen = !shareVolumeOpen">
          <ChevronRight :size="12" aria-hidden="true" class="disclosure-arrow" :class="{ 'is-open': shareVolumeOpen }" />
          {{ shareVolumeOpen ? '收起媒体声音' : '展开媒体声音' }}
        </button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.audio-settings { max-width: 820px; }
.media-sound-settings { padding-block: 6px 8px; }
.media-sound-copy { display: grid; gap: 4px; }
.media-sound-range { display: flex; align-items: center; gap: 8px; min-width: 0; }
.settings-toggle input:indeterminate::before { border-color: var(--accent); }
.settings-toggle input:indeterminate::after { transform: translateX(8px); background: var(--accent); }
.settings-meter { display: grid; gap: 7px; margin-top: 18px; color: var(--muted); font-size: 13px; }
.settings-meter > span { display: flex; justify-content: space-between; }
.settings-meter strong { color: var(--accent); }
.settings-meter > div { display: flex; gap: 3px; height: 12px; }
.settings-meter i { flex: 1; border-radius: 2px; background: var(--panel-raised); }
.settings-meter i.is-active { background: var(--accent); }
</style>
