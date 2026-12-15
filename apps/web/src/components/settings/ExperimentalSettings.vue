<script setup lang="ts">
import type { useAudioPreferences } from '../../rtc/useAudioPreferences';
import type { useChatLayout } from '../../settings/useChatLayout';
import InlineFeedback from '../InlineFeedback.vue';

defineProps<{
  preferences: ReturnType<typeof useAudioPreferences>;
  chatLayout: ReturnType<typeof useChatLayout>;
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
    <div class="settings-block">
      <div class="settings-toggle"><span><strong>聊天操作靠右</strong>
        <small>把添加文件和发送按钮放在聊天输入框右侧。</small></span>
        <input type="checkbox" aria-label="聊天操作靠右" :checked="chatLayout.actionsOnRight.value"
          @change="chatLayout.setActionsOnRight(($event.target as HTMLInputElement).checked)" /></div>
      <InlineFeedback :message="chatLayout.error.value" />
    </div>
    <div class="settings-block">
      <div class="settings-toggle"><span><strong>聊天贴纸</strong>
        <small>在输入框旁显示贴纸按钮。选中的贴纸会加入待发送区，点击发送后每张贴纸会单独显示为图片。</small></span>
        <input type="checkbox" aria-label="聊天贴纸" :checked="chatLayout.stickersEnabled.value"
          @change="chatLayout.setStickersEnabled(($event.target as HTMLInputElement).checked)" /></div>
      <InlineFeedback :message="chatLayout.stickerError.value" />
    </div>
  </div>
</template>
