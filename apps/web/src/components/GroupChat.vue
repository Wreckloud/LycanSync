<script setup lang="ts">
import '../chat/chat.css';
import { computed, inject, nextTick, onMounted, onScopeDispose, reactive, ref, watch } from 'vue';
import { useChatScroll } from '../chat/useChatScroll';
import { ownMessagesRight } from '../settings/chatLayoutPreference';
import type { UnreadSnapshot } from '../chat/useChatActivity';
import { useComposerHeight } from '../chat/useComposerHeight';
import { useGroupMessages } from '../chat/useGroupMessages';
import { ACCOUNT_CACHE } from '../cache/localCache';
import { useLoadingHint } from './useLoadingHint';
import { ArrowDown, ChevronRight, LoaderCircle, MessageSquareText, Plus, Send, Trash2, X } from '@lucide/vue';
import defaultAvatar from '../../../../services/api/src/main/resources/account/default.png';
import { ApiRequestError, type AuthUser } from '../auth/authApi';
import { chatReeditRequest, copyChatVideo, deleteChatMessage, fetchAttachment, fetchFilePreview, fetchReeditThumbnail, isChatSystemNotice, uploadLimits, type ChatAttachment, type ChatMessage, type ChatReeditDraft, type ChatReply } from '../chat/chatApi';
import { CHAT_REEDITS } from '../chat/chatReedits';
import { CHAT_TRANSFERS, type DraftAttachment } from '../chat/useChatTransfers';
import { chatImageClipboardPng, chatUploadImageThumbnail, compressChatImage } from '../chat/messageImage';
import { formatFullMessageTime, formatMessageDateDivider, formatMessageTime, localDateKey } from '../chat/messageTime';
import type { GroupMember, GroupSummary } from '../group/groupApi';
import ChatTransferStatus from './ChatTransferStatus.vue';
import ChatImage from './ChatImage.vue';
import ChatStickerPicker from './ChatStickerPicker.vue';
import HorizontalScroll from './HorizontalScroll.vue';
import ChatCopyButton from './ChatCopyButton.vue';
import ChatReplyIcon from './ChatReplyIcon.vue';
import ProfilePopover from './ProfilePopover.vue';
import { findGroupMemberProfile, type GroupMemberProfile } from '../group/groupApi';
import ChatFileMedia from './ChatFileMedia.vue';
import ChatMediaViewer from './ChatMediaViewer.vue';
import RecordingThumbnail from './settings/RecordingThumbnail.vue';
import { chatMediaFormat, formatAttachmentSize, isEmptyChatImage } from '../chat/chatMedia';
import DialogTransition from './DialogTransition.vue';
import InlineFeedback from './InlineFeedback.vue';
import { keepDialogFocus } from './dialogFocus';
import { useBackdropDismiss } from './useBackdropDismiss';
import MarkdownText from './MarkdownText.vue';

type PendingAttachment = DraftAttachment & {
  preparing: boolean;
  stickerName?: string;
  originalFile?: File; optimizedImage?: File; sendOriginal?: boolean; originalLimit?: number;
  imageRequest?: AbortController;
  originalSizeError?: string;
};
type LoadingSticker = {
  id: string; stickerName: string; previewUrl: string; imageRequest: AbortController; preparing: true; file?: never;
};
type ComposerAttachment = PendingAttachment | LoadingSticker;
const props = defineProps<{ group: GroupSummary; members: GroupMember[]; user: AuthUser;
  syncError?: string; syncRetrying?: boolean; recordingAttachment?: RecordingLibraryEntry; switchingGroup?: boolean;
  readState?: UnreadSnapshot; reading?: boolean }>();
const emit = defineEmits<{ initialLoad: [groupId: string]; groupAccessLost: [groupId: string]; retrySync: []; recordingConsumed: [] }>();
const pendingPreview = ref<PendingAttachment | null>(null);
const cache = inject(ACCOUNT_CACHE, null);
const viewedMedia = ref<ChatMessage | null>(null);
const viewedMediaBlob = ref<Blob>();
const previewIsThumbnail = ref(false);
const videoPercent = ref<number | null>(null);
function closeMedia() {
  viewedMedia.value = null;
  viewedMediaBlob.value = undefined;
  videoPercent.value = null;
}
function previewMedia(message: ChatMessage, blob?: Blob, thumbnail = false) {
  if (videoPercent.value !== null && viewedMedia.value?.id === message.id) { closeMedia(); return; }
  viewedMediaBlob.value = blob;
  previewIsThumbnail.value = thumbnail;
  viewedMedia.value = message;
  videoPercent.value = message.attachment && chatMediaFormat(message.attachment)?.kind === 'video' ? 0 : null;
}
const historicalSender = ref<ChatMessage | null>(null);
const historicalAnchor = ref<HTMLElement | null>(null);
const historicalProfile = ref<GroupMemberProfile | null>(null);
const historicalError = ref('');
const historicalLoading = ref(false);
let historicalRequest: AbortController | undefined;
function closeHistoricalProfile() {
  historicalRequest?.abort(); historicalAnchor.value = null;
}
async function showHistoricalProfile(message: ChatMessage, anchor: HTMLElement) {
  closeHistoricalProfile();
  historicalSender.value = message; historicalAnchor.value = anchor;
  historicalProfile.value = null; historicalError.value = ''; historicalLoading.value = true;
  const request = historicalRequest = new AbortController();
  try {
    const profile = await findGroupMemberProfile(props.group.id, message.senderUserId, request.signal);
    if (!request.signal.aborted) historicalProfile.value = profile;
  } catch (reason) {
    if (!request.signal.aborted) historicalError.value = reason instanceof Error ? reason.message : '无法读取历史资料';
  } finally { if (!request.signal.aborted) historicalLoading.value = false; }
}
const text = ref('');
const replying = ref<ChatReply>();
const replyNotice = ref('');
const findingReply = ref(false);
const pendingAttachments = ref<ComposerAttachment[]>([]);
// 只把预览合为一行，发送顺序和回复目标仍由原附件列表决定。
const attachmentRows = computed(() => {
  const rows: { key: string; items: ComposerAttachment[] }[] = [];
  const stickers: ComposerAttachment[] = [];
  for (const item of pendingAttachments.value) {
    if (item.stickerName) {
      if (!stickers.length) rows.push({ key: 'stickers', items: stickers });
      stickers.push(item);
    } else {
      rows.push({ key: item.id, items: [item] });
    }
  }
  return rows;
});
const transfers = inject(CHAT_TRANSFERS)!;
const reedits = inject(CHAT_REEDITS, null);
const reeditBusy = ref(false);
const reeditError = ref('');
const reeditThumbnail = ref('');
let reeditThumbnailRequest: AbortController | undefined;
const editingDeleted = ref<{ hadDraft: boolean; id: string; key: string; resendId: string; expiresAt: number; attachment: ChatAttachment | null; fileLabel: string }>();
let parkedDraft: { content: string; reply: ChatReply | undefined; attachments: ComposerAttachment[] } | undefined;
const selection = new AbortController();
const preparing = computed(() => pendingAttachments.value.some(item => item.preparing));
const messageActionError = ref('');
let attachmentCopy: AbortController | undefined;
let copyingMessageId: string | undefined;
const deleteTarget = ref<string>();
const deleteError = ref('');
const deleting = ref(false);
const deleteCancel = ref<HTMLButtonElement | null>(null);
let deleteRequest: AbortController | undefined;
let deleteKey: string | undefined;
let deleteOriginal: ChatMessage | undefined;
const deleteBackdropEvents = useBackdropDismiss(closeDelete);

