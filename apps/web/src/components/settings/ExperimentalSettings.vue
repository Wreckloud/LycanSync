<script setup lang="ts">
import { ref, watch, type UnwrapNestedRefs } from 'vue';
import type { useAudioPreferences } from '../../rtc/useAudioPreferences';
import type { useRtcRoom } from '../../rtc/useRtcRoom';
import InlineFeedback from '../InlineFeedback.vue';
import DialogTransition from '../DialogTransition.vue';
import { useBackdropDismiss } from '../useBackdropDismiss';
import { keepDialogFocus } from '../dialogFocus';

const props = defineProps<{
  desktop: boolean;
  preferences: ReturnType<typeof useAudioPreferences>;
  rtc: Pick<UnwrapNestedRefs<ReturnType<typeof useRtcRoom>>,
    'status' | 'directVoiceBlocked' | 'directVoiceCount' | 'microphoneEnabled'>;
}>();

const supportsLowLatency = typeof RTCRtpReceiver !== 'undefined' && 'jitterBufferTarget' in RTCRtpReceiver.prototype;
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
</script>

<template>
  <div class="settings-section">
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
    <div class="settings-block">
      <div class="settings-toggle"><span><strong>低延迟模式</strong>
        <small v-if="supportsLowLatency">尽量减少语音和共享画面的播放延迟。若出现断音或卡顿，可以关闭。</small>
        <small v-else>当前浏览器不支持调节播放延迟。</small></span>
        <input type="checkbox" aria-label="低延迟模式" :checked="supportsLowLatency && preferences.lowLatency.value"
          :disabled="!supportsLowLatency" @change="preferences.setLowLatency(($event.target as HTMLInputElement).checked)" /></div>
      <InlineFeedback :message="preferences.persistenceError.value" />
      <button v-if="preferences.persistenceError.value" type="button" @click="preferences.retrySave">重试保存</button>
    </div>
  </div>
</template>
