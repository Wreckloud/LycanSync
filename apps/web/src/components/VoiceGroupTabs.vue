<script setup lang="ts">
import { nextTick, onScopeDispose, ref } from 'vue';
import type { VoiceGroups } from '../preview/voiceGroups';
import DialogTransition from './DialogTransition.vue';
import { keepDialogFocus } from './dialogFocus';
import { useBackdropDismiss } from './useBackdropDismiss';

const props = defineProps<{ rooms: VoiceGroups; replacingMembers: boolean; willCollapse: (id: number) => boolean }>();
const editor = ref<'create' | 'edit' | 'disband'>();
const name = ref('');
const restricted = ref(false);
const error = ref('');
const input = ref<HTMLInputElement>();
const backdrop = useBackdropDismiss(close);
let pending: ReturnType<typeof setTimeout> | undefined;

function select(id: number) {
  clearTimeout(pending);
  const rooms = props.rooms;
  if (id === rooms.selected) return;
  const changingHeight = rooms.locked || props.willCollapse(id) || rooms.groups.some(group => group.id === id && group.private && id !== rooms.joined);
  // 预览收起时标签会离开鼠标，给双击留出时间。同高度切组立即响应。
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
  props.rooms.join(id);
}

function open(edit = false) {
  clearTimeout(pending);
  const group = edit ? props.rooms.current : undefined;
  editor.value = edit ? 'edit' : 'create';
  name.value = group?.name ?? '';
  restricted.value = group?.private ?? false;
  error.value = '';
  void nextTick(() => input.value?.focus());
}

function close() { editor.value = undefined; }

function save() {
  const rooms = props.rooms;
  if (editor.value === 'disband') {
    rooms.disband();
  } else {
    const title = name.value.trim();
    if (!title) return;
    const existing = editor.value === 'edit' ? rooms.current : undefined;
    if (rooms.groups.some(group => group !== existing && group.name === title)) {
      error.value = '已经有同名分组。';
      return;
    }
    if (existing) {
      existing.name = title;
      existing.private = restricted.value;
    } else {
      const id = Math.max(...rooms.groups.map(group => group.id)) + 1;
      rooms.groups.push({ id, name: title, private: restricted.value });
      rooms.join(id);
    }
  }
  close();
}
onScopeDispose(() => clearTimeout(pending));
</script>

