<script setup lang="ts">
import AppProgress from './AppProgress.vue';
import { computed } from 'vue';
import { RotateCcw, X } from '@lucide/vue';
import { chatMediaFormat, formatAttachmentSize } from '../chat/chatMedia';
import ChatFileMedia from './ChatFileMedia.vue';
import ChatFileCard from './ChatFileCard.vue';
import ChatMediaProgress from './ChatMediaProgress.vue';
import type { ChatMessage } from '../chat/chatApi';
import type { Outgoing } from '../chat/useChatTransfers';
import { useLoadingHint } from './useLoadingHint';

const props = defineProps<{ groupId: string; message: ChatMessage; job?: Outgoing; inlineActions?: boolean }>();
defineEmits<{ retry: [job: Outgoing]; dismiss: [job: Outgoing] }>();
const kind = computed(() => props.message.type === 'IMAGE' ? 'image' : props.message.attachment && chatMediaFormat(props.message.attachment)?.kind);
const visual = computed(() => kind.value === 'video' || kind.value === 'image');
const uploadFailed = computed(() => props.message.attachment?.transferStatus === 'FAILED');
const sendingText = useLoadingHint(() => !props.message.attachment && Boolean(props.job && props.job.state !== 'failed'));
// 文件流读完时，桌面代理可能仍在上传；只有服务端响应才能确认发送完成。
const awaitingConfirmation = computed(() => props.job?.state === 'sending' && props.job.item
  && props.job.progress >= props.job.item.file.size);
const percent = computed(() => props.job?.state === 'sending' && props.job.item?.file.size && !awaitingConfirmation.value
  ? Math.floor(100 * props.job.progress / props.job.item.file.size) : undefined);
const statusText = computed(() => {
  if (!props.job) {
    if (uploadFailed.value) return '上传未完成';
    return props.message.type === 'IMAGE' ? '图片上传中…' : '文件上传中…';
  }
  if (props.job.unconfirmed && uploadFailed.value) return '上传未完成，请重试。';
  if (props.job.error) return props.job.error;
  if (awaitingConfirmation.value) return '正在完成发送…';
  if (percent.value !== undefined) return visual.value && props.job.item
    ? `${formatAttachmentSize(props.job.progress)} / ${formatAttachmentSize(props.job.item.file.size)}`
    : `正在上传 ${percent.value}%`;
  return '发送中…';
});
</script>

<template>
  <ChatFileCard v-if="message.attachment && !visual" :group-id="groupId" :attachment="message.attachment" pending>
    <template #status>
      <small :class="{ 'chat-file-error': job?.error && (!job.unconfirmed || uploadFailed) }"
        :role="job?.error ? 'alert' : 'status'">{{ statusText }}</small>
    </template>
    <template #actions>
      <template v-if="job?.state === 'failed'">
        <button type="button" aria-label="重试" title="重试上传" @click="$emit('retry', job)"><RotateCcw :size="15" /></button>
        <button type="button" aria-label="关闭" title="关闭" @click="$emit('dismiss', job)"><X :size="15" /></button>
      </template>
      <button v-else-if="job?.item?.kind === 'FILE'" type="button" aria-label="取消发送" title="取消发送" @click="job.controller.abort()"><X :size="15" /></button>
    </template>
    <AppProgress v-if="job ? job.state !== 'failed' : message.attachment.transferStatus !== 'FAILED'"
      :percent="percent" :label="awaitingConfirmation ? statusText : '文件上传进度'" />
  </ChatFileCard>
  <template v-else-if="visual && message.attachment">
    <ChatFileMedia class="chat-transfer-media" :class="{ 'chat-transfer-image': message.type === 'IMAGE' }"
      :group-id="groupId" :attachment="message.attachment" pending
      :local-preview="job?.item?.previewUrl" :preview-size="job?.item?.previewSize">
      <button v-if="job?.state === 'failed'" type="button" class="chat-inline-image chat-media-retry-overlay" aria-label="重试上传" @click="$emit('retry', job)">
        <span class="chat-media-play"><RotateCcw :size="20" /></span>
      </button>
      <ChatMediaProgress v-else-if="message.attachment?.transferStatus !== 'FAILED' || job"
        :percent="percent" :label="awaitingConfirmation ? statusText : '文件上传进度'" />
      <div v-if="job?.state !== 'failed'" class="chat-media-transfer-footer">
        <small :role="percent === undefined ? 'status' : undefined">{{ statusText }}</small>
        <button v-if="job?.item" type="button" aria-label="取消发送" title="取消发送" @click="job.controller.abort()"><X :size="17" /></button>
      </div>
    </ChatFileMedia>
  </template>
  <div v-if="job?.state === 'failed' && (visual || !message.attachment)" :class="inlineActions ? 'chat-send-actions' : 'chat-transfer-state'">
    <small v-if="!inlineActions" role="alert">{{ statusText }}</small>
    <button v-if="!visual" type="button" class="chat-retry" @click="$emit('retry', job)">重试</button>
    <button type="button" class="chat-retry" aria-label="关闭" @click="$emit('dismiss', job)"><X v-if="inlineActions" :size="12" /><template v-else>关闭</template></button>
  </div>
  <small v-else-if="sendingText" class="chat-send-pending" role="status">发送中</small>
</template>
