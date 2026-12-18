<script setup lang="ts">
import type { useAudioPreferences } from '../../rtc/useAudioPreferences';
import InlineFeedback from '../InlineFeedback.vue';

defineProps<{
  preferences: ReturnType<typeof useAudioPreferences>;
}>();

const supportsLowLatency = typeof RTCRtpReceiver !== 'undefined' && 'jitterBufferTarget' in RTCRtpReceiver.prototype;
</script>

<template>
  <div class="settings-section">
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