function attachmentCopyTarget(message: ChatMessage) {
  if (message.type === 'TEXT' || !message.attachment) return;
  const kind = message.type === 'IMAGE' ? 'image' : chatMediaFormat(message.attachment)?.kind;
  if (kind === 'image') return '图片';
  if (kind === 'video' && window.lycanDesktop?.copyChatVideo) return '视频文件';
}

// 传输中还不能操作，按完成后可用的按钮数占位，避免回执改变正文宽度。
function pendingActionCount(message: ChatMessage, canEdit = false) {
  if (!message.attachment?.transferStatus && !transfers.outgoing.has(message.id)) return;
  const own = message.senderUserId === props.user.id && !props.group.suspendedAt;
  const copy = message.type === 'TEXT' ? !!message.content : !!attachmentCopyTarget(message);
  return Number(copy) + Number(replySupported.value) + Number(own && deletionSupported.value) + Number(own && canEdit);
}

function beginCopy() {
  messageActionError.value = '';
  attachmentCopy?.abort();
}

async function writeAttachment(message: ChatMessage, lifetime: AbortSignal) {
  const attachment = message.attachment!;
  const controller = attachmentCopy = new AbortController();
  copyingMessageId = message.id;
  const signal = AbortSignal.any([lifetime, controller.signal]);
  try {
    if (attachmentCopyTarget(message) === '视频文件') {
      await copyChatVideo(props.group.id, attachment, signal);
      return;
    }
    const groupId = props.group.id;
    const imageMessage = message.type === 'IMAGE';
    const format = chatMediaFormat(attachment);
    const originalKey = imageMessage ? attachment.id : `file:${attachment.id}`;
    const original = async () => {
      try {
        const blob = await cache?.read<Blob>('image', groupId, originalKey)
          ?? await (imageMessage ? fetchAttachment : fetchFilePreview)(groupId, attachment.id, signal);
        return await chatImageClipboardPng(imageMessage ? blob : blob.slice(0, blob.size, format?.contentType), signal);
      } catch (error) {
        signal.throwIfAborted();
        throw new Error('原图无法复制，请试着下载图片。', { cause: error });
      }
    };
    try {
      if (window.lycanDesktop?.copyChatImage) {
        const png = await (await original()).arrayBuffer();
        signal.throwIfAborted();
        await window.lycanDesktop.copyChatImage(png);
      } else await navigator.clipboard.write([new ClipboardItem({ 'image/png': original() })]);
    } catch (error) {
      signal.throwIfAborted();
      throw new Error('复制图片失败，请重试或下载原图。', { cause: error });
    }
  } finally {
    if (attachmentCopy === controller) {
      attachmentCopy = undefined;
      copyingMessageId = undefined;
    }
  }
}
const attachmentErrors = ref<string[]>([]);
let attachmentErrorTimer: ReturnType<typeof setTimeout> | undefined;
const calendarNow = ref(new Date());
const fileInput = ref<HTMLInputElement | null>(null);
const messageInput = ref<HTMLTextAreaElement | null>(null);
const composerViewport = ref<HTMLElement | null>(null);
const composerContent = ref<HTMLElement | null>(null);
const resizeMessageInput = useComposerHeight(messageInput, composerViewport, composerContent);
const MESSAGE_GROUP_MAX_GAP_MS = 5 * 60_000;
let calendarTimer: ReturnType<typeof setTimeout> | null = null;
let disposed = false;

const members = computed(() => new Map(props.members.map((member) => [member.userId, member])));
const scroll = useChatScroll(() => { void loadOlder(); }, {
  getSnapshot: () => props.readState,
  canRead: (): boolean => !!props.reading && synchronized.value && document.hasFocus()
    && document.visibilityState === 'visible' && !viewedMedia.value && !deleteTarget.value && !pendingPreview.value,
  locate: locateUnread,
});
const { showMessageJump, messageJumpLabel, jumpToMessages, onScroll, onScrollEnd, onWheel, cancelScrollFollow } = scroll;
const synchronization = useGroupMessages({ getGroupId: () => props.group.id, getUserId: () => props.user.id, cache, scroll,
  onInitialLoad: groupId => emit('initialLoad', groupId), onGroupAccessLost: groupId => emit('groupAccessLost', groupId) });
const { messages: confirmed, initialLoaded, synchronized, pollError, historyError, refreshing, loadingOlder, hasMore, replySupported,
  deletionSupported, reeditSupported, applyDeletions, isDeleted, redactDeleted, appendMessages, loadOlder, retryRefresh } = synchronization;
watch([() => props.readState, () => props.reading, synchronized, confirmed, viewedMedia, deleteTarget, pendingPreview], () => {
  if (props.readState) scroll.updateReadMessages();
}, { flush: 'post' });

async function locateUnread(id: string) {
  replyNotice.value = '';
  // 每次最多翻三页，避免多年未上线的账号一次渲染全部历史。
  for (let page = 0; page < 3 && !disposed && hasMore.value && !loadingOlder.value; page++) {
    if (props.readState?.unreadMessageIds[0] !== id || confirmed.value.some(message => message.id === id)) return;
    await loadOlder();
    if (historyError.value) { replyNotice.value = historyError.value; return; }
  }
  if (!disposed && hasMore.value && !confirmed.value.some(message => message.id === id)) {
    replyNotice.value = '首条未读还在更早的记录中，再点一次继续查找。';
  }
}
const messages = computed(() => {
  if (!transfers.outgoing.size) return confirmed.value;
  const ids = new Set(confirmed.value.map(message => message.id));
  return [...confirmed.value, ...Array.from(transfers.outgoing.values())
    .filter(job => job.groupId === props.group.id && !ids.has(job.message.id)).map(job => job.message)];
});
function receiveSent(groupId: string, message: ChatMessage) {
  if (groupId !== props.group.id) return;
  if (isDeleted(message.id) && !message.deleted) return;
  if (message.deleted) applyDeletions([message.id]);
  message = redactDeleted(message);
  const job = transfers.outgoing.get(message.id);
  // 登记或重试可能只返回之前的回执，本地文件不一定是服务器保存的原图。
  const item = job?.state === 'sending' && !job.retried ? job.item : undefined;
  if (item && 'type' in item.file && message.attachment && !message.attachment.transferStatus
      && (message.type === 'IMAGE' || chatMediaFormat(message.attachment)?.kind === 'image') && item.file.size <= 8 * 1024 * 1024) {
    const key = message.type === 'IMAGE' ? message.attachment.id : 'file:' + message.attachment.id;
    void cache?.write('image', groupId, item.file, key);
  }
  const index = confirmed.value.findIndex(previous => previous.id === message.id);
  if (index >= 0) confirmed.value[index] = message;
  else appendMessages([message], true);
}
transfers.listeners.add(receiveSent);
watch(confirmed, snapshot => {
  if (!transfers.outgoing.size) return;
  for (const message of snapshot) {
    const job = transfers.outgoing.get(message.id);
    if (job?.groupId === props.group.id && !message.attachment?.transferStatus && message.senderUserId === props.user.id) {
      transfers.acknowledge(job);
    }
  }
});

watch(confirmed, () => {
  if (viewedMedia.value && isDeleted(viewedMedia.value.id)) closeMedia();
  if (copyingMessageId && isDeleted(copyingMessageId)) attachmentCopy?.abort();
  if (replying.value && isDeleted(replying.value.id)) {
    replying.value = undefined;
    replyNotice.value = '原消息已删除。';
  }
  if (deleteTarget.value && isDeleted(deleteTarget.value)) closeDelete();
});

