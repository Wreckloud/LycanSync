<script setup lang="ts">
import { onScopeDispose, ref, watch, type UnwrapNestedRefs } from 'vue';
import InlineFeedback from '../InlineFeedback.vue';
import VoiceModeSwitch from '../VoiceModeSwitch.vue';
import { pendingControl } from '../pendingControl';
import { shortcutFromKey, type AudioShortcutAction, type VoiceMode, type useAudioShortcuts } from '../../settings/useAudioShortcuts';

const props = defineProps<{ active: boolean; shortcuts: UnwrapNestedRefs<ReturnType<typeof useAudioShortcuts>> }>();
const draft = ref('');
const draftCode = ref('');
const keyError = ref('');
const missingTalkBinding = ref(false);
const groups = [
  { title: '语音快捷键', actions: [{ id: 'microphone', label: '麦克风静音／恢复' },
    { id: 'listening', label: '停止／恢复收听' }, { id: 'pushToTalk', label: '按键说话' }] },
  { title: '录制快捷键', actions: [{ id: 'recording', label: '开始／停止录制' }] },
] as const;

function chooseVoiceMode(mode: VoiceMode) {
  missingTalkBinding.value = mode === 'pushToTalk' && !props.shortcuts.bindings.pushToTalk;
  if (!missingTalkBinding.value) void props.shortcuts.setVoiceMode(mode);
}

function keyDown(event: KeyboardEvent) {
  if (props.shortcuts.busy) return;
  if (event.key === 'Escape') { void props.shortcuts.cancelCapture(); return; }
  if (event.repeat || /^(Control|Alt|Shift)(Left|Right)$/.test(event.code)) return;
  try { draft.value = shortcutFromKey(event); draftCode.value = event.code; keyError.value = ''; }
  catch (reason) { keyError.value = reason instanceof Error ? reason.message : '快捷键不可用'; }
}
function keyUp(action: AudioShortcutAction, event: KeyboardEvent) {
  if (props.shortcuts.busy || props.shortcuts.capturing !== action || !draft.value || event.code !== draftCode.value) return;
  const binding = draft.value;
  draft.value = ''; draftCode.value = '';
  void props.shortcuts.setBinding(action, binding);
}
watch(() => props.shortcuts.capturing, capturing => {
  draft.value = ''; draftCode.value = ''; keyError.value = '';
  if (capturing) missingTalkBinding.value = false;
});
watch(() => props.shortcuts.bindings.pushToTalk, binding => { if (binding) missingTalkBinding.value = false; });
watch(() => props.active, active => {
  if (!active) { missingTalkBinding.value = false; void props.shortcuts.cancelCapture(); }
});
onScopeDispose(() => { void props.shortcuts.cancelCapture(); });
</script>

<template>
  <div class="settings-section shortcut-settings">
    <p v-if="!shortcuts.supported">全局快捷键仅在 Windows 桌面客户端提供。</p>
    <section class="settings-block">
      <div class="voice-mode-row">
        <h2>发言模式</h2>
        <VoiceModeSwitch :model-value="shortcuts.voiceMode" :binding="shortcuts.bindings.pushToTalk" :busy="shortcuts.busy"
          :push-to-talk-disabled="!shortcuts.supported || !shortcuts.ready" @update:model-value="chooseVoiceMode" />
      </div>
      <small>设置快捷键并开启麦克风，按住说话，松开静音。</small>
    </section>
    <section v-for="group in groups" :key="group.title" class="settings-block">
      <h2>{{ group.title }}</h2>
      <div v-for="action in group.actions" :key="action.id" class="shortcut-setting-row">
        <span>{{ action.label }}</span>
        <div class="settings-actions settings-control shortcut-controls">
          <button type="button" class="settings-button shortcut-binding" :aria-label="`设置${action.label}快捷键`" :aria-pressed="shortcuts.capturing === action.id"
            v-bind="pendingControl(shortcuts.busy && shortcuts.capturing !== action.id, !shortcuts.supported || !shortcuts.ready)"
            @click="shortcuts.startCapture(action.id)" @blur="shortcuts.cancelCapture()"
            @keydown="shortcuts.capturing === action.id && (keyDown($event), $event.preventDefault(), $event.stopPropagation())"
            @keyup="shortcuts.capturing === action.id && (keyUp(action.id, $event), $event.preventDefault(), $event.stopPropagation())">
            {{ shortcuts.capturing === action.id ? draft || '按下按键，Esc 取消' : shortcuts.bindings[action.id] || '未设置' }}
          </button>
          <button type="button" v-bind="pendingControl(shortcuts.busy, !shortcuts.supported || !shortcuts.bindings[action.id])"
            :aria-label="`清除${action.label}快捷键`" @click="shortcuts.setBinding(action.id, '')">清除</button>
        </div>
      </div>
      <small v-if="group.title === '录制快捷键'">共享自己的画面时，按一次开始录制，再按一次停止。</small>
    </section>
    <div class="settings-block">
      <small>点击后按下快捷键，松开保存，Esc 取消。支持字母、数字、常用符号、F1–F11 及 Ctrl、Alt、Shift 组合。</small>
      <small>建议搭配 Ctrl、Alt 或 Shift，减少与打字、游戏按键冲突。</small>
      <InlineFeedback :message="keyError || (missingTalkBinding ? '请先为按键发言设置快捷键' : shortcuts.error)" />
    </div>
  </div>
</template>

<style scoped>
.shortcut-setting-row { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px 16px; min-height: 44px; }
.shortcut-setting-row .settings-actions { margin: 0; }
.shortcut-controls { flex-wrap: nowrap; }
.shortcut-binding { flex: 1; min-width: 0; white-space: nowrap; }
.voice-mode-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.voice-mode-row .voice-mode-switch { width: var(--settings-control-width); max-width: 100%; }
</style>
