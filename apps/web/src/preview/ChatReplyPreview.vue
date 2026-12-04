<script setup lang="ts">
import { nextTick, ref } from 'vue';
import { ChevronRight, FileText, MessageSquareText, Plus, Reply, Send, X } from '@lucide/vue';
import MarkdownText from '../components/MarkdownText.vue';
import SegmentedControl from '../components/SegmentedControl.vue';

interface PreviewMessage {
  id: string;
  author: string;
  time: string;
  text: string;
  file?: string;
  replyTo?: PreviewMessage;
}

const first: PreviewMessage = { id: 'meeting', author: '归芒', time: '20:18', text: '今晚几点集合？' };
const messages = ref<PreviewMessage[]>([
  first,
  { id: 'route', author: '归芒', time: '20:18', text: '我把路线放群里了。你们从北门进，到了桥边先等一下，等我和阿灿都到再一起过去。' },
  { id: 'file', author: '归芒', time: '20:18', text: '', file: '北门路线.pdf' },
  { id: 'time', author: '阿灿', time: '20:19', text: '九点，我先进语音。', replyTo: first },
]);
const widths = [{ id: 'standard', label: '常规宽度' }, { id: 'narrow', label: '窄窗' }] as const;
const width = ref<(typeof widths)[number]['id']>('standard');
const list = ref<HTMLElement>();
const input = ref<HTMLTextAreaElement>();
const draft = ref('');
const attachment = ref(false);
const replying = ref<PreviewMessage>();
const demoFile = '补给清单.txt';

const grouped = (index: number) => index > 0 && messages.value[index - 1]?.author === messages.value[index]?.author;
const snippet = (message: PreviewMessage) => message.text.replace(/\s+/g, ' ').trim() || `文件 · ${message.file}`;

function reply(message: PreviewMessage) {
  replying.value = message;
  input.value?.focus({ preventScroll: true });
}

async function submit() {
  const text = draft.value.trim();
  if (!text && !attachment.value) return;
  messages.value.push({
    id: crypto.randomUUID(), author: '你', time: '20:20', text,
    file: attachment.value ? demoFile : undefined, replyTo: replying.value,
  });
  draft.value = '';
  attachment.value = false;
  replying.value = undefined;
  await nextTick();
  if (list.value) list.value.scrollTop = list.value.scrollHeight;
  input.value?.focus({ preventScroll: true });
}

function composerKey(event: KeyboardEvent) {
  if (event.key === 'Escape' && replying.value) replying.value = undefined;
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  void submit();
}

function jumpTo(message: PreviewMessage) {
  const target = list.value?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(message.id)}"]`);
  if (!target) return;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  target.scrollIntoView({ block: 'nearest', behavior: reduced ? 'instant' : 'smooth' });
  target.focus({ preventScroll: true });
  if (!reduced) target.animate([{ backgroundColor: 'var(--panel-soft)' }, { backgroundColor: 'transparent' }], { duration: 900 });
}
</script>

