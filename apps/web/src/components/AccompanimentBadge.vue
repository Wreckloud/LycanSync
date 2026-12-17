<script setup lang="ts">
import { ref, watch } from 'vue';
import { Disc3 } from '@lucide/vue';

const props = defineProps<{ local: boolean; sharing?: string; icon?: string; open?: boolean; busy?: boolean }>();
const emit = defineEmits<{ activate: [event: MouseEvent] }>();
const iconFailed = ref(false);
watch(() => props.icon, () => { iconFailed.value = false; });
</script>

<template>
  <Transition name="badge-fade">
    <component :is="local ? 'button' : 'span'"
      class="audio-badge" :class="{ 'own-badge': local, 'is-sharing': sharing, 'is-open': local && open }"
      :disabled="local && busy || undefined" :type="local ? 'button' : undefined" :aria-expanded="local ? !!open : undefined"
      :aria-label="local && sharing ? '选择伴奏' : undefined"
      @keydown="$event.key !== 'Escape' && $event.stopPropagation()" @keyup.stop @click.stop="local && emit('activate', $event)">
      <span :key="sharing" class="audio-badge-content">
        <span class="record-icon" aria-hidden="true">
          <img v-if="icon && !iconFailed" class="source-icon" :src="icon" alt="" @error="iconFailed = true" />
          <Disc3 v-else :size="16" />
        </span>
        <span class="badge-status">{{ sharing ? '正在分享' : '播放伴奏' }}</span>
        <span v-if="local && sharing" class="badge-action">选择伴奏</span>
      </span>
    </component>
  </Transition>
</template>

<style scoped>
.audio-badge { position: absolute; top: 8px; left: 8px; z-index: 2; display: inline-flex; align-items: center; justify-content: center; min-height: 22px; padding: 0 4px; border: 0; border-radius: 5px; background: #10161deb; color: var(--text); font: inherit; font-size: 12px; line-height: 16px; white-space: nowrap; }
.audio-badge.is-sharing { background: #10161dc7; }
.audio-badge-content { display: inline-flex; align-items: center; gap: 5px; animation: group-content-reveal var(--motion-surface-duration) var(--motion-ease); }
.record-icon { display: flex; width: 16px; height: 16px; border-radius: 50%; overflow: hidden; }
.record-icon > svg { color: var(--muted); }
.badge-action, .own-badge.is-sharing:is(:hover, :focus-visible) .badge-status { display: none; }
.own-badge.is-sharing:is(:hover, :focus-visible) .badge-action { display: inline; }
.badge-fade-enter-active, .badge-fade-leave-active { transition: opacity var(--motion-surface-duration) var(--motion-ease); }
.badge-fade-enter-from, .badge-fade-leave-to { opacity: 0; }
.own-badge { cursor: pointer; opacity: 0; pointer-events: none; transition: opacity var(--motion-surface-duration) var(--motion-ease); }
.participant-card:hover .own-badge, .participant-card:has(:focus-visible) .own-badge, .own-badge.is-sharing, .own-badge.is-open { opacity: 1; pointer-events: auto; }
.source-icon { width: 16px; height: 16px; object-fit: contain; flex: none; }
@media (hover: none), (pointer: coarse) { .own-badge { opacity: 1; pointer-events: auto; } }
@media (prefers-reduced-motion: reduce) { .own-badge { transition: none; } }
</style>
