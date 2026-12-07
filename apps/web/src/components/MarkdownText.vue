<script setup lang="ts">
import { computed } from 'vue';
import { markdownHttpUrl, renderMarkdown } from '../text/markdown';
import type { MarkdownDocument } from '../text/markdown';

const props = defineProps<{ content: string | MarkdownDocument }>();
const emit = defineEmits<{ linkError: [] }>();
const rendered = computed(() => typeof props.content === 'string'
  ? renderMarkdown(props.content)
  : { html: props.content.html, plain: false });

function openLink(event: MouseEvent) {
  const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
  if (!link) return;
  event.preventDefault();
  const url = markdownHttpUrl(link.getAttribute('href') ?? '');
  if (!url) return;
  if (window.lycanDesktop) {
    void window.lycanDesktop.openExternal(url).catch(() => emit('linkError'));
  } else {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}
</script>

<template>
  <component :is="rendered.plain ? 'p' : 'div'" class="markdown-text" :class="{ 'is-plain': rendered.plain }"
    v-html="rendered.html" @click="openLink" />
</template>

<style scoped>
.markdown-text { overflow-wrap: anywhere; }
.markdown-text :deep(a) { text-decoration: underline; text-underline-offset: 2px; }
.markdown-text :deep(:is(p, ul, ol, pre, blockquote)) { margin: 0; }
.markdown-text :deep(:is(p, ul, ol, pre, blockquote) + :is(p, ul, ol, pre, blockquote)) { margin-top: .45em; }
.markdown-text :deep(:is(ul, ol)) { padding-inline-start: 1.5em; }
.markdown-text :deep(blockquote) { padding-inline-start: 10px; border-inline-start: 2px solid var(--border); color: var(--muted); }
.markdown-text :deep(code) { padding: 1px 4px; border-radius: 3px; background: var(--panel-raised); }
.markdown-text :deep(pre) { padding: 8px 10px; border-radius: 5px; background: var(--panel-raised); white-space: pre-wrap; }
.markdown-text :deep(pre code) { padding: 0; }
.chat-message-content :deep(:is(h1, h2, h3, h4, h5, h6)) { margin: 0; font-size: 1em; font-weight: 700; line-height: 1.3; }
.chat-message-content :deep(h1) { font-size: 1.2em; }
.chat-message-content :deep(h2) { font-size: 1.12em; }
.chat-message-content :deep(h3) { font-size: 1.06em; }
.chat-message-content :deep(:is(h1, h2, h3, h4, h5, h6) + *),
.chat-message-content :deep(* + :is(h1, h2, h3, h4, h5, h6)) { margin-block-start: .25em; }
</style>