<template>
  <section class="reply-preview preview-content" aria-label="群聊回复预览">
    <div class="reply-preview-heading">
      <div><h2>群聊回复</h2><p>指向一条消息，点右侧箭头。发出后点引用，跳回原消息。</p></div>
      <SegmentedControl v-model="width" :options="widths" label="预览宽度" />
    </div>
    <section class="reply-preview-window chat-panel" :class="{ 'is-narrow': width === 'narrow' }" aria-label="模拟群聊">
      <div class="chat-heading"><span class="chat-title"><MessageSquareText :size="15" /> 群聊</span></div>
      <div class="chat-timeline">
        <div ref="list" class="message-list">
          <article v-for="(message, index) in messages" :key="message.id" class="chat-message reply-preview-row"
            :class="{ 'is-grouped': grouped(index), 'is-text': !message.file }" :data-message-id="message.id" tabindex="-1">
            <span v-if="!grouped(index)" class="chat-message-avatar chat-message-initial">{{ message.author[0] }}</span>
            <span v-else class="chat-message-avatar-placeholder" aria-hidden="true" />
            <div class="chat-message-body">
              <div v-if="!grouped(index)" class="chat-message-meta"><strong>{{ message.author }}</strong><time>{{ message.time }}</time></div>
              <div class="chat-message-main">
                <button v-if="message.replyTo" type="button" class="reply-preview-quote reply-preview-link"
                  :aria-label="`跳到${message.replyTo.author}的原消息`" @click="jumpTo(message.replyTo)">
                  <strong>{{ message.replyTo.author }}</strong><span>{{ snippet(message.replyTo) }}</span><ChevronRight :size="12" />
                </button>
                <MarkdownText v-if="message.text" class="chat-message-content" :content="message.text" />
                <div v-if="message.file" class="chat-file-card">
                  <div class="chat-file-summary"><FileText :size="16" /><span class="chat-file-details"><strong>{{ message.file }}</strong></span></div>
                </div>
              </div>
            </div>
            <button type="button" class="reply-preview-action" :aria-label="`回复${message.author}的消息`" @click="reply(message)">
              <Reply :size="15" />
            </button>
          </article>
        </div>
      </div>
      <form class="composer-shell" @submit.prevent="submit">
        <div class="composer">
          <button type="button" aria-label="添加示例附件" @click="attachment = true"><Plus :size="16" /></button>
          <div class="composer-content">
            <div v-if="replying" class="reply-preview-quote reply-preview-draft">
              <strong>回复 {{ replying.author }}</strong><span>{{ snippet(replying) }}</span>
              <button type="button" class="reply-preview-dismiss" aria-label="取消回复" @click="replying = undefined"><X :size="14" /></button>
            </div>
            <div v-if="attachment" class="composer-attachments">
              <div class="composer-attachment"><FileText :size="14" /><span class="composer-attachment-name">{{ demoFile }}</span>
                <button type="button" aria-label="移除附件" @click="attachment = false"><X :size="14" /></button>
              </div>
            </div>
            <textarea ref="input" v-model="draft" aria-label="消息内容" placeholder="发送消息" spellcheck="false" @keydown="composerKey" />
          </div>
          <button type="submit" aria-label="发送消息" :disabled="!draft.trim() && !attachment"><Send :size="15" /></button>
        </div>
      </form>
    </section>
  </section>
</template>

<style scoped>
.reply-preview { gap: 16px; padding-bottom: 28px; }
.reply-preview-heading { display: flex; justify-content: space-between; align-items: flex-end; flex-wrap: wrap; gap: 10px; }
.reply-preview-heading h2 { margin: 0; font-size: 20px; }
.reply-preview-heading p { margin: 4px 0 0; color: var(--muted); }
.reply-preview-window { width: 100%; max-width: 800px; height: min(540px, 70dvh); min-height: 340px; border: 1px solid var(--border); border-radius: 8px; }
.reply-preview-window.is-narrow { max-width: 380px; }
.reply-preview-row { gap: 8px; border-radius: 4px; }
.reply-preview-row:focus { outline: none; }
.reply-preview-row:focus-visible { outline: 1px solid var(--border); }
.reply-preview-action, .reply-preview-dismiss { display: grid; place-items: center; flex: none; width: 24px; height: 24px; padding: 0; border: 0; border-radius: 4px; background: transparent; color: var(--subtle); cursor: pointer; }
.reply-preview-action { align-self: flex-end; opacity: 0; pointer-events: none; transition: opacity var(--motion-feedback-duration) ease, color var(--motion-feedback-duration) ease; }
.reply-preview-row:hover > .reply-preview-action, .reply-preview-action:focus-visible { opacity: 1; pointer-events: auto; }
.message-list:active .reply-preview-action:not(:hover) { opacity: 0; }
.reply-preview-action:is(:hover, :focus-visible), .reply-preview-dismiss:is(:hover, :focus-visible) { color: var(--text); }
.reply-preview-quote { display: flex; align-items: center; gap: 6px; min-width: 0; padding: 1px 6px; border: 0; border-inline-start: 2px solid var(--border); background: transparent; color: var(--muted); text-align: start; font-size: 12px; line-height: 18px; }
.reply-preview-quote strong { flex: none; font-weight: 600; color: var(--text); }
.reply-preview-quote > span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.reply-preview-link { max-width: 100%; margin-top: 4px; cursor: pointer; }
.reply-preview-link:hover { color: var(--text); }
.reply-preview-link svg { flex: none; }
.reply-preview-draft { margin-top: 6px; padding-inline-end: 0; }
.reply-preview .composer textarea { min-height: 42px; padding: 10px 0; border: 0; background: transparent; resize: none; font-family: SimHei, "Microsoft YaHei", sans-serif; font-size: var(--chat-font-size); line-height: calc(4 / 3); }
.reply-preview .composer > button:enabled { color: var(--muted); cursor: pointer; }
.reply-preview .composer > button:enabled:hover { color: var(--text); }
</style>
