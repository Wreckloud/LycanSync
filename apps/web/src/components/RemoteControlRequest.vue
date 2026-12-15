<script setup lang="ts">
import { onMounted, onScopeDispose, ref } from 'vue';
import InlineFeedback from './InlineFeedback.vue';
import { keepDialogFocus } from './dialogFocus';

defineProps<{ name: string; busy: boolean }>();
const emit = defineEmits<{ reject: []; allow: [sourceId: string, publicVideo: boolean] }>();
const monitors = ref<Array<{ sourceId: string; title: string; primary: boolean }>>([]);
const sourceId = ref('');
const publicVideo = ref(true);
const loading = ref(false);
const error = ref('');
const dialog = ref<HTMLElement | null>(null);
let disposed = false;

async function loadMonitors() {
  loading.value = true;
  error.value = '';
  try {
    const desktop = window.lycanDesktop;
    if (!desktop) throw new Error('desktopRequired');
    const snapshot = await desktop.listNativeVideoSources();
    if (disposed) return;
    monitors.value = snapshot.sources.filter(source => source.kind === 'monitor').map((source, index) => ({
      ...source, title: `屏幕 ${index + 1}${source.primary ? '（主显示器）' : ''}`,
    }));
    sourceId.value = (monitors.value.find(source => source.primary) ?? monitors.value[0])?.sourceId ?? '';
    if (!sourceId.value) error.value = '没有可共享的显示器，请检查显示器连接后重试。';
  } catch { if (!disposed) error.value = '未能读取显示器，请重试。'; }
  finally { if (!disposed) loading.value = false; }
}

onMounted(() => {
  dialog.value?.querySelector<HTMLButtonElement>('.card-actions button')?.focus();
  void loadMonitors();
});
onScopeDispose(() => {
  disposed = true;
});
</script>

<template>
  <div class="dialog-backdrop" @mousedown.self.prevent @keydown.esc.stop.prevent="emit('reject')">
    <section ref="dialog" class="dialog-panel dialog-complex remote-request-card" role="dialog" aria-modal="true" aria-labelledby="remote-request-title"
      tabindex="-1" @keydown="keepDialogFocus">
      <header><h2 id="remote-request-title">{{ name }}申请远程控制</h2>
        <p>接受后，{{ name }}可以使用你的鼠标和常用按键。你可以随时停止控制。</p></header>
      <label for="remote-control-monitor">共享显示器</label>
      <select id="remote-control-monitor" v-model="sourceId" :disabled="busy || loading">
        <option v-for="monitor in monitors" :key="monitor.sourceId" :value="monitor.sourceId">{{ monitor.title }}</option>
      </select>
      <label class="remote-request-option"><input v-model="publicVideo" type="checkbox" :disabled="busy">
        向语音频道其他成员公开画面</label>
      <p class="remote-scope-note">{{ publicVideo ? '频道成员都能观看，只有申请者能控制。语音通话不受影响。' : '只有申请者能观看和控制，其他成员只能看到控制状态。语音通话不受影响。' }}</p>
      <div v-if="error" class="remote-read-error">
        <InlineFeedback :message="error" />
        <button type="button" :disabled="busy || loading" @click="loadMonitors">重试</button>
      </div>
      <footer class="card-actions">
        <button type="button" @click="emit('reject')">{{ busy ? '取消准备' : '拒绝' }}</button>
        <InlineFeedback class="card-feedback" :pending="busy ? '正在准备远程控制…' : loading ? '正在读取显示器…' : ''" />
        <button type="button" class="confirm-button card-actions-end" :disabled="busy || loading || !sourceId || Boolean(error)"
          @click="emit('allow', sourceId, publicVideo)">{{ publicVideo ? '接受并向频道共享' : '接受并仅向' + name + '共享' }}</button>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.remote-request-card > label { display: flex; align-items: center; gap: 8px; margin: 16px 0 6px; }
.remote-request-card select { width: 100%; min-height: 36px; }
.remote-request-card > p.remote-scope-note { margin: 0; color: var(--muted); font-size: 13px; line-height: 20px; }
.remote-read-error { display: flex; align-items: center; gap: 8px; margin-top: 12px; }
.remote-read-error button { flex: none; }
.remote-request-card .confirm-button { min-width: min(154px, 100%); overflow-wrap: anywhere; }
</style>