function openDelete(message: ChatMessage) {
  deleteError.value = '';
  deleteTarget.value = message.id;
  deleteKey = reeditSupported.value && reedits ? crypto.randomUUID() : undefined;
  deleteOriginal = deleteKey ? message : undefined;
  void nextTick(() => deleteCancel.value?.focus());
}

function closeDelete() {
  if (!deleting.value) {
    deleteTarget.value = undefined;
    deleteOriginal = undefined;
  }
}

async function confirmDelete() {
  const id = deleteTarget.value;
  if (!id || deleting.value || props.group.suspendedAt) return;
  const request = deleteRequest = new AbortController();
  deleting.value = true;
  deleteError.value = '';
  try {
    const original = deleteOriginal;
    const key = deleteKey;
    if (key && original) {
      const result = await chatReeditRequest<{ expiresAt: string | null }>(props.group.id, id, 'delete', { key }, request.signal);
      if (!request.signal.aborted && result.expiresAt) reedits?.add(id, { key, content: original.content,
        replyTo: original.replyTo, expiresAt: Date.parse(result.expiresAt) });
    } else await deleteChatMessage(props.group.id, id, request.signal);
    if (request.signal.aborted) return;
    applyDeletions([id]);
    deleteTarget.value = undefined;
    deleteOriginal = undefined;
  } catch (reason) {
    if (!request.signal.aborted) deleteError.value = reason instanceof Error ? reason.message : '删除失败，请重试。';
  } finally {
    deleting.value = false;
    deleteRequest = undefined;
  }
}

async function requestReedit(id: string) {
  if (reeditBusy.value || editingDeleted.value || props.group.suspendedAt) return;
  if (preparing.value) { messageActionError.value = '附件准备完成后即可重新编辑。'; return; }
  const entry = reedits?.entries.get(id);
  if (!entry || Date.now() >= entry.expiresAt) return;
  reeditBusy.value = true;
  messageActionError.value = '';
  try {
    const restored = await chatReeditRequest<ChatReeditDraft>(props.group.id, id, 'claim',
      { key: entry.key, replyToMessageId: entry.replyTo?.id }, selection.signal);
    if (disposed) return;
    const hadDraft = Boolean(text.value || replying.value || pendingAttachments.value.length);
    parkedDraft = { content: text.value, reply: replying.value, attachments: pendingAttachments.value };
    pendingPreview.value = null;
    pendingAttachments.value = [];
    editingDeleted.value = { hadDraft, id, key: entry.key, resendId: crypto.randomUUID(), expiresAt: Date.parse(restored.expiresAt),
      attachment: restored.attachment, fileLabel: restored.attachment?.fileName ?? '图片' };
    text.value = entry.content;
    replying.value = restored.replyTo ?? undefined;
    reeditError.value = '';
    replyNotice.value = entry.replyTo && !restored.replyTo ? '原消息已不可用。' : '';
    const kind = restored.attachment && chatMediaFormat(restored.attachment)?.kind;
    if (kind === 'image' || kind === 'video') {
      const request = reeditThumbnailRequest = new AbortController();
      void fetchReeditThumbnail(props.group.id, id, entry.key, request.signal).then(blob => {
        if (blob && !request.signal.aborted) reeditThumbnail.value = URL.createObjectURL(blob);
      }).catch(() => { /* 封面仅用于预览，失败时文件名仍可用于核对。 */ });
    }
    void nextTick(() => { resizeMessageInput(); messageInput.value?.focus(); });
  } catch (error) {
    if (!disposed) messageActionError.value = error instanceof Error ? error.message : '无法重新编辑，请重试。';
  } finally { reeditBusy.value = false; }
}

function clearReeditThumbnail() {
  reeditThumbnailRequest?.abort();
  reeditThumbnailRequest = undefined;
  if (reeditThumbnail.value) URL.revokeObjectURL(reeditThumbnail.value);
  reeditThumbnail.value = '';
}

function removeReeditAttachment() {
  if (!editingDeleted.value) return;
  editingDeleted.value.attachment = null;
  reeditError.value = '';
  clearReeditThumbnail();
}

function leaveReedit(discard: boolean) {
  if (!editingDeleted.value || !parkedDraft) return;
  if (discard) clearPendingAttachments();
  pendingPreview.value = null;
  pendingAttachments.value = parkedDraft.attachments;
  text.value = parkedDraft.content;
  replying.value = parkedDraft.reply && !isDeleted(parkedDraft.reply.id) ? parkedDraft.reply : undefined;
  parkedDraft = undefined;
  editingDeleted.value = undefined;
  clearReeditThumbnail();
  reeditError.value = '';
  replyNotice.value = '';
  void nextTick(resizeMessageInput);
}
// 首次消息读取失败仍在原读取区域展示，已有消息时与成员同步共用顶部反馈。
const syncError = computed(() => initialLoaded.value || !pollError.value
  ? pollError.value || props.syncError || scroll.progress?.error.value : '');
// 等待新消息时，成员状态仍可独立重试。
const retrying = computed(() => pollError.value ? refreshing.value : !!props.syncRetrying);
function retrySync() {
  if (props.syncError) emit('retrySync');
  if (pollError.value) void retryRefresh();
  if (scroll.progress?.error.value) void scroll.progress.retry();
}
const initialLoadingHint = useLoadingHint(() => !initialLoaded.value && !messages.value.length && !pollError.value);
const historyLoadingHint = useLoadingHint(() => loadingOlder.value);
const attachmentPreparingHint = useLoadingHint(() => preparing.value);
const canSend = computed(() => !props.group.suspendedAt && !preparing.value && !reeditBusy.value
  && (text.value.trim().length > 0 || pendingAttachments.value.length > 0 || !!editingDeleted.value?.attachment));

function sizeError(file: Pick<File, 'name' | 'size'>, limit: number) {
  return file.size <= limit ? '' : file.name + '（' + formatAttachmentSize(file.size) + '）超过单文件上限 ' + formatAttachmentSize(limit);
}

function clearAttachmentErrors() {
  clearTimeout(attachmentErrorTimer);
  attachmentErrors.value = [];
}

function scheduleAttachmentErrorDismissal() {
  clearTimeout(attachmentErrorTimer);
  if (attachmentErrors.value.length && document.visibilityState === 'visible') {
    attachmentErrorTimer = setTimeout(clearAttachmentErrors, 5000);
  }
}

function rejectAttachment(item: ComposerAttachment, message: string) {
  removePendingAttachment(item.id);
  attachmentErrors.value.push(message);
  scheduleAttachmentErrorDismissal();
}

function revokePreview(item: ComposerAttachment) {
  item.imageRequest?.abort();
  if (pendingPreview.value?.id === item.id) pendingPreview.value = null;
  if (item.previewUrl.startsWith('blob:')) URL.revokeObjectURL(item.previewUrl);
}

// 草稿依次解码小图；发送只取此刻已完成的结果，后续消息不等待预览。
let preparingThumbnail = Promise.resolve();
function prepareThumbnail(item: PendingAttachment) {
  item.imageRequest?.abort();
  item.thumbnail = undefined;
  if (item.recordingId !== undefined || (item.kind === 'IMAGE' && !item.sendOriginal && !item.backgroundImage)) return;
  const format = chatMediaFormat(attachmentInfo(item));
  if (!format || !['image/jpeg', 'image/png', 'image/gif'].includes(format.contentType)) return;
  const file = item.file;
  const request = item.imageRequest = new AbortController();
  preparingThumbnail = preparingThumbnail.then(async () => {
    if (request.signal.aborted) return;
    const thumbnail = await chatUploadImageThumbnail(file, request.signal);
    if (!request.signal.aborted) item.thumbnail = thumbnail;
  });
}

