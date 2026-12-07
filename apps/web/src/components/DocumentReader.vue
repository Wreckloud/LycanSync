<script setup lang="ts">
import { computed, onMounted, ref, useId, watch } from 'vue';
import { ArrowLeft, PanelRightClose, PanelRightOpen } from '@lucide/vue';
import { renderMarkdownDocument } from '../text/markdown';
import InlineFeedback from './InlineFeedback.vue';
import MarkdownText from './MarkdownText.vue';

const props = defineProps<{ content: string; backLabel: string }>();
const emit = defineEmits<{ back: [] }>();
const viewport = ref<HTMLElement | null>(null);
const outlineList = ref<HTMLElement | null>(null);
const outlineId = useId();
const outlineOpen = ref(true);
const document = computed(() => renderMarkdownDocument(props.content));
const activeId = ref('');
const linkError = ref('');
const headingOffset = 24;
let headings: HTMLElement[] = [];
let jumpScrollTop: number | undefined;

function refreshHeadings() {
  const view = viewport.value;
  if (!view) return;
  view.scrollTop = 0;
  linkError.value = '';
  jumpScrollTop = undefined;
  headings = Array.from(view.querySelectorAll<HTMLElement>('.markdown-text :is(h2, h3)[id]'));
  activeId.value = headings[0]?.id ?? '';
}

function syncOutline() {
  const view = viewport.value;
  if (!view || !headings.length || view.scrollTop === jumpScrollTop) return;
  jumpScrollTop = undefined;
  if (view.scrollTop > 0 && view.scrollTop + view.clientHeight >= view.scrollHeight - 2) {
    activeId.value = headings.at(-1)!.id;
    return;
  }
  const cutoff = view.getBoundingClientRect().top + headingOffset + 2;
  let current = headings[0];
  for (const heading of headings) {
    if (heading.getBoundingClientRect().top > cutoff) break;
    current = heading;
  }
  activeId.value = current.id;
}

function jumpToHeading(id: string) {
  const heading = headings.find(item => item.id === id);
  const view = viewport.value;
  if (!heading || !view) return;
  view.scrollTop += heading.getBoundingClientRect().top - view.getBoundingClientRect().top - headingOffset;
  // 相邻章节靠近文末时可能共用同一个滚动位置，保留用户选中的标题，直到再次滚动。
  jumpScrollTop = view.scrollTop;
  activeId.value = id;
  heading.focus({ preventScroll: true });
}

onMounted(() => {
  refreshHeadings();
  const view = viewport.value;
  (view?.querySelector<HTMLElement>('.markdown-text h1') ?? view)?.focus({ preventScroll: true });
});
watch(document, refreshHeadings, { flush: 'post' });
watch(activeId, () => {
  const list = outlineList.value;
  const selected = list?.querySelector<HTMLElement>('[aria-current="location"]');
  if (!list || !selected || !list.clientHeight) return;
  const item = selected.getBoundingClientRect();
  const bounds = list.getBoundingClientRect();
  if (item.top < bounds.top) list.scrollTop += item.top - bounds.top;
  else if (item.bottom > bounds.bottom) list.scrollTop += item.bottom - bounds.bottom;
}, { flush: 'post' });
</script>

<template>
  <section class="document-reader" :class="{ 'has-outline': document.headings.length, 'outline-closed': !outlineOpen }" aria-label="文档阅读">
    <header class="document-toolbar">
      <div class="document-width">
        <button type="button" class="document-back" @click="emit('back')">
          <ArrowLeft :size="16" aria-hidden="true" />{{ backLabel }}
        </button>
        <button v-if="document.headings.length" type="button" class="outline-toggle"
          :aria-label="outlineOpen ? '收起目录' : '展开目录'" :title="outlineOpen ? '收起目录' : '展开目录'"
          :aria-expanded="outlineOpen" :aria-controls="outlineId" @click="outlineOpen = !outlineOpen">
          <component :is="outlineOpen ? PanelRightClose : PanelRightOpen" :size="16" aria-hidden="true" />
        </button>
      </div>
    </header>
    <nav v-if="document.headings.length" :id="outlineId" class="document-outline" aria-label="本页目录" :inert="!outlineOpen">
      <p class="document-outline-title">本页目录</p>
      <ul ref="outlineList" class="document-outline-list">
        <li v-for="item in document.headings" :key="item.id">
          <a :href="`#${encodeURIComponent(item.id)}`" :class="{ 'is-subheading': item.level === 3 }"
            :aria-current="activeId === item.id ? 'location' : undefined" @click.prevent="jumpToHeading(item.id)">
            {{ item.title }}
          </a>
        </li>
      </ul>
    </nav>
    <div ref="viewport" class="document-scroll" tabindex="-1" @scroll.passive="syncOutline">
      <article class="document-width">
        <MarkdownText :content="document" @link-error="linkError = '无法打开默认浏览器。'" />
        <InlineFeedback :message="linkError" />
      </article>
    </div>
  </section>
