<script setup lang="ts">
import { nextTick, onScopeDispose, ref, watch } from 'vue';
import { autoUpdate, computePosition, flip, offset, shift } from '@floating-ui/dom';
import { ChevronDown, LogOut, Plus, Settings, Trash2 } from '@lucide/vue';
import type { VoiceGroups } from '../rtc/voiceGroups';
import DialogTransition from './DialogTransition.vue';
import { keepDialogFocus } from './dialogFocus';
import { useBackdropDismiss } from './useBackdropDismiss';

type Editor = 'EDIT' | 'DISBAND';
const props = defineProps<{ rooms: VoiceGroups; replacingMembers: boolean; willCollapse: (id: number) => boolean }>();
const editor = ref<Editor>();
const name = ref('');
const restricted = ref(false);
let editingId = 0;
const input = ref<HTMLInputElement>();
const cancel = ref<HTMLButtonElement>();
const backdrop = useBackdropDismiss(close);
let pending: ReturnType<typeof setTimeout> | undefined;

const menu = ref<HTMLElement>();
const anchor = ref<HTMLElement>();
const tabs = ref<HTMLElement>();

function toggleMenu(event: MouseEvent) {
  clearTimeout(pending);
  anchor.value = anchor.value ? undefined : (event.currentTarget as HTMLElement).closest<HTMLElement>('.voice-tab')!;
}

function closeMenu() {
  anchor.value?.querySelector<HTMLButtonElement>('.voice-tab-menu-trigger')?.focus({ preventScroll: true });
  anchor.value = undefined;
}

// 菜单移到滚动条外，仍跟随当前通话标签，而不是正在预览的标签。
watch(menu, (element, _, onCleanup) => {
  const tab = anchor.value;
  if (!element || !tab) return;
  const dismiss = (event: Event) => {
    const path = event.composedPath();
    if (!path.includes(tab) && !path.includes(element)) anchor.value = undefined;
  };
  const stop = autoUpdate(tab, element, async () => {
    const { x, y } = await computePosition(tab, element, {
      placement: 'bottom-start', strategy: 'fixed', middleware: [offset(6), flip(), shift({ padding: 8 })],
    });
    if (menu.value !== element) return;
    const first = !element.style.visibility;
    Object.assign(element.style, { left: x + 'px', top: y + 'px', visibility: 'visible' });
    if (first) element.focus({ preventScroll: true });
  });
  document.addEventListener('pointerdown', dismiss, true);
  document.addEventListener('focusin', dismiss);
  onCleanup(() => {
    stop();
    document.removeEventListener('pointerdown', dismiss, true);
    document.removeEventListener('focusin', dismiss);
  });
}, { flush: 'post' });

function select(id: number) {
  clearTimeout(pending);
  anchor.value = undefined;
  const rooms = props.rooms;
  if (id === rooms.selected) return;
  const changingHeight = rooms.locked || props.willCollapse(id) || rooms.groups.some(group => group.id === id && group.restricted && id !== rooms.joined);
  // 空分组和共享收起都会移动标签，给第二次点击留出时间。同高度切组立即响应。
  if (changingHeight) {
    pending = setTimeout(() => {
      if (rooms.groups.some(group => group.id === id)) rooms.selected = id;
    }, 260);
  } else rooms.selected = id;
}

function scrollTabs(event: WheelEvent) {
  const list = event.currentTarget as HTMLElement;
  if (!event.deltaY || event.ctrlKey || list.scrollWidth <= list.clientWidth) return;
  event.preventDefault();
  list.scrollLeft += event.deltaY;
}

function join(id: number) {
  clearTimeout(pending);
  closeMenu();
  void props.rooms.change('JOIN', id);
}

function createGroup() {
  clearTimeout(pending);
  closeMenu();
  // 由服务端在当前房间内分配可用的分组编号。
  void props.rooms.change('CREATE', 0, '', false);
}