function clearPendingAttachments() {
  for (const item of pendingAttachments.value) revokePreview(item);
  pendingAttachments.value = [];
}

function removePendingAttachment(id: string) {
  const item = pendingAttachments.value.find((attachment) => attachment.id === id);
  if (!item) return;
  revokePreview(item);
  pendingAttachments.value = pendingAttachments.value.filter((attachment) => attachment.id !== id);
}

let limitsRequest: ReturnType<typeof uploadLimits> | undefined;
let imagePreparation = Promise.resolve();

async function addSticker(source: string, name: string) {
  if (props.group.suspendedAt || reeditBusy.value) return;
  clearAttachmentErrors();
  messageInput.value?.focus({ preventScroll: true });
  // 先按点选顺序占位，读取期间仍可移除或继续添加其他附件。
  const loading = reactive<LoadingSticker>({ id: crypto.randomUUID(), stickerName: name, previewUrl: source,
    imageRequest: new AbortController(), preparing: true });
  pendingAttachments.value.push(loading);
  let image: Blob | undefined;
  try {
    const response = await fetch(source, { signal: loading.imageRequest.signal });
    if (response.ok) image = await response.blob();
  } catch {
    if (loading.imageRequest.signal.aborted) return;
  }
  const index = pendingAttachments.value.indexOf(loading);
  if (index < 0) return;
  if (!image) {
    rejectAttachment(loading, '贴纸加载失败，请重试。');
    return;
  }
  if (!image.size || image.type !== 'image/png') {
    rejectAttachment(loading, '贴纸图片无效，无法添加。');
    return;
  }
  const item = reactive<PendingAttachment>({ id: loading.id, kind: 'IMAGE', stickerName: name,
    file: new File([image], name + '.png', { type: image.type }), previewUrl: source, preparing: true,
    previewSize: { width: 96, height: 96 } });
  await prepareAttachment(item, index);
}

async function prepareAttachment(item: PendingAttachment, index = pendingAttachments.value.length) {
  pendingAttachments.value[index] = item;
  try {
    limitsRequest ??= uploadLimits(selection.signal).finally(() => { limitsRequest = undefined; });
    const { maxFileBytes, imageTransferSupported } = await limitsRequest;
    if (!pendingAttachments.value.includes(item)) return;
    item.originalLimit = maxFileBytes;
    item.backgroundImage = item.kind === 'IMAGE' && imageTransferSupported === true;
    const original = item.originalFile;
    if (original) {
      // 大图逐张解码，后加入的普通文件可以先就绪。
      imagePreparation = imagePreparation.then(async () => {
        if (!pendingAttachments.value.includes(item)) return;
        const request = item.imageRequest = new AbortController();
        const optimized = await compressChatImage(original, request.signal).catch(() => undefined);
        if (!pendingAttachments.value.includes(item)) return;
        // 优化结果发不了时，保留原文件并走统一的文件限额校验。
        if (optimized && optimized.blob.size <= maxFileBytes) {
          item.optimizedImage = new File([optimized.blob], original.name, { type: optimized.blob.type });
          item.previewSize = { width: optimized.width, height: optimized.height };
          item.file = item.optimizedImage;
        } else item.sendOriginal = true;
      });
      await imagePreparation;
      if (!pendingAttachments.value.includes(item)) return;
    }
    const tooLarge = sizeError(item.file, maxFileBytes);
    if (tooLarge) {
      rejectAttachment(item, tooLarge);
      return;
    }
    if (item.recordingId !== undefined) {
      item.previewUrl = `lycan://app/recordings/${encodeURIComponent(item.recordingId)}`;
    } else if (attachmentKind(item)) {
      item.previewUrl = URL.createObjectURL(item.file);
      prepareThumbnail(item);
    }
    item.preparing = false;
  } catch (reason) {
    if (!pendingAttachments.value.includes(item)) return;
    rejectAttachment(item, item.file.name + '：' + (reason instanceof Error ? reason.message : '添加附件失败'));
  }
}

async function enqueueFiles(files: File[], sendAsImageMessage: boolean) {
  if (props.group.suspendedAt || reeditBusy.value) return;
  if (!files.length) return;
  clearAttachmentErrors();
  await Promise.all(files.map(file => {
    // 空截图无法解码，也没有可以改发的原文件。
    if (isEmptyChatImage(file)) {
      attachmentErrors.value.push(`${file.name} 没有图片数据，请重新截图或选择原图。`);
      scheduleAttachmentErrorDismissal();
      return;
    }
    const image = file.type === 'image/png' || file.type === 'image/jpeg';
    const item = reactive<PendingAttachment>({ id: crypto.randomUUID(), kind: image && sendAsImageMessage ? 'IMAGE' : 'FILE',
      file, originalFile: image ? file : undefined, previewUrl: '', preparing: true });
    if (image) item.sendOriginal = false;
    return prepareAttachment(item);
  }));
}

function selectOriginal(item: PendingAttachment, event: Event) {
  clearAttachmentErrors();
  const input = event.target as HTMLInputElement;
  item.originalSizeError = input.checked && item.originalFile ? sizeError(item.originalFile, item.originalLimit!) : '';
  if (item.originalSizeError) {
    input.checked = false;
    return;
  }
  item.sendOriginal = input.checked;
  if (item.originalFile && item.optimizedImage) {
    revokePreview(item);
    const file = input.checked ? item.originalFile : item.optimizedImage;
    item.file = file;
    item.previewUrl = URL.createObjectURL(file);
  }
  prepareThumbnail(item);
}

function attachmentInfo(item: PendingAttachment) {
  return { id: item.id, fileName: item.file.name, byteSize: item.file.size,
    contentType: 'type' in item.file ? item.file.type : 'video/x-matroska' };
}
function attachmentKind(item: ComposerAttachment) {
  return item.file ? chatMediaFormat(attachmentInfo(item))?.kind : 'image';
}
watch(() => props.recordingAttachment, async entry => {
  if (!entry) return;
  clearAttachmentErrors();
  emit('recordingConsumed');
  const item = reactive<PendingAttachment>({ id: crypto.randomUUID(), kind: 'FILE', recordingId: entry.id,
    file: { name: entry.fileName || `${entry.applicationName || '录像'}.mkv`, size: entry.bytes! },
    previewUrl: '', preparing: true });
  await prepareAttachment(item);
  await nextTick();
  if (pendingAttachments.value.includes(item)) { resizeMessageInput(); messageInput.value?.focus(); }
}, { immediate: true });

function chooseFiles(event: Event) {
  const input = event.target as HTMLInputElement;
  const files = [...input.files ?? []];
  input.value = '';
  void enqueueFiles(files, false);
}

function handlePaste(event: ClipboardEvent) {
  const files = [...event.clipboardData?.files ?? []];
  if (files.length) {
    event.preventDefault();
    void enqueueFiles(files, true);
  }
}

function handleDrop(event: DragEvent) {
  event.preventDefault();
  const files = [...event.dataTransfer?.files ?? []];
  if (files.length) void enqueueFiles(files, true);
}

function handleKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && replying.value) {
    event.stopPropagation();
    replying.value = undefined;
    return;
  }
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    void submit(true);
  }
}

