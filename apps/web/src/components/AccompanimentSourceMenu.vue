<script setup lang="ts">
import { computed, nextTick, onMounted, onScopeDispose, ref, useId } from 'vue';
import { autoUpdate, computePosition, flip, offset, shift, size } from '@floating-ui/dom';
import { ChevronRight, CircleStop } from '@lucide/vue';
import ExpandSection from './ExpandSection.vue';

interface Source { id: string; name: string; icon?: string; common?: boolean }
const props = defineProps<{ anchor?: HTMLElement; sources: Source[]; error: string; busy?: boolean; sharing?: boolean }>();
const emit = defineEmits<{ choose: [id: string]; close: [restoreFocus: boolean]; stop: [] }>();
const frequent = computed(() => props.sources.filter(source => source.common));
const other = computed(() => props.sources.filter(source => !source.common).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')));
const root = ref<HTMLElement>();
const moreButton = ref<HTMLButtonElement>();
const moreId = useId();
const expanded = ref(false);
let stopPositioning: (() => void) | undefined;
let ownerDocument: Document | undefined;
let calculation = 0;

async function toggleMore(event: MouseEvent) {
  expanded.value = !expanded.value;
  if (!expanded.value || event.detail !== 0) return;
  await nextTick();
  if (expanded.value) root.value?.querySelector<HTMLElement>('.other-sources button:not(:disabled)')?.focus();
}

function escape(event: KeyboardEvent) {
  if (!expanded.value && !props.anchor) return;
  event.stopPropagation();
  event.preventDefault();
  if (expanded.value) { expanded.value = false; moreButton.value?.focus({ preventScroll: true }); }
  else emit('close', true);
}

function dismissOutside(event: Event) {
  const path = event.composedPath();
  if (props.anchor && root.value && !path.includes(props.anchor) && !path.includes(root.value)) emit('close', false);
}

onMounted(() => {
  const anchor = props.anchor;
  if (!anchor) return;
  const element = root.value!;
  ownerDocument = element.ownerDocument;
  const card = anchor.closest<HTMLElement>('.participant-card') ?? anchor;
  let placed = false;
  stopPositioning = autoUpdate(card, element, async () => {
    const request = ++calculation;
    const { x, y } = await computePosition(card, element, {
      strategy: 'fixed', placement: 'bottom-start', middleware: [
        offset(6), flip({ padding: 8 }), shift({ padding: 8 }),
        size({ padding: 8, apply({ rects, availableWidth, availableHeight }) {
          element.style.width = Math.min(rects.reference.width, availableWidth) + 'px';
          element.style.setProperty('--call-menu-max-height', `min(420px, ${Math.max(0, availableHeight)}px)`);
        } }),
      ],
    });
    if (request !== calculation) return;
    Object.assign(element.style, { left: x + 'px', top: y + 'px', visibility: 'visible' });
    if (!placed) { placed = true; element.focus({ preventScroll: true }); }
  });
  ownerDocument.addEventListener('pointerdown', dismissOutside, true);
  ownerDocument.addEventListener('focusin', dismissOutside);
});
onScopeDispose(() => {
  calculation++;
  stopPositioning?.();
  ownerDocument?.removeEventListener('pointerdown', dismissOutside, true);
  ownerDocument?.removeEventListener('focusin', dismissOutside);
});
</script>

<template>
  <section ref="root" class="source-menu" :class="{ 'call-control-menu is-floating': anchor }"
    aria-label="伴奏来源" :tabindex="anchor ? -1 : undefined" @keydown.esc="escape">
    <header v-if="anchor">伴奏来源</header>
    <div class="source-list">
      <button v-for="source in frequent" :key="source.id" type="button" class="call-menu-action source-row" :disabled="busy" @click="emit('choose', source.id)">
        <img v-if="source.icon" :src="source.icon" width="16" height="16" alt="" />
        <span :title="source.name">{{ source.name }}</span>
      </button>
      <p v-if="!frequent.length && !busy && !error">当前没有打开的常用音源。</p>
    </div>
    <ExpandSection :open="expanded" :id="moreId">
      <div class="source-list other-sources">
        <button v-for="source in other" :key="source.id" type="button" class="call-menu-action source-row" :disabled="busy" @click="emit('choose', source.id)">
          <img v-if="source.icon" :src="source.icon" width="16" height="16" alt="" />
          <span :title="source.name">{{ source.name }}</span>
        </button>
        <p v-if="!other.length && !busy && !error">没有其他可选应用。新窗口打开后会自动显示。</p>
      </div>
    </ExpandSection>
    <button ref="moreButton" type="button" class="disclosure-trigger" :aria-expanded="expanded" :aria-controls="moreId" @click="toggleMore">
      <ChevronRight :size="12" aria-hidden="true" class="disclosure-arrow" :class="{ 'is-open': expanded }" />
      {{ expanded ? '收起更多音源' : '更多音源' }}
    </button>
    <p v-if="error" role="alert">{{ error }}</p>
    <button v-if="sharing" type="button" class="call-menu-action is-danger" :disabled="busy" @click="emit('stop')">
      <CircleStop :size="15" aria-hidden="true" />结束伴奏
    </button>
  </section>
</template>

<style scoped src="../styles/callMenu.css"></style>
<style scoped>
.source-menu { display: grid; grid-template-columns: minmax(0, 1fr); }
.source-menu.is-floating { position: fixed; z-index: 30; width: min(224px, calc(100vw - 16px)); visibility: hidden; gap: 6px; --call-menu-max-height: min(420px, calc(100dvh - 16px)); }
.source-row span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.source-list p { color: var(--muted); font-size: 11px; }
.source-list p, [role="alert"] { margin: 0; }
[role="alert"] { color: var(--danger); }
</style>