function open(mode: Editor) {
  clearTimeout(pending);
  closeMenu();
  const group = props.rooms.current;
  if (!group?.id) return;
  editor.value = mode;
  name.value = group.name;
  restricted.value = group.restricted;
  editingId = group.id;
  props.rooms.error = '';
  void nextTick(() => (input.value ?? cancel.value)?.focus());
}

function close() { editor.value = undefined; }

async function save() {
  const rooms = props.rooms;
  const action = editor.value;
  if (!action) return;
  const saved = action === 'DISBAND'
    ? await rooms.change(action, editingId)
    : await rooms.change(action, editingId, name.value.trim(), restricted.value);
  if (saved) close();
}
watch(() => props.rooms.joined, () => {
  clearTimeout(pending);
  anchor.value = undefined;
  close();
});
watch(() => props.rooms.selected, () => {
  tabs.value?.querySelector('.is-selected')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}, { flush: 'post' });
onScopeDispose(() => clearTimeout(pending));
</script>

<template>
  <div class="voice-tabs" :class="{ 'is-solo': rooms.groups.length === 1, 'is-replacing-members': replacingMembers }">
    <div v-if="rooms.groups.length > 1" ref="tabs" class="voice-tab-list" @wheel="scrollTabs" @scroll="anchor = undefined">
      <div v-for="(group, index) in rooms.groups" :key="group.id" class="voice-tab"
        :class="{ 'is-selected': rooms.selected === group.id }" :style="{ '--order': rooms.groups.length - index }"
        @contextmenu.prevent="group.id && group.id === rooms.joined && toggleMenu($event)">
        <button type="button" class="voice-tab-select" :aria-current="rooms.joined === group.id" :aria-pressed="rooms.selected === group.id"
          :title="group.name + (group.restricted ? ' · 仅组内可看' : '') + (rooms.joined === group.id ? ' · 正在通话' : ' · 单击预览，双击加入')"
          @click="select(group.id)" @dblclick="join(group.id)" @keydown.enter.prevent="join(group.id)">
          <span>{{ group.name }}</span>
        </button>
        <button v-if="group.id && group.id === rooms.joined" type="button" class="voice-tab-menu-trigger"
          :aria-label="group.name + '分组菜单'" :aria-expanded="!!anchor" @click="toggleMenu" @keydown.esc.stop="closeMenu">
          <ChevronDown :size="14" aria-hidden="true" />
        </button>
      </div>
    </div>
    <button type="button" class="voice-tab-add" title="创建并加入分组" aria-label="创建并加入分组"
      :disabled="rooms.busy" @click="createGroup">
      <Plus :size="15" aria-hidden="true" /><span v-if="rooms.groups.length === 1">分组</span>
    </button>
    <button v-if="rooms.selected !== rooms.joined" type="button" class="voice-tab-join" @click="join(rooms.selected)">
      加入分组
    </button>
  </div>
  <Teleport to="body">
    <Transition name="group-menu">
      <div v-if="anchor" ref="menu" class="voice-tab-menu menu-list" tabindex="-1" aria-label="当前分组操作" @keydown.esc.stop="closeMenu">
        <button type="button" @click="join(0)"><LogOut :size="15" aria-hidden="true" />退出分组</button>
        <button type="button" @click="open('EDIT')"><Settings :size="15" aria-hidden="true" />分组设置</button>
        <div class="menu-session">
          <button type="button" class="is-danger" @click="open('DISBAND')"><Trash2 :size="15" aria-hidden="true" />解散分组</button>
        </div>
      </div>
    </Transition>
    <DialogTransition>
      <div v-if="editor" class="dialog-backdrop" v-on="backdrop" @keydown.esc.stop="close">
        <form class="dialog-panel voice-tab-dialog" role="dialog" aria-modal="true" aria-labelledby="voice-tabs-title"
          @submit.prevent="save" @keydown="keepDialogFocus">
          <h2 id="voice-tabs-title">{{ editor === 'DISBAND' ? '解散「' + rooms.current?.name + '」？' : '分组设置' }}</h2>
          <p v-if="editor === 'DISBAND'">组内成员会一起回到分组1。{{ rooms.current?.restricted ? '共享画面也会变成公开。' : '' }}</p>
          <template v-else>
            <label for="voice-tab-name">分组名称（最多 3 个字）</label>
            <input id="voice-tab-name" ref="input" v-model="name" maxlength="3" placeholder="留空自动命名，如分组2" @input="rooms.error = ''" />
            <label>仅组内可看<input v-model="restricted" type="checkbox" /></label>
            <p>{{ restricted ? '组外只显示头像和昵称，群内朋友可以直接加入。' : '其他组可以看画面，加入后才能听到人声和游戏声。' }}</p>
          </template>
          <span v-if="rooms.error" role="alert">{{ rooms.error }}</span>
          <footer class="card-actions">
            <button ref="cancel" type="button" @click="close">取消</button>
            <button type="submit" :disabled="rooms.busy" class="confirm-button card-actions-end" :class="{ 'is-danger': editor === 'DISBAND' }">
              {{ editor === 'DISBAND' ? '解散分组' : '保存' }}
            </button>
          </footer>
        </form>
      </div>
    </DialogTransition>
  </Teleport>