async function submit(restoreFocus = false) {
  if (!canSend.value) return;
  if (replying.value && !replySupported.value) {
    replyNotice.value = '当前服务器不支持回复。取消引用后仍可发送正文。';
    return;
  }
  const queued = pendingAttachments.value;
  if (!queued.every(item => item.file !== undefined)) return;
  const content = text.value;
  const hasContent = content.trim().length > 0;
  const groupId = props.group.id;
  const replyTo = replying.value;
  const reedit = editingDeleted.value;
  if (reedit) {
    reeditError.value = '';
    if (reedit.attachment && Date.now() >= reedit.expiresAt) {
      reeditError.value = '附件保留时间已结束。移除附件后仍可发送文字。';
      return;
    }
    if (reedit.attachment || replyTo) {
      reeditBusy.value = true;
      try {
        if (!reedit.attachment && replyTo && Date.now() < reedit.expiresAt) {
          const current = await chatReeditRequest<ChatReeditDraft>(groupId, reedit.id, 'claim',
            { key: reedit.key, replyToMessageId: replyTo.id }, selection.signal);
          if (!current.replyTo) {
            replying.value = undefined;
            reeditError.value = '原消息已不可用。已保留草稿，可以再次发送。';
            return;
          }
        }
        if (reedit.attachment) {
          const sent = await chatReeditRequest<ChatMessage>(groupId, reedit.id, 'send', { key: reedit.key,
            messageId: reedit.resendId, replyToMessageId: replyTo?.id, attachReply: !hasContent && !queued.length }, selection.signal);
          if (disposed) return;
          appendMessages([sent], true);
          synchronization.refreshAfterSend();
        }
      } catch (error) {
        if (!disposed) {
          if (error instanceof ApiRequestError && error.code === 'CHAT_REPLY_UNAVAILABLE') replying.value = undefined;
          reeditError.value = error instanceof Error ? error.message : '重新发送失败，请重试。';
        }
        return;
      } finally { reeditBusy.value = false; }
    }
    if (disposed) return;
    reedits?.remove(reedit.id);
  }
  replying.value = undefined;
  replyNotice.value = '';
  pendingAttachments.value = [];
  pendingPreview.value = null;
  text.value = '';
  clearAttachmentErrors();
  messageActionError.value = '';
  queued.forEach((draft, index) => {
    draft.imageRequest?.abort();
    const attachment: DraftAttachment = draft.recordingId !== undefined
      ? { id: draft.id, recordingId: draft.recordingId, kind: 'FILE', file: draft.file, previewUrl: draft.previewUrl }
      : { id: draft.id, kind: draft.sendOriginal ? 'FILE' : draft.kind, file: draft.file, previewUrl: draft.previewUrl,
          previewSize: !draft.sendOriginal && draft.kind === 'IMAGE' ? draft.previewSize : undefined,
          thumbnail: draft.thumbnail, backgroundImage: !draft.sendOriginal && draft.backgroundImage };
    transfers.enqueue(groupId, attachment, !hasContent && index === 0 ? replyTo : undefined);
  });
  if (hasContent) transfers.enqueue(groupId, content, replyTo);
  if (reedit) leaveReedit(false);
  await nextTick();
  if (disposed) return;
  resizeMessageInput();
  const input = messageInput.value;
  if (restoreFocus && input?.isConnected && !input.closest('[inert]') && document.visibilityState !== 'hidden'
      && (document.activeElement === document.body || document.activeElement === input)) input.focus({ preventScroll: true });
  void scroll.scrollToBottom('smooth', true);
}

function senderName(message: ChatMessage) {
  if (message.senderDeletedAt) return '账号已注销';
  return message.senderUserId === props.user.id ? props.user.nickname : message.senderNickname;
}

function senderAvatar(message: ChatMessage) {
  if (message.senderDeletedAt) return defaultAvatar;
  return message.senderUserId === props.user.id ? props.user.avatar : members.value.get(message.senderUserId)?.avatar ?? message.senderAvatar ?? '';
}

function replySummary(reply: ChatReply) {
  if (!reply.available) return '原消息已不可用';
  if (reply.type === 'TEXT' && reply.preview) return reply.preview;
  if (reply.type === 'IMAGE') return '图片';
  if (reply.fileName) return `文件 · ${reply.fileName}`;
  return '文件';
}

function startReply(message: ChatMessage) {
  if (props.group.suspendedAt || reeditBusy.value) return;
  replying.value = { id: message.id, available: true, senderNickname: senderName(message), type: message.type,
    preview: message.type === 'TEXT' ? Array.from(message.content.trim().replace(/\s+/g, ' ')).slice(0, 120).join('') : null,
    fileName: message.attachment?.fileName ?? null };
  replyNotice.value = '';
  messageInput.value?.focus({ preventScroll: true });
}

async function jumpToReply(reply: ChatReply) {
  if (!reply.available || findingReply.value) return;
  replyNotice.value = '';
  findingReply.value = true;
  try {
    let target = await scroll.jumpToMessage(reply.id, true);
    if (!target && hasMore.value && !loadingOlder.value) {
      await loadOlder();
      if (disposed) return;
      target = await scroll.jumpToMessage(reply.id, true);
    }
    if (disposed) return;
    if (!target) {
      replyNotice.value = historyError.value || '原消息不在当前已加载的记录中。';
      return;
    }
    target.focus({ preventScroll: true });
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      target.animate([{ backgroundColor: 'var(--panel-soft)' }, { backgroundColor: 'transparent' }], { duration: 900 });
    }
  } finally { findingReply.value = false; }
}

let chatSelectionDrag: AbortController | undefined;

function startChatSelection(event: PointerEvent) {
  cancelScrollFollow();
  chatSelectionDrag?.abort();
  if (event.pointerType !== 'mouse' || event.button !== 0 || !(event.target instanceof Element)) return;
  const content = event.target.closest('.chat-message-content');
  const row = content?.closest('.chat-message');
  const list = scroll.list.value;
  if (!content || !row || !list) return;
  const drag = new AbortController();
  chatSelectionDrag = drag;
  const listener = { signal: drag.signal };
  let pointer: PointerEvent | undefined;
  const protectSelection = () => {
    if (!pointer) return;
    const selected = window.getSelection();
    if (!selected?.anchorNode || !selected.focusNode || selected.isCollapsed
        || !content.contains(selected.anchorNode) || content.contains(selected.focusNode)) return;
    const rowBounds = row.getBoundingClientRect();
    if (pointer.clientY < rowBounds.top || pointer.clientY >= rowBounds.bottom) return;
    // 鼠标还在同一条消息里时，把越过昵称或正文边缘的落点映射回正文。
    const bounds = content.getBoundingClientRect();
    const x = Math.min(Math.max(pointer.clientX, bounds.left + 1), bounds.right - 1);
    const y = Math.min(Math.max(pointer.clientY, bounds.top + 1), bounds.bottom - 1);
    const caret = document.caretPositionFromPoint?.(x, y);
    if (caret && content.contains(caret.offsetNode)) {
      selected.setBaseAndExtent(selected.anchorNode, selected.anchorOffset, caret.offsetNode, caret.offset);
    } else {
      clampChatSelection(selected, content);
    }
  };
  const updatePointer = (move: PointerEvent) => {
    if (move.pointerId !== event.pointerId) return false;
    const bounds = list.getBoundingClientRect();
    if (move.clientX < bounds.left || move.clientX >= bounds.right
        || move.clientY < bounds.top || move.clientY >= bounds.bottom) {
      // 跨出消息列表后，这次拖选交回浏览器，避免两边反复改写选区。
      drag.abort();
      return false;
    }
    pointer = move;
    return true;
  };
  document.addEventListener('selectionchange', protectSelection, listener);
  document.addEventListener('pointermove', updatePointer, listener);
  const finish = (up: PointerEvent) => {
    if (up.pointerId !== event.pointerId) return;
    if (pointer && updatePointer(up)) protectSelection();
    drag.abort();
  };
  document.addEventListener('pointerup', finish, listener);
  document.addEventListener('pointercancel', finish, listener);
  window.addEventListener('blur', () => drag.abort(), listener);
}