</template>

<style scoped>
.document-reader {
  display: grid;
  grid-template: 'toolbar' auto 'body' minmax(0, 1fr) / minmax(0, 1fr);
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--panel);
}
.document-reader.has-outline {
  grid-template: 'toolbar outline' auto 'body outline' minmax(0, 1fr) / minmax(0, 1fr) var(--member-panel-width);
  transition: grid-template-columns var(--motion-layout-duration) var(--motion-ease);
}
.document-reader.has-outline.outline-closed { grid-template-columns: minmax(0, 1fr) 0px; }
.document-width { width: 100%; max-width: 700px; margin-inline: auto; }
.document-toolbar { grid-area: toolbar; padding: 12px 24px; border-bottom: 1px solid var(--border-soft); }
.document-toolbar .document-width { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.document-back { display: inline-flex; align-items: center; gap: 6px; min-height: 32px; padding: 0; border: 0; background: transparent; color: var(--muted); }
.document-back:is(:hover, :focus-visible) { color: var(--text); }
.outline-toggle { display: grid; place-items: center; width: 32px; height: 32px; padding: 0; border: 0; background: transparent; color: var(--muted); }
.outline-toggle:is(:hover, :focus-visible) { color: var(--text); background: var(--panel-raised); }
.document-scroll { grid-area: body; min-width: 0; overflow: auto; scrollbar-gutter: stable both-edges; padding: 28px 24px 48px; }
.document-scroll:focus { outline: none; }
.document-scroll :deep(.markdown-text) { font-size: 16px; line-height: 28px; user-select: text; }
.document-scroll :deep(h1) { margin: 0 0 24px; font-size: 30px; line-height: 1.25; }
.document-scroll :deep(h2) { margin: 32px 0 12px; font-size: 22px; line-height: 1.4; }
.document-scroll :deep(h3) { margin: 24px 0 8px; font-size: 18px; line-height: 1.5; }
.document-scroll :deep(h1:focus:not(:focus-visible)) { outline: none; }
.document-scroll :deep(.markdown-text > :is(p, ul, ol, pre, blockquote, table)) { margin-block: 0 16px; }
.document-scroll :deep(li + li) { margin-top: 4px; }
.document-scroll :deep(pre) { overflow-x: auto; white-space: pre; }
.document-scroll :deep(table) { display: block; max-width: 100%; overflow: auto; border-collapse: collapse; }
.document-scroll :deep(:is(th, td)) { padding: 6px 12px; border: 1px solid var(--border); text-align: start; }
.document-scroll :deep(th) { background: var(--panel-raised); }
.document-outline {
  grid-area: outline;
  display: flex;
  flex-direction: column;
  width: var(--member-panel-width);
  justify-self: start;
  min-height: 0;
  padding: 28px 16px 12px;
  border-inline-start: 1px solid var(--border);
  background: var(--panel-sidebar);
  transition: visibility 0s;
}
.outline-closed .document-outline { visibility: hidden; transition-delay: var(--motion-layout-duration); }
.document-outline-title { margin: 0 0 10px 10px; font-weight: 600; }
.document-outline-list { margin: 0; padding: 0; overflow: auto; list-style: none; }
.document-outline-list a {
  display: block;
  padding: 5px 8px;
  border-inline-start: 2px solid transparent;
  color: var(--muted);
  text-decoration: none;
  overflow-wrap: anywhere;
}
.document-outline-list a.is-subheading { padding-inline-start: 22px; }
.document-outline-list a:is(:hover, :focus-visible) { color: var(--text); }
.document-outline-list a[aria-current] { border-inline-start-color: var(--link); color: var(--link-hover); }

@media (max-width: 760px) {
  .document-reader.has-outline, .document-reader.has-outline.outline-closed {
    grid-template: 'toolbar' auto 'body' minmax(0, 1fr) / minmax(0, 1fr);
    transition: none;
  }
  .document-toolbar { padding: 8px 16px; overflow: hidden; scrollbar-gutter: stable both-edges; }
  .document-scroll { padding: 20px 16px 24px; }
  .document-scroll :deep(h1) { font-size: 26px; }
  .document-outline, .outline-toggle { display: none; }
}
@media (prefers-reduced-motion: reduce) {
  .document-reader.has-outline { transition: none; }
  .outline-closed .document-outline { transition-delay: 0s; }
}
</style>