</template>

<style>
/* 手柄和页签都放在观看区内，聊天与成员栏继续使用实测的同一个下沿。 */
.voice-panel:has(> .voice-tabs:not(.is-solo)) {
  --tab-depth: 25px;
  padding-bottom: calc(16px + var(--tab-depth));

  /* 卡片和网格已在切组时淡入，首帧到达后不再从透明开始。 */
  & .viewing-member-strip video.is-video-ready { animation: none; }
  & .viewing-tile video.is-video-ready { transition: none; }
}
.voice-panel:has(> .voice-tabs:not(.is-solo)) > :is(.viewing-fold, .viewing-fold-strip) { bottom: var(--tab-depth); }
.voice-panel:has(> .voice-tabs:not(.is-solo)):has(.viewing-fold[aria-expanded="false"]) { padding-bottom: var(--tab-depth); }
.voice-tabs {
  position: absolute;
  inset: auto 0 0;
  display: flex;
  align-items: start;
  gap: 10px;
  padding-inline: 16px;
  height: var(--tab-depth, 16px);
  background: var(--panel);
  pointer-events: auto;
  --tab-face: var(--panel-soft);
}
.voice-panel.mobile-panel:has(> .voice-tabs) { padding-bottom: 0; }
.mobile-panel > .voice-tabs:not(.is-solo) { position: relative; height: 36px; gap: 4px; padding-inline: 6px; }
.mobile-panel > .voice-tabs.is-solo { bottom: 14px; }
.voice-tabs.is-solo { background: transparent; pointer-events: none; }
/* 从带成员行的聚焦切到另一组，网格一次接过原来的全部空间。 */
.voice-panel:has(> .is-replacing-members) .call-viewing-panel:has(> .layout-reveal-leave-active) {
  & > .layout-reveal-leave-active { display: none; }
  & > .viewing-stage { transition: none; }
}
.voice-panel .private-preview-label { align-self: center; color: var(--muted); font-size: 13px; }
.voice-panel:has(> .voice-tabs:not(.is-solo)) ~ .group-conversation .message-list {
  mask-image: linear-gradient(transparent var(--chat-covered-height), black calc(var(--chat-covered-height) + 12px));
}
.viewing-fold[aria-expanded="false"] ~ .voice-tabs { --tab-face: var(--panel); }
.viewing-fold-strip.is-under-focus ~ .voice-tabs { --tab-face: #050608; }
.voice-tabs button {
  height: 23px;
  padding: 0;
  min-height: 0;
  border: 0;
  background: transparent;
  font-size: 12px;
  color: var(--muted);
  white-space: nowrap;
  cursor: pointer;
  pointer-events: auto;
}
.voice-tabs button:hover { color: var(--text); }
.voice-tab-add, .voice-tab-menu-trigger { display: grid; place-items: center; }
.voice-tabs .voice-tab-add { flex: 0 0 24px; height: 25px; margin-top: -1px; }
.voice-tabs.is-solo .voice-tab-add {
  flex-basis: auto;
  grid-auto-flow: column;
  gap: 2px;
  height: 16px;
  margin-top: 0;
  line-height: 16px;
}
.voice-tabs .voice-tab-join { margin-left: auto; color: var(--good); animation: group-content-reveal var(--motion-surface-duration) ease; }
.voice-tab-list {
  display: flex;
  margin-top: -1px;
  width: max-content;
  min-width: 0;
  isolation: isolate;
  overflow-x: auto;
  scrollbar-width: none;
  pointer-events: auto;
}
.voice-tab-list .voice-tab {
  position: relative;
  isolation: isolate;
  flex: 0 0 84px;
  height: 25px;
  z-index: var(--order);
  --tab-fill: var(--panel);
}
.voice-tab .voice-tab-select {
  display: grid;
  place-items: center;
  grid-template-columns: minmax(0, 1fr);
  width: 100%;
  height: 100%;
  padding: 0 19px 2px;
  font-size: 13px;
}
.voice-tab:has(.voice-tab-menu-trigger) .voice-tab-select { padding-right: 24px; }
.voice-tab-select span {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  transition: transform var(--motion-surface-duration) var(--motion-ease);
}
.voice-tab.is-selected span { animation: voice-tab-settle var(--motion-expand-duration) var(--motion-ease); }
@keyframes voice-tab-settle { from { opacity: .6; transform: translateY(-2px); } }
.voice-tab-select:active span { transform: translateY(1px); }
.voice-tab .voice-tab-menu-trigger { position: absolute; right: 7px; top: 0; width: 19px; }
.voice-tab-menu-trigger svg { transition: transform var(--motion-feedback-duration) ease; }
.voice-tab-menu-trigger[aria-expanded="true"] svg { transform: rotate(180deg); }
.voice-tab-menu { position: fixed; visibility: hidden; z-index: 40; outline: none; }
.voice-tab + .voice-tab { margin-left: -11px; }
.voice-tab::before, .voice-tab::after {
  content: '';
  position: absolute;
  inset: 0;
  background-color: var(--border);
  z-index: -2;
  clip-path: polygon(0 0, 100% 0, calc(100% - 5px) 91%, calc(100% - 7px) 100%, 7px 100%, 5px 91%);
}
.voice-tab::after {
  inset: 1px;
  background-color: var(--tab-fill);
  z-index: -1;
  transition: background-color var(--motion-surface-duration) ease;
}
.voice-tab:not(.is-selected):hover { --tab-fill: var(--panel-raised); }
.voice-tab-list .voice-tab.is-selected { --tab-fill: var(--tab-face); z-index: 100; }
.voice-tab.is-selected .voice-tab-select { color: var(--text); }
.voice-tab-select[aria-current="true"] { color: var(--text); font-weight: 700; }
.voice-tab.is-selected::after { top: 0; }
.viewing-fold-strip.is-under-focus ~ .voice-tabs .voice-tab.is-selected::after {
  box-shadow: inset 0 0 0 30px transparent;
  transition: background-color var(--motion-surface-duration) ease, box-shadow var(--motion-surface-duration) ease 360ms;
}
.voice-panel:has(.is-focus-stage .viewing-tile:hover) .viewing-fold-strip.is-under-focus ~ .voice-tabs .voice-tab.is-selected::after {
  box-shadow: inset 0 0 0 30px var(--media-toolbar-tint);
  transition-delay: 0s;
}
.voice-tab-dialog { --dialog-width: 390px; display: grid; gap: 12px; }
.voice-tab-dialog label { display: flex; justify-content: space-between; align-items: center; font-size: 13px; }
.voice-tab-dialog p { color: var(--muted); margin: 0; font-size: 13px; line-height: 1.6; }
.voice-tab-dialog input { accent-color: var(--good); }
.voice-tab-dialog #voice-tab-name { padding: var(--button-padding); height: var(--button-height); background: var(--background); color: var(--text); border: 1px solid var(--border); border-radius: 5px; }
</style>