function clampChatSelection(selected: Selection, content: Element) {
  if (!selected.anchorNode || !selected.focusNode || content.contains(selected.focusNode)) return;
  const bounds = new Range();
  bounds.selectNodeContents(content);
  const offset = bounds.comparePoint(selected.focusNode, selected.focusOffset) < 0 ? 0 : content.childNodes.length;
  selected.setBaseAndExtent(selected.anchorNode, selected.anchorOffset, content, offset);
}

function copyChatSelection(event: ClipboardEvent) {
  const selected = window.getSelection();
  if (!event.clipboardData || !selected || selected.isCollapsed || !selected.rangeCount) return;
  const range = selected.getRangeAt(0);
  const list = scroll.list.value;
  if (!list?.contains(range.commonAncestorContainer) || list.closest('[inert]')
      || (event.target instanceof Element && event.target.closest('input, textarea, [contenteditable="true"]'))) return;
  const ancestor = range.commonAncestorContainer;
  const element = ancestor instanceof Element ? ancestor : ancestor.parentElement;
  // 在同一段正文、昵称或附件名称内选字时，保留浏览器的精确复制。
  if (element?.closest('.chat-message-main, .chat-message-meta')) return;

  const selectedIds = new Set(Array.from(list.querySelectorAll<HTMLElement>('article[data-message-id]'))
    .filter(row => range.intersectsNode(row) && Array.from(row.querySelector('.chat-message-main')?.children ?? []).some(content => {
      if (!range.intersectsNode(content)) return false;
      if (content.classList.contains('chat-reply-link')) return false;
      if (!content.classList.contains('chat-message-content')) return true;
      const text = range.cloneRange();
      if (!content.contains(text.startContainer)) text.setStart(content, 0);
      if (!content.contains(text.endContainer)) text.setEnd(content, content.childNodes.length);
      return Boolean(text.toString().trim());
    })).map(row => row.dataset.messageId));
  if (selectedIds.size < 2) {
    const anchor = selected.anchorNode;
    const content = (anchor instanceof Element ? anchor : anchor?.parentElement)?.closest('.chat-message-content');
    if (content) {
      clampChatSelection(selected, content);
      event.clipboardData.setData('text/plain', selected.toString());
      event.preventDefault();
    }
    return;
  }
  const entries = messages.value.filter(message => selectedIds.has(message.id)).map(message => {
    const lines = [senderName(message) + '  ' + formatFullMessageTime(message.createdAt)];
    if (message.content) lines.push(message.content);
    if (message.attachment) {
      const kind = message.type === 'IMAGE' ? 'image' : chatMediaFormat(message.attachment)?.kind;
      const label = kind ? { image: '图片', video: '视频', audio: '音频' }[kind] : '文件';
      lines.push(('[' + label + '] ' + (message.attachment.fileName ?? '')).trimEnd());
    }
    return lines.join('\n');
  });
  if (!entries.length) return;
  event.clipboardData.setData('text/plain', entries.join('\n\n'));
  event.preventDefault();
}

function refreshCalendar() {
  if (calendarTimer) clearTimeout(calendarTimer);
  calendarTimer = null;
  calendarNow.value = new Date();
  if (disposed || document.visibilityState === 'hidden') return;
  const now = calendarNow.value;
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  calendarTimer = setTimeout(refreshCalendar, midnight.getTime() - now.getTime() + 100);
}

function startsNewDate(message: ChatMessage, index: number) {
  return index === 0 || localDateKey(messages.value[index - 1].createdAt) !== localDateKey(message.createdAt);
}

function startsNewMessageGroup(message: ChatMessage, index: number) {
  if (startsNewDate(message, index)) return true;
  const previous = messages.value[index - 1];
  const gap = Date.parse(message.createdAt) - Date.parse(previous.createdAt);
  return previous.deleted || isChatSystemNotice(previous) || previous.senderUserId !== message.senderUserId
    || gap < 0 || gap > MESSAGE_GROUP_MAX_GAP_MS;
}

function refreshOnActivation() {
  if (document.visibilityState === 'hidden') return;
  refreshCalendar();
  synchronization.refreshOnActivation();
}

function refreshOnReconnect() {
  synchronization.refreshOnReconnect();
  scroll.progress?.reconnect();
}

function handleVisibilityChange() {
  scheduleAttachmentErrorDismissal();
  if (document.visibilityState === 'hidden') {
    if (calendarTimer) clearTimeout(calendarTimer);
    calendarTimer = null;
  } else {
    refreshCalendar();
    scroll.updateReadMessages();
  }
  synchronization.handleVisibilityChange();
}

onMounted(() => {
  scroll.start();
  refreshCalendar();
  void synchronization.pollMessages();
  window.addEventListener('focus', refreshOnActivation);
  window.addEventListener('online', refreshOnReconnect);
  document.addEventListener('copy', copyChatSelection);
  document.addEventListener('visibilitychange', handleVisibilityChange);
});
onScopeDispose(() => {
  // 切群清理草稿和本群订阅；已提交的任务由账号持有。
  disposed = true;
  attachmentCopy?.abort();
  deleteRequest?.abort();
  clearReeditThumbnail();
  clearTimeout(attachmentErrorTimer);
  closeHistoricalProfile();
  if (calendarTimer) clearTimeout(calendarTimer);
  window.removeEventListener('focus', refreshOnActivation);
  window.removeEventListener('online', refreshOnReconnect);
  document.removeEventListener('copy', copyChatSelection);
  document.removeEventListener('visibilitychange', handleVisibilityChange);
  chatSelectionDrag?.abort();
  selection.abort();
  transfers.listeners.delete(receiveSent);
  clearPendingAttachments();
  parkedDraft?.attachments.forEach(revokePreview);
});
</script>

