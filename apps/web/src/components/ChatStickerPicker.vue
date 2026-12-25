<script setup lang="ts">
import { ref } from 'vue';
import { Sticker } from '@lucide/vue';
import { stickers, type ChatSticker } from '../chat/chatStickers';
import { useOutsidePress } from './useOutsidePress';

defineProps<{ disabled: boolean }>();
const emit = defineEmits<{ select: [sticker: ChatSticker] }>();
const root = ref<HTMLElement | null>(null);
const trigger = ref<HTMLButtonElement | null>(null);
const open = ref(false);

function close() {
  open.value = false;
}

function escape(event: KeyboardEvent) {
  if (!open.value) return;
  event.stopPropagation();
  close();
  trigger.value?.focus({ preventScroll: true });
}

function dismissAfterFocus(event: FocusEvent) {
  if (event.relatedTarget && !root.value?.contains(event.relatedTarget as Node)) close();
}

useOutsidePress(() => open.value ? root.value : null, close);
</script>

<template>
  <div ref="root" class="chat-stickers" @keydown.esc="escape" @focusout="dismissAfterFocus">
    <button ref="trigger" type="button" aria-label="贴纸" :aria-expanded="open" :disabled="disabled"
      @click="open = !open"><Sticker :size="16" /></button>
    <Transition name="surface-panel" @before-leave="($event as HTMLElement).inert = true">
      <div v-if="open" class="sticker-menu" role="group" aria-label="选择贴纸">
        <button v-for="sticker in stickers" :key="sticker.id" type="button" class="sticker-item" :aria-label="'添加贴纸：' + sticker.name"
          :title="sticker.name" :disabled="disabled" @click="close(); emit('select', sticker)">
          <img :src="sticker.source" :alt="sticker.name" width="56" height="56" draggable="false" />
        </button>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.sticker-menu {
  position: absolute;
  right: 0;
  bottom: calc(100% + 6px);
  z-index: 3; /* 高于覆盖聊天的语音和共享面板。 */
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  width: min(100%, 272px);
  max-height: 50vh;
  overflow-y: auto;
  padding: 7px;
  border: 1px solid var(--border);
  border-radius: var(--control-radius);
  background: var(--panel-raised);
}
.sticker-item { display: grid; place-items: center; padding: 4px; border: 0; border-radius: 5px; background: transparent; cursor: pointer; }
.sticker-item img { display: block; max-width: 100%; height: auto; }
.sticker-item:is(:hover, :focus-visible) { background: var(--border); }
</style>