<template>
  <div class="voice-tabs" :class="{ 'is-solo': rooms.groups.length === 1, 'is-replacing-members': replacingMembers }">
    <div v-if="rooms.groups.length > 1" class="voice-tab-list" @wheel="scrollTabs">
      <button v-for="(group, index) in rooms.groups" :key="group.id" type="button" class="voice-tab"
        :aria-pressed="rooms.selected === group.id" :style="{ '--order': rooms.groups.length - index }"
        :title="group.name + (group.private ? ' · 仅组内可看' : '') + (rooms.joined === group.id ? ' · 正在通话' : ' · 单击预览，双击加入')"
        @click="select(group.id)" @dblclick="join(group.id)" @keydown.enter.prevent="join(group.id)"
        @contextmenu.prevent="group.id && group.id === rooms.joined && open(true)">
        <i v-if="rooms.joined === group.id" aria-label="正在通话" />
        <span>{{ group.name }}</span><small>{{ rooms.count(group.id) }}</small>
      </button>
    </div>
    <button type="button" class="voice-tab-add" title="创建分组" aria-label="创建分组" @click="open()">＋</button>
    <button v-if="rooms.selected !== rooms.joined" type="button" class="voice-tab-join" @click="join(rooms.selected)">
      {{ rooms.selected ? '加入分组' : '回到默认' }}
    </button>
    <button v-if="rooms.joined" type="button" @click="open(true)">分组设置</button>
  </div>
  <Teleport to="body">
    <DialogTransition>
      <div v-if="editor" class="dialog-backdrop" v-on="backdrop" @keydown.esc.stop="close">
        <form class="dialog-panel voice-tab-dialog" role="dialog" aria-modal="true" aria-labelledby="voice-tabs-title"
          @submit.prevent="save" @keydown="keepDialogFocus">
          <h2 id="voice-tabs-title">{{ editor === 'disband' ? '解散「' + rooms.current?.name + '」？' : editor === 'edit' ? '分组设置' : '创建分组' }}</h2>
          <p v-if="editor === 'disband'">组内 {{ rooms.count(rooms.joined) }} 人会一起回到默认语音。{{ rooms.current?.private ? '共享画面也会变成公开。' : '' }}</p>
          <template v-else>
            <label for="voice-tab-name">分组名称</label>
            <input id="voice-tab-name" ref="input" v-model="name" maxlength="12" placeholder="例如，怪猎" @input="error = ''" />
            <label>仅组内可看<input v-model="restricted" type="checkbox" /></label>
            <p>{{ restricted ? '组外只显示头像和昵称，群内朋友可以直接加入。' : '其他组可以看画面，加入后才能听到人声和游戏声。' }}</p>
            <span v-if="error" role="alert">{{ error }}</span>
          </template>
          <footer class="card-actions">
            <button v-if="editor === 'edit'" type="button" @click="editor = 'disband'">解散分组</button>
            <button type="button" @click="close">取消</button>
            <button type="submit" :disabled="editor !== 'disband' && !name.trim()" class="confirm-button">
              {{ editor === 'disband' ? '解散分组' : editor === 'create' ? '创建并加入' : '保存' }}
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
.voice-tabs .voice-tab-add { font-size: 16px; width: 20px; }
.voice-tabs.is-solo .voice-tab-add { height: 16px; line-height: 14px; }
.voice-tabs .voice-tab-join { color: var(--good); }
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
  display: flex;
  flex: none;
  gap: 6px;
  align-items: center;
  justify-content: center;
  height: 25px;
  padding: 0 19px 2px;
  font-size: 13px;
  z-index: var(--order);
  --tab-fill: var(--panel);
}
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
.voice-tab[aria-pressed="false"]:hover { --tab-fill: var(--panel-raised); }
.voice-tab-list .voice-tab[aria-pressed="true"] { --tab-fill: var(--tab-face); color: var(--text); z-index: 100; }
.voice-tab[aria-pressed="true"]::after { top: 0; }
.viewing-fold-strip.is-under-focus ~ .voice-tabs .voice-tab[aria-pressed="true"]::after {
  box-shadow: inset 0 0 0 30px transparent;
  transition: background-color var(--motion-surface-duration) ease, box-shadow var(--motion-surface-duration) ease 360ms;
}
.voice-panel:has(.is-focus-stage .viewing-tile:hover) .viewing-fold-strip.is-under-focus ~ .voice-tabs .voice-tab[aria-pressed="true"]::after {
  box-shadow: inset 0 0 0 30px var(--media-toolbar-tint);
  transition-delay: 0s;
}
.voice-tab span { overflow: hidden; text-overflow: ellipsis; max-width: 110px; }
.voice-tab small { color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.voice-tab i { width: 5px; height: 5px; background: var(--good); border-radius: 50%; position: absolute; left: 11px; }
.voice-tab-dialog { --dialog-width: 390px; display: grid; gap: 12px; }
.voice-tab-dialog label { display: flex; justify-content: space-between; align-items: center; font-size: 13px; }
.voice-tab-dialog p { color: var(--muted); margin: 0; font-size: 13px; line-height: 1.6; }
.voice-tab-dialog input { accent-color: var(--good); }
.voice-tab-dialog #voice-tab-name { padding: var(--button-padding); height: var(--button-height); background: var(--background); color: var(--text); border: 1px solid var(--border); border-radius: 5px; }
.voice-tab-dialog .card-actions { display: flex; justify-content: flex-end; gap: 8px; }
.voice-tab-dialog .card-actions button:first-child:nth-last-child(3) { margin-right: auto; color: var(--danger); }
</style>
