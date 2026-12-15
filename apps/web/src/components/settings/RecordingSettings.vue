<script setup lang="ts">
import type { useRecording } from '../../recording/useRecording';
import InlineFeedback from '../InlineFeedback.vue';
import SaveDirectorySetting from './SaveDirectorySetting.vue';
import ProjectAttribution from '../ProjectAttribution.vue';

const props = defineProps<{ recording: ReturnType<typeof useRecording>; desktop: boolean }>();
const emit = defineEmits<{ openLibrary: [] }>();
async function toggle(key: 'autoRecord' | 'applicationAudio' | 'microphone' | 'friends', event: Event) {
  const input = event.target as HTMLInputElement;
  await props.recording.configure({ [key]: input.checked });
  input.checked = props.recording.settings.value?.[key] ?? false;
}
async function changeVideo(key: 'videoHeight' | 'videoFps', event: Event) {
  const input = event.target as HTMLSelectElement;
  await props.recording.configure({ [key]: Number(input.value) });
  input.value = String(props.recording.settings.value?.[key] ?? '');
}
</script>

<template>
  <div class="settings-section">
    <InlineFeedback :message="recording.noticeTarget.value === 'settings' ? recording.notice.value : ''" />
    <section v-if="desktop" class="settings-block recording-file-settings">
      <h2>文件与画质</h2>
      <p>以下设置用于本地录像。</p>
      <div class="recording-file-controls">
        <label>分辨率上限<select aria-label="本地录制分辨率上限" :value="recording.settings.value?.videoHeight ?? ''"
          :disabled="!recording.settings.value || recording.active.value || recording.busy.value" @change="changeVideo('videoHeight', $event)">
          <option v-if="!recording.settings.value" value="" disabled>—</option>
          <option :value="720">720p</option><option :value="1080">1080p</option><option :value="1440">1440p</option>
        </select></label>
        <label>帧率上限<select aria-label="本地录制帧率上限" :value="recording.settings.value?.videoFps ?? ''"
          :disabled="!recording.settings.value || recording.active.value || recording.busy.value" @change="changeVideo('videoFps', $event)">
          <option v-if="!recording.settings.value" value="" disabled>—</option>
          <option :value="30">30 FPS</option><option :value="60">60 FPS</option><option :value="120">120 FPS</option>
        </select></label>
      </div>
      <SaveDirectorySetting kind="recording" label="录像保存位置"
        :disabled="recording.active.value || recording.busy.value" />
      <InlineFeedback :message="recording.noticeTarget.value === 'files' ? recording.notice.value : ''" />
    </section>
    <section v-if="desktop" class="settings-block">
      <h2>录像管理</h2>
      <p>查看本机录像和回放，剪辑或分享到群聊。</p>
      <button type="button" class="settings-button" @click="emit('openLibrary')">打开本地录像管理器</button>
    </section>
    <section class="settings-block">
      <h2>共享录制</h2>
      <p>录制当前共享的窗口或屏幕，录像保存在本机。</p>
      <label v-if="desktop" class="settings-toggle">
        <span><strong>自动录制</strong><small>每次开始共享自己的画面时，自动开始本地录制。</small></span>
        <input v-if="recording.settings.value" type="checkbox" aria-label="自动录制" :checked="recording.settings.value.autoRecord"
          :disabled="recording.active.value || recording.busy.value" @change="toggle('autoRecord', $event)" />
        <span v-else class="settings-toggle-placeholder" role="status" aria-label="自动录制尚未确认">—</span>
      </label>
      <h3>录制内容</h3>
      <div v-if="desktop" class="settings-toggle-group">
        <div v-for="item in ([{ key: 'applicationAudio', title: '应用声音', detail: '窗口共享时录入所选应用，整屏共享时录入其他应用的声音。' },
          { key: 'microphone', title: '自己的麦克风', detail: '录入当前开启的麦克风声音。' },
          { key: 'friends', title: '朋友的语音', detail: '录入当前正在收听的朋友语音。' }] as const)"
          :key="item.key" class="settings-toggle">
          <span><strong>{{ item.title }}</strong><small>{{ item.detail }}</small></span>
          <input v-if="recording.settings.value" type="checkbox" :aria-label="item.title" :checked="recording.settings.value[item.key]" :disabled="recording.active.value || recording.busy.value"
            @change="toggle(item.key, $event)" />
          <span v-else class="settings-toggle-placeholder" role="status" :aria-label="item.title + '尚未确认'">—</span>
        </div>
      </div>
      <p v-else-if="!desktop">录制需要使用 Windows 桌面客户端。</p>
      <InlineFeedback :pending="desktop && !recording.settings.value && !recording.notice.value ? '正在读取录制设置…' : ''" />
      <InlineFeedback :message="recording.noticeTarget.value === 'content' ? recording.notice.value : ''" />
      <small v-if="desktop">只想录游戏，请共享游戏窗口。</small>
      <InlineFeedback :message="recording.noticeTarget.value === 'recording' ? recording.notice.value : ''" />
      <ProjectAttribution v-if="desktop">共享与录制使用 <a href="https://github.com/obsproject/obs-studio" target="_blank" rel="noopener noreferrer">OBS Studio</a>，编码使用 <a href="https://github.com/FFmpeg/FFmpeg" target="_blank" rel="noopener noreferrer">FFmpeg</a>。</ProjectAttribution>
    </section>
  </div>
</template>

<style scoped>
h3 { margin: 8px 0 0; font-size: 14px; font-weight: 600; }
.recording-file-controls { display: flex; flex-wrap: wrap; gap: 8px 12px; }
.recording-file-controls > label { flex: 1; min-width: 100px; }
.recording-file-controls > label { display: grid; gap: 4px; font-size: 12px; color: var(--muted); }
.recording-file-controls select { width: 100%; }
</style>
