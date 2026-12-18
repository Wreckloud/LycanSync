<script setup lang="ts">
import { AudioLines, CornerUpLeft, Headphones, LogOut, MessagesSquare, Mic, MicOff, Users, X } from '@lucide/vue';
import { androidVoice, type AndroidVoiceState } from '../androidChat';
import type { GroupSummary } from '../group/groupApi';
import VoiceConnectionTower from './VoiceConnectionTower.vue';
import IconButton from './IconButton.vue';

const props = defineProps<{
  compact: boolean;
  drawer?: 'groups' | 'members' | 'call';
  unread: boolean;
  group: GroupSummary | null;
  call: AndroidVoiceState | null;
  callName?: string;
  count: number;
  canJoin: boolean;
}>();
const emit = defineEmits<{
  drawer: [value?: 'groups' | 'members' | 'call'];
  preview: [groupId: string];
  join: [groupId: string];
}>();
const phases = { joining: '连接中', connected: '已连接', reconnecting: '重连中', idle: '未连接' };
let startY: number | undefined;
function toggleMic() {
  if (props.call?.phase === 'connected') androidVoice?.microphone(!props.call.microphone);
}
</script>

<template>
  <nav class="mobile-bar" aria-label="聊天与语音" :inert="!!drawer">
    <template v-if="compact">
      <button type="button" class="bar-tab" :class="{ unread }" @click="emit('drawer', 'groups')"><MessagesSquare :size="19" />群聊</button>
      <button type="button" class="bar-tab" :disabled="!group" @click="emit('drawer', 'members')"><Users :size="19" />成员</button>
    </template>
    <div v-if="call || canJoin" class="bar-voice" :data-testid="call ? 'callbar' : undefined">
      <button type="button" class="call-state" @click="emit('drawer', 'call')">
        <VoiceConnectionTower v-if="call" :status="call.phase" />
        <AudioLines v-else :size="18" />
        <span><strong>{{ call ? phases[call.phase] : '语音' }}</strong>
          <small>{{ call ? callName : count ? count + ' 人在聊' : '未连接' }}</small></span>
      </button>
      <IconButton v-if="call" :label="call.microphone ? '关闭麦克风' : '打开麦克风'"
        :disabled="call.phase !== 'connected'" @click="toggleMic">
        <Mic v-if="call.microphone" :size="18" /><MicOff v-else :size="18" />
      </IconButton>
    </div>
  </nav>
  <section v-if="drawer === 'call'" class="call-sheet" role="dialog" aria-label="通话操作"
    @keydown.esc.stop="emit('drawer')">
    <div class="sheet-grip" @pointerdown="startY = $event.clientY; ($event.currentTarget as HTMLElement).setPointerCapture($event.pointerId)"
      @pointerup="if (startY !== undefined && $event.clientY - startY > 48) emit('drawer'); startY = undefined"
      @pointercancel="startY = undefined" />
    <header><strong>{{ callName || group?.name }} · 语音</strong>
      <IconButton label="关闭" @click="emit('drawer')"><X :size="18" /></IconButton>
    </header>
    <button v-if="call?.groupId && call.groupId !== group?.id" type="button" @click="emit('preview', call.groupId)">
      <CornerUpLeft :size="17" />返回当前通话群组
    </button>
    <div class="button-actions" v-if="call">
      <button type="button" :disabled="call.phase !== 'connected'" @click="toggleMic">
        <MicOff v-if="call.microphone" :size="17" /><Mic v-else :size="17" />{{ call.microphone ? '静音' : '开麦' }}
      </button>
      <button type="button" @click="androidVoice?.leave()" class="hangup"><LogOut :size="17" />{{ call.phase === 'joining' ? '取消连接' : '离开语音' }}</button>
    </div>
    <button v-else-if="canJoin && group" type="button" class="confirm-button" @click="emit('join', group.id)"><Headphones :size="17" />加入语音</button>
  </section>
</template>

<style scoped>
.mobile-bar, .bar-voice, .call-sheet header { display: flex; align-items: center; min-width: 0; }
.mobile-bar { grid-area: 2 / 1; background: var(--panel-sidebar); border-top: 1px solid var(--border); padding-left: 6px; }
.bar-tab, .call-state { padding: 0; background: none; border: 0; color: var(--muted); min-height: 46px; }
.bar-tab { position: relative; display: grid; justify-items: center; align-content: center; gap: 3px; flex: 0 0 44px; font-size: 12px; }
.unread::after { content: ''; position: absolute; background: var(--accent); width: 6px; height: 6px; border-radius: 50%; top: 3px; right: 7px; }
.bar-voice { margin-left: 6px; padding-left: 10px; border-left: 1px solid var(--border); flex: 1; max-width: 200px; }
.call-state { text-align: left; overflow: hidden; min-width: 44px; }
.call-state > svg { flex: none; }
.bar-voice .icon-button, .call-sheet .icon-button { width: 44px; height: 44px; border: 0; background: transparent; }
.call-sheet { position: fixed; bottom: 0; left: 0; right: 0; margin: auto; width: min(100%, 520px); max-height: 90%; overflow: auto;
  z-index: 9; background: var(--panel); border: 1px solid var(--border); border-radius: 10px 10px 0 0; padding: 0 16px 16px; }
.sheet-grip { height: 32px; display: grid; place-items: center; touch-action: none; }
.sheet-grip::after { content: ''; height: 4px; width: 32px; border-radius: 4px; background: var(--muted); }
.call-sheet header { justify-content: space-between; margin-bottom: 8px; }
.call-sheet strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.call-sheet > button { width: 100%; min-height: 44px; }
.call-sheet .button-actions { margin-top: 10px; }
.button-actions button { flex: 1; min-height: 44px; }
.hangup { display: flex; align-items: center; justify-content: center; gap: 6px; color: var(--danger); border: 1px solid #71383b; background: #2a1b20; border-radius: var(--control-radius); }
@media (max-width: 388px) {
  .bar-voice { margin: 0; padding: 0; border: 0; }
  .call-state > svg { display: none; }
  .mobile-bar { padding: 0; }
  .call-state strong { font-size: 12px; }
}
</style>
