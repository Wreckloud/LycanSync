<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { Pencil, Trash2 } from '@lucide/vue';
import type { useCallSoundPreferences } from '../../settings/useCallSoundPreferences';
import InlineFeedback from '../InlineFeedback.vue';

const props = defineProps<{ preferences: ReturnType<typeof useCallSoundPreferences> }>();
const emit = defineEmits<{ edit: [] }>();
const { current, presets } = props.preferences;
const action = ref<'新建' | '另存为' | '重命名' | '删除' | null>(null);
const input = ref<HTMLInputElement>();
const name = ref('');
const duplicate = computed(() => props.preferences.nameTaken(name.value, action.value === '重命名' ? current.value : undefined));

watch(action, async value => {
  if (!value) return;
  emit('edit');
  name.value = value === '重命名' ? current.value.name : '';
  await nextTick();
  input.value?.select();
});

function confirm() {
  if (action.value === '删除') props.preferences.deletePreset();
  else {
    if (!name.value.trim() || duplicate.value) return;
    if (action.value === '重命名') props.preferences.renamePreset(name.value);
    else props.preferences.createPreset(name.value, action.value === '另存为');
  }
  action.value = null;
}
</script>

<template>
  <div v-if="!action" class="settings-actions preset-picker">
    <select aria-label="提示音方案" :value="current.id" @keydown.esc.stop @change="preferences.selectPreset(($event.target as HTMLSelectElement).value)">
      <optgroup label="内置方案">
        <option v-for="preset in presets.filter(item => !item.custom)" :key="preset.id" :value="preset.id">{{ preset.name }}</option>
      </optgroup>
      <optgroup v-if="presets.some(item => item.custom)" label="我的方案">
        <option v-for="preset in presets.filter(item => item.custom)" :key="preset.id" :value="preset.id">{{ preset.name }}</option>
      </optgroup>
    </select>
    <slot />
    <button type="button" @click="action = '新建'">新建</button>
    <button type="button" @click="action = '另存为'">另存为</button>
    <template v-if="current.custom">
      <button type="button" aria-label="重命名方案" title="重命名方案" @click="action = '重命名'"><Pencil :size="14" /></button>
      <button type="button" aria-label="删除方案" title="删除方案" @click="action = '删除'"><Trash2 :size="14" /></button>
    </template>
  </div>
  <form v-else class="settings-actions preset-picker" @submit.prevent="confirm" @keydown.esc.stop="action = null">
    <span v-if="action === '删除'">删除「{{ current.name }}」并切回默认方案？本机文件会保留。</span>
    <input v-else ref="input" v-model="name" type="text" aria-label="方案名称" maxlength="24"
      :placeholder="action === '新建' ? '新方案名称（从默认方案开始）' : '方案名称'" />
    <button type="submit" :disabled="action !== '删除' && (!name.trim() || duplicate)">{{ action === '删除' ? '确认删除' : '保存' }}</button>
    <button type="button" @click="action = null">取消</button>
  </form>
  <InlineFeedback v-if="action && action !== '删除' && duplicate" message="已有同名方案，请换一个名称。" />
</template>

<style scoped>
.preset-picker > :is(select, input, span) { flex: 1 1 160px; min-width: 0; overflow-wrap: anywhere; }
.preset-picker input { padding: var(--button-padding); min-height: var(--button-height); border: 1px solid var(--border); border-radius: var(--control-radius); background: var(--background); color: var(--text); }
</style>
