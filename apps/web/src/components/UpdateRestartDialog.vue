<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { X } from '@lucide/vue';
import currentRelease from '../../release-notes.json';
import { useBackdropDismiss } from './useBackdropDismiss';
import { keepDialogFocus } from './dialogFocus';

const props = defineProps<{
  version: string; nextVersion?: string; releaseNotes?: string; checking: boolean; error: string;
}>();
const emit = defineEmits<{ cancel: []; retry: []; confirm: [] }>();
const dialog = ref<HTMLElement | null>(null);
const backdropEvents = useBackdropDismiss(() => emit('cancel'));
const failed = computed(() => !props.checking && Boolean(props.error));
const available = computed(() => !props.checking && !props.error && Boolean(props.nextVersion));
const status = computed(() => {
  if (props.checking) return '正在检查更新…';
  if (failed.value) return props.error;
  return available.value ? `发现新版本 ${props.nextVersion}` : '当前已是最新版本';
});
const changes = computed(() => {
  if (props.checking) return [];
  // 旧更新源可能没有日志，不能把本机版本的说明标成新版内容。
  if (available.value) return props.releaseNotes?.split('\n').map(line => line.trim()).filter(Boolean) ?? [];
  return currentRelease.version === props.version ? currentRelease.changes : [];
});

function focusFirstAction() { dialog.value?.querySelector('button')?.focus({ preventScroll: true }); }
onMounted(focusFirstAction);
watch(() => available.value || failed.value, focusFirstAction, { flush: 'post' });
</script>

<template>
  <div class="dialog-backdrop" v-on="backdropEvents" @keydown.esc.stop="emit('cancel')">
    <section ref="dialog" class="dialog-panel dialog-confirm update-dialog" role="dialog" aria-modal="true"
      aria-labelledby="update-title" aria-describedby="update-status" tabindex="-1" @keydown="keepDialogFocus">
      <header>
        <h2 id="update-title">检查更新</h2>
        <button v-if="!available && !failed" type="button" class="dialog-close" @click="emit('cancel')">
          <X :size="16" aria-hidden="true" />关闭
        </button>
      </header>
      <div class="version-summary">
        <img src="../../electron/app.ico" width="52" height="52" alt="" />
        <div>
          <strong id="update-status" :role="failed ? 'alert' : 'status'"
            :class="{ failed, latest: !checking && !failed && !available }">{{ status }}</strong>
          <small>LycanSync · 当前版本 {{ version }}</small>
        </div>
      </div>
      <div v-if="changes.length" class="release-notes">
        <strong>{{ available ? nextVersion : version }} 更新内容</strong>
        <ul><li v-for="(change, index) in changes" :key="index">{{ change }}</li></ul>
      </div>
      <div v-if="available" class="update-impact">更新将结束当前通话和屏幕共享。更新完成后，LycanSync 会自动重新打开。</div>
      <footer v-if="available || failed" class="card-actions">
        <button type="button" @click="emit('cancel')">{{ failed ? '关闭' : '取消' }}</button>
        <button v-if="failed" type="button" class="confirm-button card-actions-end" @click="emit('retry')">重新检查</button>
        <button v-else type="button" class="confirm-button card-actions-end" @click="emit('confirm')">立即更新</button>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.update-dialog { --dialog-width: 440px; }
header { display: flex; align-items: center; justify-content: space-between; }
.version-summary { display: flex; align-items: center; gap: 13px; margin-top: 18px; }
.version-summary strong { display: block; font-size: 15px; font-weight: 500; line-height: 24px; }
.version-summary small, .update-impact { color: var(--muted); font-size: 13px; line-height: 21px; }
.latest { color: var(--good); }
.failed { color: var(--danger); }
.release-notes { margin-top: 18px; padding-top: 15px; border-top: 1px solid var(--border-soft); }
.release-notes strong { font-weight: 600; }
ul { margin: 7px 0 0; padding-left: 19px; }
li { padding-left: 1px; line-height: 24px; }
li::marker { color: var(--muted); font-size: 11px; }
.update-impact { margin-top: 14px; text-wrap: balance; }
</style>