<template>
  <section class="chat-panel" :aria-label="`${group.name}群聊`" @dragover.prevent @drop="handleDrop">
    <div class="chat-heading">
      <span class="chat-title"><MessageSquareText :size="15" /><span>群聊</span></span>
      <div v-if="syncError" class="chat-sync-status" role="status" :aria-busy="retrying">
        <span>{{ syncError }}</span><button type="button" class="chat-retry" :disabled="retrying" @click="retrySync">{{ retrying ? '重试中…' : '重试' }}</button>
      </div>
      <slot name="heading-action" :preserve-position="scroll.preserveReadingPosition" />
    </div>
    <div class="chat-timeline">
      <div :ref="scroll.list" class="message-list" :class="{ 'own-on-right': ownMessagesRight }"
        @scroll="onScroll" @scrollend="onScrollEnd" @wheel="onWheel" @pointerdown="startChatSelection"
        @keydown="['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes($event.key) && cancelScrollFollow()">
        <div v-if="!initialLoaded && (pollError || initialLoadingHint || (switchingGroup && !messages.length))"
          class="chat-initial-state" :class="{ 'is-empty': !messages.length, 'is-switching': switchingGroup && !pollError }">
          <template v-if="pollError">
            <p class="chat-read-error" role="alert">{{ pollError }}</p>
            <button type="button" class="chat-retry" :disabled="refreshing" @click="retrySync">{{ refreshing ? '正在重试…' : '重新读取消息' }}</button>
          </template>
          <p v-else role="status">正在读取消息…</p>
        </div>
        <p v-else-if="initialLoaded && !messages.length" class="chat-initial-state is-empty" role="status">还没有消息</p>
        <div v-if="initialLoaded && messages.length && (hasMore || loadingOlder || historyError)" class="chat-history-state" :aria-busy="loadingOlder">
          <span v-if="historyLoadingHint" role="status">正在读取更早消息…</span>
          <template v-else-if="historyError">
            <span class="chat-history-error" role="alert">{{ historyError }}</span>
            <button type="button" class="chat-retry" @click="loadOlder">重试</button>
          </template>
          <button v-else type="button" class="chat-retry" :disabled="loadingOlder" @click="loadOlder">查看更早消息</button>
        </div>
        <template v-for="(message, index) in messages" :key="message.id">
          <div v-if="startsNewDate(message, index)" class="chat-date-divider"><time :datetime="message.createdAt">{{ formatMessageDateDivider(message.createdAt) }}</time></div>
          <article v-if="message.deleted || isChatSystemNotice(message)" class="chat-message chat-system-notice" :id="`chat-message-${message.id}`" :data-message-id="message.id" tabindex="-1">
            <span>{{ message.deleted ? '消息已删除' : message.content }}</span>
            <button v-if="message.deleted && message.senderUserId === user.id && !group.suspendedAt && reedits?.entries.has(message.id)"
              type="button" class="chat-reedit-link" :disabled="reeditBusy || !!editingDeleted" @click="requestReedit(message.id)">重新编辑</button>
          </article>
          <article v-else class="chat-message" :id="`chat-message-${message.id}`" :data-message-id="message.id"
            :data-transfer-status="message.attachment?.transferStatus" tabindex="-1" :class="{ 'is-own': message.senderUserId === user.id, 'is-text': message.type === 'TEXT', 'is-grouped': !startsNewMessageGroup(message, index) }">
            <template v-if="startsNewMessageGroup(message, index)">
              <img v-if="senderAvatar(message)" class="chat-message-avatar" :src="senderAvatar(message)" alt="" />
              <span v-else class="chat-message-avatar chat-message-initial">{{ senderName(message).slice(0, 1) }}</span>
            </template>
            <span v-else class="chat-message-avatar-placeholder" aria-hidden="true" />
            <div class="chat-message-body">
              <div v-if="startsNewMessageGroup(message, index)" class="chat-message-meta"><button v-if="message.senderDeletedAt" type="button" class="chat-historical-sender" @click="showHistoricalProfile(message, $event.currentTarget as HTMLElement)">{{ senderName(message) }}</button><strong v-else>{{ senderName(message) }}</strong><time :datetime="message.createdAt" :title="formatFullMessageTime(message.createdAt)">{{ formatMessageTime(message.createdAt, calendarNow) }}</time></div>
              <div class="chat-message-main">
                <button v-if="message.replyTo" type="button" class="chat-reply-quote chat-reply-link"
                  :aria-label="message.replyTo.available ? `跳到${message.replyTo.senderNickname}的原消息` : '原消息已不可用'"
                  :disabled="!message.replyTo.available" @click="jumpToReply(message.replyTo)">
                  <strong v-if="message.replyTo.available">{{ message.replyTo.senderNickname }}</strong>
                  <span>{{ replySummary(message.replyTo) }}</span><ChevronRight v-if="message.replyTo.available" :size="12" />
                </button>
                <!-- 旧附件消息可能带配文，新配文会作为独立文字消息发送。 -->
                <MarkdownText v-if="message.content" class="chat-message-content" :content="message.content"
                  @link-error="messageActionError = '无法打开默认浏览器。'" />
                <ChatTransferStatus v-if="transfers.outgoing.has(message.id) || message.attachment?.transferStatus"
                  :group-id="group.id" :message="message" :job="transfers.outgoing.get(message.id)" @retry="transfers.retry" @dismiss="transfers.forget" />
                <ChatImage v-else-if="message.type === 'IMAGE' && message.attachment" :group-id="group.id" :attachment-id="message.attachment.id"
                  :width="message.attachment.width ?? 420" :height="message.attachment.height ?? 236" :byte-size="message.attachment.byteSize" :alt="`${senderName(message)} 发送的图片`" @preview="(blob, thumbnail) => previewMedia(message, blob, thumbnail)" />
                <ChatFileMedia v-else-if="message.type === 'FILE' && message.attachment" :group-id="group.id" :attachment="message.attachment"
                  :video-loading="viewedMedia?.id === message.id && videoPercent !== null" :video-percent="videoPercent ?? undefined" @preview="(blob, thumbnail) => previewMedia(message, blob, thumbnail)" />
              </div>
            </div>
            <div class="chat-message-actions" :style="{ '--pending-actions': pendingActionCount(message) }">
              <ChatCopyButton v-if="message.type === 'TEXT' && message.content" :text="message.content" @copy-start="beginCopy"
                @copy-error="messageActionError = '复制失败，请选中正文后手动复制。'" />
              <ChatCopyButton v-else-if="!message.attachment?.transferStatus && !transfers.outgoing.has(message.id) && attachmentCopyTarget(message)"
                :target="attachmentCopyTarget(message)!"
                :write="signal => writeAttachment(message, signal)" @copy-start="beginCopy"
                @copy-error="messageActionError = $event || '复制附件失败，请重试。'" />
              <button v-if="replySupported && !message.attachment?.transferStatus && !transfers.outgoing.has(message.id)" type="button"
                class="chat-message-action chat-reply-action" :aria-label="`回复${senderName(message)}的消息`" title="回复" @click="startReply(message)">
                <ChatReplyIcon />
              </button>
              <button v-if="deletionSupported && !group.suspendedAt && message.senderUserId === user.id
                && !message.attachment?.transferStatus && !transfers.outgoing.has(message.id)" type="button"
                class="chat-message-action chat-delete-action" aria-label="删除消息" title="删除消息" @click="openDelete(message)">
                <Trash2 :size="12" />
              </button>
            </div>
          </article>
        </template>
      </div>
      <div class="chat-timeline-actions">
        <div v-if="messageActionError || replyNotice" class="chat-error" :class="{ 'chat-reply-notice': !messageActionError }">
          <span :role="messageActionError ? 'alert' : 'status'">{{ messageActionError || replyNotice }}</span>
          <button type="button" class="chat-retry" aria-label="关闭提示" @click="messageActionError ? messageActionError = '' : replyNotice = ''"><X :size="14" /></button>
        </div>
        <Transition name="surface-panel">
          <button v-if="showMessageJump && messages.length" type="button" class="chat-jump" :aria-label="messageJumpLabel" @click="jumpToMessages">
            <MessageSquareText v-if="readState?.unreadCount" :size="13" /><ArrowDown v-else :size="13" />
            <span>{{ messageJumpLabel }}</span>
          </button>
        </Transition>
      </div>
    </div>
    <div class="composer-shell">
      <p v-if="group.suspendedAt" class="chat-suspended" role="status">{{ group.suspensionReason === 'SERVICE_ENDED' ? '群组服务已到期' : '群组已由服主停用' }}，目前仅可查看历史消息。</p>
      <form v-else class="composer" @submit.prevent="submit()">
        <input ref="fileInput" type="file" hidden multiple @change="chooseFiles" />
        <div ref="composerViewport" class="composer-content">
          <div ref="composerContent">
            <div v-if="editingDeleted" class="chat-reply-quote chat-reply-draft chat-reedit-draft">
              <strong>重新编辑</strong><span v-if="reeditError" role="alert" class="chat-reedit-error">{{ reeditError }}</span>
              <button type="button" class="chat-reply-dismiss" aria-label="退出重新编辑" :disabled="reeditBusy" @click="leaveReedit(true)"><X :size="14" /></button>
            </div>
            <p v-if="editingDeleted?.hadDraft" class="chat-reedit-parked" role="status">当前草稿已暂存。发送或退出重新编辑后会恢复。</p>
            <div v-if="replying" class="chat-reply-quote chat-reply-draft">
              <strong>回复 {{ replying.senderNickname }}</strong><span>{{ replySummary(replying) }}</span>
              <button type="button" class="chat-reply-dismiss" aria-label="取消回复" :disabled="reeditBusy" @click="replying = undefined"><X :size="14" /></button>
            </div>
            <div v-if="pendingAttachments.length || editingDeleted?.attachment" class="composer-attachments">
              <div v-if="editingDeleted?.attachment" class="composer-attachment">
                <img v-if="reeditThumbnail" :src="reeditThumbnail" alt="" class="composer-reedit-thumbnail" />
                <span class="composer-attachment-name">{{ editingDeleted.fileLabel }}</span>
                <small>{{ formatAttachmentSize(editingDeleted.attachment.byteSize) }}</small>
                <button type="button" :aria-label="`移除 ${editingDeleted.fileLabel}`" :disabled="reeditBusy" @click="removeReeditAttachment"><X :size="13" /></button>
              </div>
              <component v-for="row in attachmentRows" :key="row.key" :is="row.key === 'stickers' ? HorizontalScroll : 'div'"
                v-bind="row.key === 'stickers' ? { label: '待发送贴纸', centerKey: row.items.at(-1)?.id } : {}">
                <div v-for="item in row.items" :key="item.id" class="composer-attachment" :class="{ 'composer-sticker': item.stickerName }"
                  :data-scroll-key="item.stickerName ? item.id : undefined">
                  <button type="button" class="composer-attachment-preview"
                    :aria-label="item.stickerName ? '预览贴纸：' + item.stickerName : '预览 ' + item.file?.name"
                    :disabled="item.stickerName ? item.preparing : !attachmentKind(item) || !item.previewUrl"
                    @click="item.file && (pendingPreview = item)">
                    <RecordingThumbnail v-if="attachmentKind(item) === 'video'" class="composer-video-cover" :source="item.previewUrl" :disabled="!item.previewUrl" hide-unavailable />
                    <img v-else-if="attachmentKind(item) === 'image' && item.previewUrl" :key="item.previewUrl" :src="item.previewUrl" alt=""
                      :draggable="item.stickerName ? false : undefined" @error="($event.target as HTMLImageElement).hidden = true" />
                    <span class="composer-attachment-name">{{ item.stickerName ?? item.file?.name }}</span>
                  </button>
                  <template v-if="item.file && !item.stickerName">
                    <small>{{ formatAttachmentSize(item.file.size) }}</small>
                    <label v-if="item.optimizedImage" class="composer-original">
                      <input type="checkbox" :checked="item.sendOriginal" @change="selectOriginal(item, $event)" />发送原文件
                    </label>
                  </template>
                  <button type="button" :aria-label="item.stickerName ? '移除贴纸：' + item.stickerName : '移除 ' + item.file?.name"
                    :disabled="reeditBusy" @click="clearAttachmentErrors(); removePendingAttachment(item.id)"><X :size="13" /></button>
                  <span v-if="item.file && item.originalSizeError" class="composer-attachment-error" role="alert">{{ item.originalSizeError }}</span>
                </div>
              </component>
            </div>
            <div v-if="attachmentErrors.length" class="composer-attachment composer-add-error">
              <div role="alert">
                <div v-for="(message, index) in attachmentErrors" :key="index">{{ message }}</div>
              </div>
              <button type="button" aria-label="关闭添加失败提示" @click="clearAttachmentErrors"><X :size="13" /></button>
            </div>
            <textarea ref="messageInput" v-model="text" aria-label="消息内容" maxlength="2000" rows="1" spellcheck="false" autocorrect="off" placeholder="发送消息" :readonly="reeditBusy" @input="resizeMessageInput" @keydown="handleKeydown" @paste="handlePaste" />
          </div>
        </div>
        <ChatStickerPicker :disabled="reeditBusy" @select="addSticker" />
        <button type="button" aria-label="添加文件" :disabled="reeditBusy" @click="fileInput?.click()"><Plus :size="16" /></button>
        <button type="submit" aria-label="发送消息" :disabled="!canSend" :aria-busy="preparing || reeditBusy" :title="attachmentPreparingHint ? '正在准备附件…' : undefined">
          <LoaderCircle v-if="attachmentPreparingHint || reeditBusy" class="chat-pending-icon" :size="15" aria-hidden="true" />
          <Send v-else :size="15" />
        </button>
      </form>
    </div>
    <DialogTransition :focus-fallback="messageInput ?? undefined">
      <div v-if="deleteTarget" class="dialog-backdrop" v-on="deleteBackdropEvents" @keydown.esc.stop="closeDelete">
        <section class="dialog-panel dialog-confirm" role="dialog" aria-modal="true"
          aria-labelledby="chat-delete-title" aria-describedby="chat-delete-description" @keydown="keepDialogFocus">
          <header>
            <h2 id="chat-delete-title">删除这条消息？</h2>
            <p id="chat-delete-description">删除后，群内所有成员都无法再查看这条消息。</p>
          </header>
          <footer class="card-actions">
            <button ref="deleteCancel" type="button" :disabled="deleting" @click="closeDelete">取消</button>
            <InlineFeedback class="card-feedback" :message="deleteError" :pending="deleting ? '正在删除…' : ''" />
            <button type="button" class="confirm-button is-danger card-actions-end" :disabled="deleting" @click="confirmDelete">删除消息</button>
          </footer>
        </section>
      </div>
    </DialogTransition>
    <ProfilePopover :anchor="historicalAnchor" :profile-key="historicalSender?.senderUserId" placement="left" label="历史成员资料"
      :nickname="historicalSender?.senderNickname ?? ''" :avatar="historicalSender?.senderAvatar ?? ''"
      :deleted-at="historicalSender?.senderDeletedAt" :signature="historicalProfile?.signature" status="OFFLINE" status-label="已注销"
      :loading="historicalLoading" :error="historicalError" :voice-seconds="historicalProfile?.sharedVoiceSeconds ?? null"
      @close="closeHistoricalProfile" @retry="historicalSender && historicalAnchor && showHistoricalProfile(historicalSender, historicalAnchor)" />
    <DialogTransition>
      <ChatMediaViewer v-if="pendingPreview" :key="pendingPreview.id" :group-id="group.id" :attachment="attachmentInfo(pendingPreview)"
        :image-message="false" :local-source="pendingPreview.previewUrl" @close="pendingPreview = null" />
    </DialogTransition>
    <DialogTransition :defer-open="videoPercent !== null">
      <ChatMediaViewer v-if="viewedMedia?.attachment" :key="viewedMedia.id" :group-id="group.id" :attachment="viewedMedia.attachment"
        :image-message="viewedMedia.type === 'IMAGE'" :preview-blob="viewedMediaBlob" :thumbnail="previewIsThumbnail" :inline-loading="videoPercent !== null"
        @progress="percent => { if (videoPercent !== null) videoPercent = percent; }" @ready="videoPercent = null" @close="closeMedia" />
    </DialogTransition>
  </section>
</template>
