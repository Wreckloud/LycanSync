<script setup lang="ts">
import AppProgress from './AppProgress.vue';
import ReleaseNotes from './ReleaseNotes.vue';
import { computed, onMounted, ref } from 'vue';
import { LoaderCircle, X } from '@lucide/vue';
const props = defineProps<{ state: StartupUpdateState | null; modal?: boolean }>();
const emit = defineEmits<{ skip: [] }>();
const panel = ref<HTMLElement | null>(null);
const canSkip = computed(() => !['preparing', 'installing'].includes(props.state?.phase ?? ''));
function keydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && canSkip.value) { event.preventDefault(); emit('skip'); }
  if (!props.modal || event.key !== 'Tab') return;
  event.preventDefault();
  (panel.value?.querySelector<HTMLButtonElement>('button') ?? panel.value)?.focus();
}
onMounted(() => { if (props.modal) panel.value?.focus(); });
</script>

<template>
  <main class="startup-update-screen" :class="{ 'is-modal': modal }">
    <section ref="panel" class="startup-update-card" :class="{ 'dialog-panel dialog-compact': modal }" aria-labelledby="startup-update-title"
      :role="modal ? 'dialog' : undefined" :aria-modal="modal || undefined" :tabindex="modal ? -1 : undefined" @keydown="keydown">
      <header class="startup-update-heading">
        <h1 id="startup-update-title">{{ modal ? '更新 LycanSync' : '准备进入 LycanSync' }}</h1>
        <button v-if="canSkip" type="button" class="dialog-close" @click="$emit('skip')"><X :size="16" aria-hidden="true" /><span>暂不更新</span></button>
      </header>
      <p role="status">{{ state?.message || '正在准备…' }}</p>
      <template v-if="state?.phase === 'downloading'">
        <div class="startup-update-progress-label">
          <span>版本 {{ state.nextVersion }}</span><span>{{ state.percent ?? 0 }}%</span>
        </div>
        <AppProgress :percent="state.percent ?? 0" label="更新下载进度" />
        <ReleaseNotes v-if="!modal" title="本次更新" :notes="state.releaseNotes" />
      </template>
      <LoaderCircle v-else-if="state?.phase !== 'ready'" class="startup-update-spinner" :size="18" aria-hidden="true" />
    </section>
  </main>
</template>

<style scoped>
.startup-update-screen { display: grid; place-items: safe center; flex: 1; min-height: 0; overflow: auto; padding: 24px; }
.startup-update-screen.is-modal { width: 100%; padding: 0; max-height: 100%; flex: none; }
.is-modal .startup-update-card { width: min(var(--dialog-width), 100%); padding: 16px; }
.is-modal .startup-update-card h1 { font-size: 16px; line-height: 24px; margin: 4px 0; }
.is-modal .startup-update-card p { margin: 8px 0 12px; color: var(--text); font-size: 14px; }
.startup-update-card { width: min(420px, 100%); padding: 24px; border: 1px solid var(--border); border-radius: 8px; background: var(--panel); font-size: 14px; line-height: 20px; }
.startup-update-heading { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.startup-update-card h1 { margin: 0 0 4px; font-size: 22px; line-height: 32px; }
.startup-update-card p { margin: 0 0 20px; color: var(--muted); font-size: 13px; }
.startup-update-progress-label { display: flex; justify-content: space-between; gap: 16px; font-size: 13px; color: var(--muted); }
.startup-update-card .app-progress { margin-top: 8px; }
.startup-update-spinner { color: var(--muted); animation: app-loading-spin 1s linear infinite; }
@media (max-width: 420px) { .startup-update-card { padding: 20px; } .startup-update-card h1 { font-size: 20px; } }
</style>
