<script setup lang="ts">
import { ChevronDown, Copy, Minus, RotateCcw, Square, X } from '@lucide/vue';
import { ref } from 'vue';
import { useWatchingWindowOpacity } from '../viewing/useWatchingWindowOpacity';
import type { ViewerWindowState } from '../viewing/viewerPage';
import ViewerPinButton from './ViewerPinButton.vue';

const props = defineProps<{ viewerWindow: Window; groupName: string }>();
const bridge = props.viewerWindow.lycanViewerWindow;
const maximized = ref(false);
const nearTop = ref(false);
const notice = ref('');
const settingsOpen = ref(false);
const settingsTrigger = ref<HTMLButtonElement>();
const { opacity, hovered, preview, saveOpacity } = useWatchingWindowOpacity(props.viewerWindow, notice);
let drag: { pointer: number; x: number; y: number } | undefined;
let moved = false;

function updateWindowState(state: ViewerWindowState) {
  maximized.value = !!state.maximized;
  if (!state.visible || !state.focused) settingsOpen.value = false;
  if (!state.visible) hovered.value = nearTop.value = false;
}

function dismissSettings() {
  if (!settingsOpen.value) return;
  settingsOpen.value = false;
  settingsTrigger.value?.focus();
}

function resetSettings() {
  opacity.value = 100;
  saveOpacity();
}

async function windowAction(action: 'minimize' | 'toggleMaximize') {
  if (!bridge) return;
  notice.value = '';
  try {
    await bridge[action]();
    if (action === 'minimize') nearTop.value = false;
  } catch {
    notice.value = action === 'minimize' ? '窗口未能最小化。' : '未能调整窗口大小。';
  }
}

function startDrag(event: PointerEvent) {
  moved = false;
  drag = undefined;
  const target = event.target as Element;
  if (target.closest('.watching-settings')) return;
  settingsOpen.value = false;
  if (!bridge || maximized.value || event.pointerType !== 'mouse' || event.button !== 0) return;
  if (target.closest('button, input, .is-annotating')) return;
  const surface = target.closest('.viewing-surface, .watching-titlebar');
  if (!surface) return;
  notice.value = '';
  // 原生拖动区会吞掉点击和滚轮，等鼠标确实移动后才接管手势。
  surface.setPointerCapture(event.pointerId);
  drag = { pointer: event.pointerId, x: Math.floor(event.clientX), y: Math.floor(event.clientY) };
}

function pointerMove(event: PointerEvent) {
  if (!bridge) return;
  if (!event.buttons) nearTop.value = event.clientY <= Math.min(props.viewerWindow.innerHeight / 4, 96);
  if (!drag || event.pointerId !== drag.pointer || !(event.buttons & 1)) return;
  if (!moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 5) return;
  moved = true;
  const current = drag;
  void bridge.move(current.x, current.y).catch(() => {
    if (drag !== current) return;
    drag = undefined;
    notice.value = '未能移动观看窗口。';
  });
}

function stopDrag(event: PointerEvent) {
  if (drag?.pointer === event.pointerId) drag = undefined;
}

function suppressDragClick(event: MouseEvent) {
  if (!moved || !event.detail) return;
  moved = false;
  event.stopPropagation();
}
</script>

<template>
  <section class="watching-window" aria-label="多人观看窗口" :class="{ 'is-near-top': nearTop }"
    @pointerdown="startDrag" @pointermove="pointerMove" @pointerenter="hovered = true" @pointerleave="hovered = nearTop = false"
    @lostpointercapture="stopDrag" @pointercancel="stopDrag" @pointerup="stopDrag" @click.capture="suppressDragClick">
    <header v-if="bridge" class="watching-titlebar" :class="{ 'settings-open': settingsOpen }">
      <div class="watching-settings" @keydown.esc.stop="dismissSettings">
        <button ref="settingsTrigger" class="watching-settings-trigger" type="button" aria-label="观看窗口设置"
          :aria-expanded="settingsOpen" @click="settingsOpen = !settingsOpen">
          <span>{{ groupName }}</span><ChevronDown :size="13" />
        </button>
        <Transition name="group-menu">
          <div v-if="settingsOpen" class="watching-settings-panel" role="group" aria-label="观看窗口设置">
            <label>窗口不透明度<strong>{{ opacity }}%</strong>
              <input v-model.number="opacity" type="range" min="40" max="100" step="1" aria-label="窗口不透明度"
                @pointerdown="preview = true" @change="saveOpacity" @pointerup="preview = false"
                @pointercancel="preview = false" @blur="preview = false" />
            </label>
            <button type="button" @click="resetSettings"><RotateCcw :size="13" />恢复默认设置</button>
          </div>
        </Transition>
      </div>
      <div class="window-actions">
        <ViewerPinButton :viewer-window="viewerWindow" titlebar @notice="notice = $event" @state="updateWindowState" />
        <button type="button" aria-label="最小化窗口" title="最小化窗口" @click="windowAction('minimize')"><Minus :size="14" /></button>
        <button type="button" :aria-label="maximized ? '还原窗口' : '最大化窗口'" :title="maximized ? '还原窗口' : '最大化窗口'"
          @click="windowAction('toggleMaximize')">
          <Copy v-if="maximized" :size="14" /><Square v-else :size="14" />
        </button>
        <button type="button" aria-label="关闭窗口" title="关闭窗口" @click="viewerWindow.close()"><X :size="14" /></button>
      </div>
    </header>
    <span v-if="notice" class="watching-notice" role="status">{{ notice }}</span>
    <slot />
  </section>
</template>
