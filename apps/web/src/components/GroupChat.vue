<script setup lang="ts">
import '../chat/chat.css';
import { computed, inject, nextTick, onMounted, onScopeDispose, reactive, ref, watch } from 'vue';
import { useChatScroll } from '../chat/useChatScroll';
import { useChatMentions } from '../chat/useChatMentions';
import Avatar from './Avatar.vue';
import { useChatMessageActions } from '../chat/useChatMessageActions';
import { ownMessagesRight } from '../settings/chatLayoutPreference';
import type { UnreadSnapshot } from '../chat/useChatActivity';
import { useComposerHeight } from '../chat/useComposerHeight';
import { useGroupMessages, type useGroupMessagePrefetch } from '../chat/useGroupMessages';
import { ACCOUNT_CACHE } from '../cache/localCache';
import { useLoadingHint } from './useLoadingHint';
import { ArrowDown, ChevronRight, Ellipsis, LoaderCircle, MessageSquareText, Plus, Send, Trash2, X } from '@lucide/vue';
import defaultAvatar from '../../../../services/api/src/main/resources/account/default.png';
import type { AuthUser } from '../auth/authApi';
import { copyChatVideo, deleteChatMessage, editMessage, fetchAttachment, fetchFilePreview, fetchChatThumbnail, isChatSystemNotice, uploadLimits, type ChatMessage, type ChatReply } from '../chat/chatApi';
import { CHAT_TRANSFERS, type DraftAttachment } from '../chat/useChatTransfers';
import { chatImageClipboardPng, chatUploadImageThumbnail, compressChatImage } from '../chat/messageImage';
import { formatFullMessageTime, formatMessageClock, formatMessageDivider, localDateKey } from '../chat/messageTime';
import ChatMessageTime from './ChatMessageTime.vue';
import type { GroupMember, GroupSummary } from '../group/groupApi';
import ChatTransferStatus from './ChatTransferStatus.vue';
import ChatImage from './ChatImage.vue';
import ChatComposerShell from './ChatComposerShell.vue';
import ChatStickerPicker from './ChatStickerPicker.vue';
import HorizontalScroll from './HorizontalScroll.vue';
import ChatCopyButton from './ChatCopyButton.vue';
import ChatReplyIcon from './ChatReplyIcon.vue';
import ProfilePopover from './ProfilePopover.vue';
import { findGroupMemberProfile, type GroupMemberProfile } from '../group/groupApi';
import ChatFileMedia from './ChatFileMedia.vue';
import ChatMediaViewer from './ChatMediaViewer.vue';
import RecordingThumbnail from './settings/RecordingThumbnail.vue';
import { findSticker, pastedSticker, stickerLabel, type ChatSticker } from '../chat/chatStickers';
import { blobToDataUrl } from '../profile/avatarImage';
import { chatMediaFormat, formatAttachmentSize, isEmptyChatImage } from '../chat/chatMedia';
import DialogTransition from './DialogTransition.vue';
import InlineFeedback from './InlineFeedback.vue';
import { keepDialogFocus } from './dialogFocus';
import { useBackdropDismiss } from './useBackdropDismiss';
import MarkdownText from './MarkdownText.vue';

type PendingAttachment = DraftAttachment & {
  preparing: boolean;
  originalFile?: File; optimizedImage?: File; sendOriginal?: boolean; originalLimit?: number;
  imageRequest?: AbortController;
  originalSizeError?: string;
};
type PendingSticker = { id: string; kind: 'STICKER'; sticker: ChatSticker; previewUrl: string };
type ComposerAttachment = PendingAttachment | PendingSticker;
const props = defineProps<{ group: GroupSummary; members: GroupMember[]; user: AuthUser; compact: boolean;
  takePrefetch?: ReturnType<typeof useGroupMessagePrefetch>['take'];
  syncError?: string; syncRetrying?: boolean; recordingAttachment?: RecordingLibraryEntry; switchingGroup?: boolean;
  readState?: UnreadSnapshot; reading?: boolean; mentionsEnabled?: boolean; noticeTarget?: { messageId: string } }>();
const readOnly = computed(() => !!props.group.suspendedAt || !!props.user.restrictionReason);
const emit = defineEmits<{ initialLoad: [groupId: string]; groupAccessLost: [groupId: string]; retrySync: []; recordingConsumed: []; noticeConsumed: [] }>();
const pendingPreview = ref<{ id: string; previewUrl: string; attachment: ReturnType<typeof attachmentInfo> } | null>(null);
const cache = inject(ACCOUNT_CACHE, null);
const viewedMedia = ref<ChatMessage | null>(null);
const viewedMediaBlob = ref<Blob>();
const imageOrigin = ref<HTMLImageElement>();
const previewIsThumbnail = ref(false);
const videoPercent = ref<number | null>(null);
function closeMedia() {
  viewedMedia.value = null;
  viewedMediaBlob.value = undefined;
  imageOrigin.value = undefined;
  videoPercent.value = null;
}
function previewMedia(message: ChatMessage, blob?: Blob, thumbnail = false) {
  if (videoPercent.value !== null && viewedMedia.value?.id === message.id) { closeMedia(); return; }
  imageOrigin.value = message.type === 'IMAGE'
    ? document.getElementById('chat-message-' + message.id)?.querySelector<HTMLImageElement>('.chat-image') ?? undefined
    : undefined;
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
const replyTarget = ref<ChatReply>();
// 恢复草稿和接收其他设备的修改时，引用都跟随列表里最新的原消息。
const replying = computed(() => {
  const target = replyTarget.value;
  if (!target) return;
  const current = confirmed.value.find(row => row.id === target.id);
  return current ? draftReply(current) : target;
});
const replyNotice = ref('');
const findingReply = ref(false);
const pendingAttachments = ref<ComposerAttachment[]>([]);
// 只把预览合为一行，发送顺序和回复目标仍由原附件列表决定。
const attachmentRows = computed(() => {
  const rows: { key: string; items: ComposerAttachment[] }[] = [];
  const stickers: ComposerAttachment[] = [];
  for (const item of pendingAttachments.value) {
    if (item.kind === 'STICKER') {
      if (!stickers.length) rows.push({ key: 'stickers', items: stickers });
      stickers.push(item);
    } else {
      rows.push({ key: item.id, items: [item] });
    }
  }
  return rows;
});
const transfers = inject(CHAT_TRANSFERS)!;
const editing = ref<ChatMessage>();
const saving = ref(false);
const editError = ref('');
const editThumbnail = ref('');
let thumbnailRequest: AbortController | undefined;
const removedAttachment = ref(false);
const keptAttachment = computed(() => !removedAttachment.value && !pendingAttachments.value.length
  ? editing.value?.attachment : undefined);
let parkedDraft: { content: string; reply: ChatReply | undefined; attachments: ComposerAttachment[] } | undefined;
const selection = new AbortController();
const preparing = computed(() => pendingAttachments.value.some(item => item.kind !== 'STICKER' && item.preparing));
const messageActionError = ref('');
let attachmentCopy: AbortController | undefined;
let copyingMessageId: string | undefined;
const deleteTarget = ref<string>();
const deleteError = ref('');
const deleting = ref(false);
const deleteCancel = ref<HTMLButtonElement | null>(null);
let deleteRequest: AbortController | undefined;
const deleteBackdropEvents = useBackdropDismiss(closeDelete);

function attachmentCopyTarget(message: ChatMessage) {
  if (message.type === 'STICKER') return findSticker(message.content) ? '图片' : undefined;
  if (!message.attachment) return;
  const kind = message.type === 'IMAGE' ? 'image' : chatMediaFormat(message.attachment)?.kind;
  if (kind === 'image') return '图片';
  if (kind === 'video' && window.lycanDesktop?.copyChatVideo) return '视频文件';
}

function canEdit(message: ChatMessage) {
  return editSupported.value && message.type !== 'STICKER';
}

function hasMoreActions(message: ChatMessage) {
  return message.senderUserId === props.user.id && !readOnly.value && (canEdit(message) || deletionSupported.value);
}

// 传输中还不能操作，按完成后可用的按钮数占位，避免回执改变正文宽度。
function pendingActionCount(message: ChatMessage) {
  if (!message.attachment?.transferStatus && !transfers.outgoing.has(message.id)) return;
  const copy = message.type === 'TEXT' ? !!message.content : !!attachmentCopyTarget(message);
  return Number(copy) + Number(replySupported.value) + Number(hasMoreActions(message));
}

function beginCopy() {
  messageActionError.value = '';
  attachmentCopy?.abort();
}

async function readStickerPng(sticker: ChatSticker, signal: AbortSignal) {
  const response = await fetch(sticker.source, { signal });
  if (!response.ok) throw new Error('贴纸加载失败');
  const png = await response.blob();
  if (!png.size || png.type !== 'image/png') throw new Error('贴纸图片无效');
  return png;
}

async function writeAttachment(message: ChatMessage, lifetime: AbortSignal) {
  const controller = attachmentCopy = new AbortController();
  copyingMessageId = message.id;
  const signal = AbortSignal.any([lifetime, controller.signal]);
  try {
    if (attachmentCopyTarget(message) === '视频文件') {
      await copyChatVideo(props.group.id, message.attachment!, signal);
      return;
    }
    const original = async () => {
      if (message.type === 'STICKER') {
        const sticker = findSticker(message.content);
        if (!sticker) throw new Error('未知贴纸');
        return readStickerPng(sticker, signal);
      }
      const groupId = props.group.id;
      const attachment = message.attachment!;
      const imageMessage = message.type === 'IMAGE';
      const format = chatMediaFormat(attachment);
      const originalKey = imageMessage ? attachment.id : `file:${attachment.id}`;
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
        await window.lycanDesktop.copyChatImage(png, message.type === 'STICKER' ? message.content : undefined);
      } else {
        const png = original();
        const formats: Record<string, Promise<Blob>> = { 'image/png': png };
        if (message.type === 'STICKER') {
          formats['text/html'] = png.then(blobToDataUrl).then(source =>
            new Blob([`<img data-lycansync-sticker="${message.content}" src="${source}">`], { type: 'text/html' }));
        }
        await navigator.clipboard.write([new ClipboardItem(formats)]);
      }
    } catch (error) {
      signal.throwIfAborted();
      throw new Error(message.type === 'STICKER' ? '复制贴纸失败，请重试。' : '复制图片失败，请重试或下载原图。', { cause: error });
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
const mentions = useChatMentions(text, messageInput, () => props.members, props.user.id,
  () => props.group.role === 'OWNER', () => !!editing.value);
const { options: mentionOptions, active: activeMention } = mentions;
const composerViewport = ref<HTMLElement | null>(null);
const composerContent = ref<HTMLElement | null>(null);
const resizeMessageInput = useComposerHeight(messageInput, composerViewport, composerContent);
const MESSAGE_GROUP_MAX_GAP_MS = 5 * 60_000;
const CONVERSATION_BREAK_MS = 30 * 60_000;
// 首条未读和引用共用单次翻页上限，避免一次拉取很久以前的全部记录。
const HISTORY_JUMP_PAGE_LIMIT = 3;
let calendarTimer: ReturnType<typeof setTimeout> | null = null;
let disposed = false;

const members = computed(() => new Map(props.members.map((member) => [member.userId, member])));
const scroll = useChatScroll(() => { void loadOlder(); }, {
  getSnapshot: () => props.readState,
  canRead: (): boolean => !!props.reading && synchronized.value && document.hasFocus()
    && document.visibilityState === 'visible' && !viewedMedia.value && !deleteTarget.value && !pendingPreview.value,
  locate: () => jumpToRecord(),
});
const { showMessageJump, messageJumpLabel, jumpToMessages, onScroll, onScrollEnd, onWheel, cancelScrollFollow } = scroll;
const synchronization = useGroupMessages({ getGroupId: () => props.group.id, getUserId: () => props.user.id, cache, scroll,
  takePrefetch: props.takePrefetch,
  getMembers: () => members.value,
  onInitialLoad: groupId => emit('initialLoad', groupId), onGroupAccessLost: groupId => emit('groupAccessLost', groupId) });
const { messages: confirmed, initialLoaded, synchronized, pollError, historyError, refreshing, loadingOlder, hasMore, replySupported,
  deletionSupported, editSupported, applyEdits, applyDeletions, isDeleted, redactDeleted, appendMessages, loadOlder, retryRefresh } = synchronization;
watch([() => props.readState, () => props.reading, synchronized, confirmed, viewedMedia, deleteTarget, pendingPreview], () => {
  if (props.readState) scroll.updateReadMessages();
}, { flush: 'post' });

const messages = computed(() => {
  // 同步和翻页仍需已删除的消息 ID，日期、分组和复制只使用可见消息。
  const visible = confirmed.value.filter(message => !message.deleted);
  if (!transfers.outgoing.size) return visible;
  const ids = new Set(confirmed.value.map(message => message.id));
  return [...visible, ...Array.from(transfers.outgoing.values())
    .filter(job => job.groupId === props.group.id && !ids.has(job.message.id) && !isDeleted(job.message.id)).map(job => job.message)];
});
function receiveSent(groupId: string, message: ChatMessage) {
  if (groupId !== props.group.id) return;
  if (isDeleted(message.id) && !message.deleted) return;
  if (message.deleted) applyDeletions([message.id]);
  message = redactDeleted(message);
  const index = confirmed.value.findIndex(previous => previous.id === message.id);
  if (index >= 0 && (confirmed.value[index].editSequence ?? 0) > (message.editSequence ?? 0)) return;
  const job = transfers.outgoing.get(message.id);
  // 重试或另一端已替换附件时，本地原图与回执里的附件可能不同。
  const item = job?.state === 'sending' && !job.retried && !message.editSequence ? job.item : undefined;
  if (item && 'type' in item.file && message.attachment && !message.attachment.transferStatus
      && (message.type === 'IMAGE' || chatMediaFormat(message.attachment)?.kind === 'image') && item.file.size <= 8 * 1024 * 1024) {
    const key = message.type === 'IMAGE' ? message.attachment.id : 'file:' + message.attachment.id;
    void cache?.write('image', groupId, item.file, key);
  }
  if (index >= 0) confirmed.value[index] = synchronization.preserveNewerReply(message, confirmed.value[index]);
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
  const media = viewedMedia.value;
  if (media && confirmed.value.find(row => row.id === media.id)?.attachment?.id !== media.attachment?.id) closeMedia();
  if (editing.value && isDeleted(editing.value.id)) {
    leaveEdit();
    if (!deleting.value) replyNotice.value = '原消息已删除，已退出修改。';
  }
  if (copyingMessageId && isDeleted(copyingMessageId)) attachmentCopy?.abort();
  if (replyTarget.value && isDeleted(replyTarget.value.id)) {
    replyTarget.value = undefined;
    replyNotice.value = '原消息已删除。';
  }
  if (deleteTarget.value && isDeleted(deleteTarget.value)) closeDelete();
});

function openDelete(message: ChatMessage) {
  deleteError.value = '';
  deleteTarget.value = message.id;
  void nextTick(() => deleteCancel.value?.focus());
}

function closeDelete() {
  if (!deleting.value) {
    deleteTarget.value = undefined;
  }
}

async function confirmDelete() {
  const id = deleteTarget.value;
  if (!id || deleting.value || readOnly.value) return;
  const request = deleteRequest = new AbortController();
  deleting.value = true;
  deleteError.value = '';
  try {
    await deleteChatMessage(props.group.id, id, request.signal);
    if (request.signal.aborted) return;
    if (editing.value?.id === id) leaveEdit();
    applyDeletions([id]);
    deleteTarget.value = undefined;
  } catch (reason) {
    if (!request.signal.aborted) deleteError.value = reason instanceof Error ? reason.message : '删除失败，请重试。';
  } finally {
    deleting.value = false;
    deleteRequest = undefined;
  }
}

function startEdit(message: ChatMessage) {
  if (editing.value || saving.value || readOnly.value || !canEdit(message)) return;
  if (preparing.value) { messageActionError.value = '附件准备完成后即可修改消息。'; return; }
  parkedDraft = { content: text.value, reply: replying.value, attachments: pendingAttachments.value };
  replyTarget.value = undefined;
  pendingPreview.value = null;
  pendingAttachments.value = [];
  clearAttachmentErrors();
  replyNotice.value = messageActionError.value = editError.value = '';
  removedAttachment.value = false;
  editing.value = message;
  text.value = message.content;
  const file = message.attachment;
  if (file && (message.type === 'IMAGE' || chatMediaFormat(file))) {
    const request = thumbnailRequest = new AbortController();
    void fetchChatThumbnail(props.group.id, file.id, request.signal, message.type === 'IMAGE' ? 'image' : 'file')
      .then(blob => {
        if (blob && !request.signal.aborted) editThumbnail.value = URL.createObjectURL(blob);
      }).catch(() => { /* 缩略图不可用时仍显示原附件名。 */ });
  }
  void nextTick(() => { resizeMessageInput(); messageInput.value?.focus({ preventScroll: true }); });
}

function clearEditThumbnail() {
  thumbnailRequest?.abort();
  thumbnailRequest = undefined;
  if (editThumbnail.value) URL.revokeObjectURL(editThumbnail.value);
  editThumbnail.value = '';
}

function leaveEdit() {
  if (!parkedDraft) return;
  clearPendingAttachments();
  clearAttachmentErrors();
  clearEditThumbnail();
  pendingAttachments.value = parkedDraft.attachments;
  text.value = parkedDraft.content;
  replyTarget.value = parkedDraft.reply && !isDeleted(parkedDraft.reply.id) ? parkedDraft.reply : undefined;
  parkedDraft = undefined;
  editing.value = undefined;
  editError.value = '';
  void nextTick(() => { resizeMessageInput(); messageInput.value?.focus({ preventScroll: true }); });
}

async function saveEdit(original: ChatMessage) {
  const current = confirmed.value.find(row => row.id === original.id);
  if (!current || current.deleted || (current.editSequence ?? 0) !== (original.editSequence ?? 0)) {
    editError.value = '原消息已变化，请取消后重新修改。';
    return;
  }
  const item = pendingAttachments.value[0];
  if (item && (item.kind === 'STICKER' || item.recordingId !== undefined)) return;
  if (!text.value.trim() && !item && !keptAttachment.value) {
    openDelete(original);
    return;
  }
  if (text.value === original.content && !item && !removedAttachment.value) {
    leaveEdit();
    return;
  }
  saving.value = true;
  editError.value = '';
  try {
    const replacement = item
      ? { file: item.file, kind: item.sendOriginal ? 'FILE' as const : item.kind } : undefined;
    const updated = await editMessage(props.group.id, original, text.value, removedAttachment.value, replacement, selection.signal);
    if (disposed || editing.value !== original) return;
    applyEdits([updated]);
    leaveEdit();
  } catch (reason) {
    if (!disposed && editing.value === original) editError.value = reason instanceof Error ? reason.message : '修改失败，请重试。';
  } finally { saving.value = false; }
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
const initialLoadingHint = useLoadingHint(() => !initialLoaded.value && !messages.value.length && !pollError.value,
  props.switchingGroup ? 210 : undefined);
const historyLoadingHint = useLoadingHint(() => loadingOlder.value);
const attachmentPreparingHint = useLoadingHint(() => preparing.value);
const canSend = computed(() => !readOnly.value && !preparing.value && !saving.value
  && (text.value.trim().length > 0 || pendingAttachments.value.length > 0 || !!editing.value));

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

function rejectAttachment(item: PendingAttachment, message: string) {
  removePendingAttachment(item.id);
  attachmentErrors.value.push(message);
  scheduleAttachmentErrorDismissal();
}

function revokePreview(item: ComposerAttachment) {
  if (item.kind !== 'STICKER') item.imageRequest?.abort();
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

function addSticker(sticker: ChatSticker) {
  if (readOnly.value || saving.value || editing.value) return;
  clearAttachmentErrors();
  pendingAttachments.value.push({ id: crypto.randomUUID(), kind: 'STICKER', sticker, previewUrl: sticker.source });
  messageInput.value?.focus({ preventScroll: true });
}

async function prepareAttachment(item: PendingAttachment) {
  pendingAttachments.value.push(item);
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
  if (readOnly.value || saving.value) return;
  if (!files.length) return;
  clearAttachmentErrors();
  if (editing.value) {
    if (files.length > 1) {
      attachmentErrors.value.push('每条消息只能保留一个附件，请选择一个文件。');
      scheduleAttachmentErrorDismissal();
      return;
    }
    clearPendingAttachments();
  }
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
  return item.kind === 'STICKER' ? 'image' : chatMediaFormat(attachmentInfo(item))?.kind;
}

async function previewDraft(item: ComposerAttachment) {
  const { id, previewUrl } = item;
  if (item.kind !== 'STICKER') {
    pendingPreview.value = { id, previewUrl, attachment: attachmentInfo(item) };
    return;
  }
  try {
    const png = await readStickerPng(item.sticker, selection.signal);
    if (!pendingAttachments.value.includes(item)) return;
    pendingPreview.value = { id, previewUrl, attachment: {
      id, fileName: item.sticker.name + '.png', byteSize: png.size, contentType: png.type,
    } };
  } catch {
    if (pendingAttachments.value.includes(item)) messageActionError.value = '贴纸预览失败，请重试。';
  }
}
watch(() => props.recordingAttachment, async entry => {
  if (!entry) return;
  if (editing.value) {
    emit('recordingConsumed');
    messageActionError.value = '录像未添加，请先完成或取消修改，再分享录像。';
    return;
  }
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
  void enqueueFiles(files, !!editing.value);
}

function handlePaste(event: ClipboardEvent) {
  const clipboard = event.clipboardData;
  if (!clipboard?.files.length) return;
  event.preventDefault();
  const sticker = pastedSticker(clipboard);
  if (!sticker) void enqueueFiles([...clipboard.files], true);
  else if (editing.value) editError.value = '请先完成或取消修改，再粘贴贴纸。';
  else addSticker(sticker);
}

function handleDrop(event: DragEvent) {
  event.preventDefault();
  const files = [...event.dataTransfer?.files ?? []];
  if (files.length) void enqueueFiles(files, true);
}

function handleKeydown(event: KeyboardEvent) {
  if (event.isComposing || mentions.navigate(event)) return;
  if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) mentions.close();
  if (event.key === 'Escape' && editing.value) {
    event.stopPropagation();
    if (!saving.value) leaveEdit();
    return;
  }
  if (event.key === 'Escape' && replying.value) {
    event.stopPropagation();
    replyTarget.value = undefined;
    return;
  }
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    void submit(true);
  }
}

async function submit(restoreFocus = false) {
  if (!canSend.value) return;
  if (editing.value) return saveEdit(editing.value);
  if (replying.value && !replySupported.value) {
    replyNotice.value = '当前服务器不支持回复。取消引用后仍可发送正文。';
    return;
  }
  const queued = pendingAttachments.value;
  const content = text.value;
  const hasContent = content.trim().length > 0;
  const targets = mentions.targets();
  const groupId = props.group.id;
  const replyTo = replying.value;
  replyTarget.value = undefined;
  replyNotice.value = '';
  pendingAttachments.value = [];
  pendingPreview.value = null;
  text.value = '';
  clearAttachmentErrors();
  messageActionError.value = '';
  queued.forEach((draft, index) => {
    const reply = !hasContent && index === 0 ? replyTo : undefined;
    if (draft.kind === 'STICKER') {
      transfers.enqueue(groupId, { id: draft.id, kind: draft.kind, stickerId: draft.sticker.id }, reply);
      return;
    }
    draft.imageRequest?.abort();
    const attachment: DraftAttachment = draft.recordingId !== undefined
      ? { id: draft.id, recordingId: draft.recordingId, kind: 'FILE', file: draft.file, previewUrl: draft.previewUrl }
      : { id: draft.id, kind: draft.sendOriginal ? 'FILE' : draft.kind, file: draft.file, previewUrl: draft.previewUrl,
          previewSize: !draft.sendOriginal && draft.kind === 'IMAGE' ? draft.previewSize : undefined,
          thumbnail: draft.thumbnail, backgroundImage: !draft.sendOriginal && draft.backgroundImage };
    transfers.enqueue(groupId, attachment, reply);
  });
  if (hasContent) transfers.enqueue(groupId, content, replyTo, targets);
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
  const profile = synchronization.senderProfiles.get(message.senderUserId);
  if (message.senderDeletedAt || profile?.deletedAt) return defaultAvatar;
  if (message.senderUserId === props.user.id) return props.user.avatar;
  return members.value.get(message.senderUserId)?.avatar
    ?? (profile?.version === 'default' ? defaultAvatar : profile?.avatar ?? message.senderAvatar ?? '');
}

function replySummary(reply: ChatReply) {
  if (!reply.available) return '原消息已不可用';
  if (reply.type === 'TEXT' && reply.preview) return reply.preview;
  if (reply.type === 'STICKER') return stickerLabel(reply.preview);
  if (reply.type === 'IMAGE') return '图片';
  if (reply.fileName) return `文件 · ${reply.fileName}`;
  return '文件';
}

function draftReply(message: ChatMessage): ChatReply {
  return { id: message.id, available: true, senderNickname: senderName(message), type: message.type,
    preview: message.type === 'STICKER' ? message.content
      : message.type === 'TEXT' ? Array.from(message.content.trim().replace(/\s+/g, ' ')).slice(0, 120).join('') : null,
    fileName: message.attachment?.fileName ?? null, editedAt: message.editedAt, editSequence: message.editSequence };
}

function startReply(message: ChatMessage) {
  if (readOnly.value || saving.value) return;
  replyTarget.value = draftReply(message);
  replyNotice.value = '';
  messageInput.value?.focus({ preventScroll: true });
}

watch([() => props.noticeTarget, synchronized, () => props.reading, findingReply], ([target, ready, reading, busy]) => {
  if (!target || !ready || !reading || busy) return;
  emit('noticeConsumed');
  if (!isDeleted(target.messageId)) void jumpToRecord(target.messageId);
}, { flush: 'post' });

const unreadTarget = computed(() => props.readState?.priorityMessageId ?? props.readState?.unreadMessageIds[0]);

async function jumpToRecord(messageId?: string) {
  const id = messageId ?? unreadTarget.value;
  if (!id || findingReply.value) return;
  replyNotice.value = '';
  findingReply.value = true;
  try {
    let target = await scroll.jumpToMessage(id, true);
    for (let page = 0; !target && hasMore.value && page < HISTORY_JUMP_PAGE_LIMIT; page++) {
      if (loadingOlder.value) {
        replyNotice.value = '正在读取更早消息，请稍后再点一次。';
        return;
      }
      await loadOlder();
      if (disposed || document.visibilityState === 'hidden' || isDeleted(id)) return;
      // 翻页期间另一台设备可能已经读完，不能把当前页面拉回过期的未读位置。
      if (!messageId && id !== unreadTarget.value) return;
      if (historyError.value) { replyNotice.value = historyError.value; return; }
      target = await scroll.jumpToMessage(id, true);
    }
    if (disposed) return;
    if (!target) {
      replyNotice.value = hasMore.value && !isDeleted(id)
        ? '原消息还在更早的记录中，再点一次继续查找。' : '原消息已不可用。';
      return;
    }
    target.focus({ preventScroll: true });
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      target.animate([{ backgroundColor: 'var(--panel-soft)' }, { backgroundColor: 'transparent' }], { duration: 900 });
    }
  } finally { findingReply.value = false; }
}

const messageActions = useChatMessageActions(messages);

let chatSelectionDrag: AbortController | undefined;

function startChatSelection(event: PointerEvent) {
  cancelScrollFollow();
  chatSelectionDrag?.abort();
  messageActions.press(event);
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
      if (content.matches('.chat-reply-link, .chat-edited')) return false;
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
    if (message.content) lines.push(message.type === 'STICKER' ? stickerLabel(message.content) : message.content);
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

// 日期和系统提示已分隔对话，翻页或删除后按相邻的可见消息重新判断。
const messageBreaks = computed(() => messages.value.map((message, index, rows) => {
  const previous = rows[index - 1];
  if (!previous || localDateKey(previous.createdAt) !== localDateKey(message.createdAt)) return 'date';
  if (isChatSystemNotice(previous) || isChatSystemNotice(message)) return 'group';
  const gap = Date.parse(message.createdAt) - Date.parse(previous.createdAt);
  if (gap >= CONVERSATION_BREAK_MS) return 'pause';
  if (previous.senderUserId !== message.senderUserId || gap < 0 || gap > MESSAGE_GROUP_MAX_GAP_MS) return 'group';
  return 'continuation';
}));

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
  clearEditThumbnail();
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
      <div :ref="scroll.list" class="message-list" :class="{ 'own-on-right': ownMessagesRight, 'is-loaded': initialLoaded }"
        @scroll="messageActions.close(); onScroll()" @scrollend="onScrollEnd" @wheel="onWheel" @pointerdown="startChatSelection"
        @contextmenu="messageActions.open" @touchend="messageActions.finishTouch"
        @keydown="['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes($event.key) && cancelScrollFollow()">
        <div v-if="!initialLoaded && (pollError || initialLoadingHint)"
          class="chat-initial-state" :class="{ 'is-empty': !messages.length, 'is-switching': switchingGroup && !pollError }">
          <template v-if="pollError">
            <p class="chat-read-error" role="alert">{{ pollError }}</p>
            <button type="button" class="chat-retry" :disabled="refreshing" @click="retrySync">{{ refreshing ? '正在重试…' : '重新读取消息' }}</button>
          </template>
          <p v-else role="status">正在读取消息…</p>
        </div>
        <div v-else-if="initialLoaded && (hasMore || loadingOlder || historyError)" class="chat-history-state" :aria-busy="loadingOlder">
          <span v-if="historyLoadingHint" role="status">正在读取更早消息…</span>
          <template v-else-if="historyError">
            <span class="chat-history-error" role="alert">{{ historyError }}</span>
            <button type="button" class="chat-retry" @click="loadOlder">重试</button>
          </template>
          <button v-else type="button" class="chat-retry" :disabled="loadingOlder" @click="loadOlder">查看更早消息</button>
        </div>
        <p v-else-if="initialLoaded && !messages.length" class="chat-initial-state is-empty" role="status">还没有消息</p>
        <template v-for="(message, index) in messages" :key="message.id">
          <div v-if="messageBreaks[index] === 'date' || messageBreaks[index] === 'pause'"
            :class="messageBreaks[index] === 'date' ? 'chat-date-divider' : 'chat-time-divider'">
            <time :datetime="message.createdAt">{{ formatMessageDivider(message.createdAt, calendarNow, messageBreaks[index] === 'date') }}</time>
          </div>
          <article v-if="isChatSystemNotice(message)" class="chat-message chat-system-notice" :id="`chat-message-${message.id}`" :data-message-id="message.id" tabindex="-1">
            <span>{{ message.content }}</span>
          </article>
          <article v-else class="chat-message" :id="`chat-message-${message.id}`" :data-message-id="message.id"
            :data-transfer-status="message.attachment?.transferStatus" tabindex="-1"
            :class="{ 'is-editing': editing?.id === message.id, 'is-own': message.senderUserId === user.id, 'is-text': message.type === 'TEXT',
              'has-status-column': !compact, 'is-grouped': messageBreaks[index] === 'continuation' }">
            <template v-if="messageBreaks[index] !== 'continuation'">
              <img v-if="senderAvatar(message)" class="chat-message-avatar" :src="senderAvatar(message)" alt="" />
              <span v-else class="chat-message-avatar chat-message-initial">{{ senderName(message).slice(0, 1) }}</span>
            </template>
            <span v-else class="chat-message-avatar-placeholder" aria-hidden="true" />
            <div class="chat-message-body">
              <div v-if="messageBreaks[index] !== 'continuation'" class="chat-message-meta">
                <button v-if="message.senderDeletedAt" type="button" class="chat-historical-sender"
                  @click="showHistoricalProfile(message, $event.currentTarget as HTMLElement)">{{ senderName(message) }}</button>
                <strong v-else>{{ senderName(message) }}</strong>
                <ChatMessageTime v-if="compact" :value="message.createdAt" :now="calendarNow" />
              </div>
              <div class="chat-message-main">
                <button v-if="message.replyTo" type="button" class="chat-reply-quote chat-reply-link"
                  :aria-label="message.replyTo.available ? `跳到${message.replyTo.senderNickname}的原消息` : '原消息已不可用'"
                  :disabled="!message.replyTo.available" @click="jumpToRecord(message.replyTo.id)">
                  <strong v-if="message.replyTo.available">{{ message.replyTo.senderNickname }}</strong>
                  <span>{{ replySummary(message.replyTo) }}{{ message.replyTo.editedAt && Date.parse(message.replyTo.editedAt) > Date.parse(message.createdAt) ? ' · 原消息已修改' : '' }}</span><ChevronRight v-if="message.replyTo.available" :size="12" />
                </button>
                <!-- 旧附件消息可能带配文，新配文会作为独立文字消息发送。 -->
                <template v-if="message.type === 'STICKER'">
                  <img v-if="findSticker(message.content)" class="chat-sticker" :src="findSticker(message.content)?.source"
                    :alt="stickerLabel(message.content)" :title="findSticker(message.content)?.name" draggable="false" />
                  <span v-else>{{ stickerLabel(message.content) }}</span>
                </template>
                <MarkdownText v-else-if="message.content" class="chat-message-content" :content="message.content"
                  @link-error="messageActionError = '无法打开默认浏览器。'" />
                <ChatMessageTime v-if="message.editedAt" :value="message.editedAt" :now="calendarNow" edited />
                <ChatTransferStatus v-if="message.attachment?.transferStatus || ((compact || message.attachment) && transfers.outgoing.has(message.id))"
                  :group-id="group.id" :message="message" :job="transfers.outgoing.get(message.id)" @retry="transfers.retry" @dismiss="transfers.forget" />
                <ChatImage :key="message.attachment.id" v-else-if="message.type === 'IMAGE' && message.attachment" :group-id="group.id" :attachment-id="message.attachment.id"
                  :width="message.attachment.width ?? 420" :height="message.attachment.height ?? 236" :byte-size="message.attachment.byteSize" :alt="`${senderName(message)} 发送的图片`" @preview="(blob, thumbnail) => previewMedia(message, blob, thumbnail)" />
                <ChatFileMedia :key="message.attachment.id" v-else-if="message.type === 'FILE' && message.attachment" :group-id="group.id" :attachment="message.attachment"
                  :video-loading="viewedMedia?.id === message.id && videoPercent !== null" :video-percent="videoPercent ?? undefined" @preview="(blob, thumbnail) => previewMedia(message, blob, thumbnail)" />
                <small v-if="!compact && !message.attachment && transfers.outgoing.get(message.id)?.error"
                  class="chat-send-error" role="alert">{{ transfers.outgoing.get(message.id)?.error }}</small>
              </div>
            </div>
            <div v-if="!compact" class="chat-message-status">
              <ChatTransferStatus v-if="!message.attachment && transfers.outgoing.has(message.id)" inline-actions
                :group-id="group.id" :message="message" :job="transfers.outgoing.get(message.id)" @retry="transfers.retry" @dismiss="transfers.forget" />
              <time v-else :datetime="message.createdAt" :aria-label="formatFullMessageTime(message.createdAt)">{{ formatMessageClock(message.createdAt) }}</time>
            </div>
            <div class="chat-message-actions" :style="{ '--pending-actions': pendingActionCount(message) }">
              <ChatCopyButton v-if="message.type === 'TEXT' && message.content" :text="message.content" @copy-start="beginCopy"
                @copy-error="messageActionError = '复制失败，请选中正文后手动复制。'" />
              <ChatCopyButton v-else-if="!message.attachment?.transferStatus && !transfers.outgoing.has(message.id) && attachmentCopyTarget(message)"
                :target="attachmentCopyTarget(message)!"
                :write="signal => writeAttachment(message, signal)" @copy-start="beginCopy"
                @copy-error="messageActionError = $event || '复制附件失败，请重试。'" />
              <button v-if="replySupported && !message.attachment?.transferStatus && !transfers.outgoing.has(message.id)" type="button"
                class="chat-message-action chat-reply-action" :aria-label="`回复${senderName(message)}的消息`" title="回复" :disabled="!!editing" @click="startReply(message)">
                <ChatReplyIcon />
              </button>
              <template v-if="hasMoreActions(message) && !message.attachment?.transferStatus && !transfers.outgoing.has(message.id)">
                <button type="button" class="chat-message-action chat-more-action" aria-label="更多" title="更多"
                  :popovertarget="`chat-more-${message.id}`" :disabled="saving || (!!editing && !deletionSupported)"
                  @click.prevent="messageActions.openMore">
                  <Ellipsis :size="16" />
                </button>
                <div :id="`chat-more-${message.id}`" class="chat-more-menu">
                  <button v-if="canEdit(message)" type="button"
                    class="chat-message-action chat-edit-action" aria-label="修改消息" title="修改" :disabled="!!editing" @click="startEdit(message)">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                      stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M10 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5" />
                      <path d="m9 15 1-4 8-8a1.4 1.4 0 0 1 2 0l1 1a1.4 1.4 0 0 1 0 2l-8 8Z" />
                    </svg>
                  </button>
                  <button v-if="deletionSupported" type="button"
                    class="chat-message-action chat-delete-action" aria-label="删除消息" title="删除消息" :disabled="saving" @click="openDelete(message)">
                    <Trash2 :size="12" />
                  </button>
                </div>
              </template>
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
          <button v-if="showMessageJump && (messages.length || hasMore)" type="button" class="chat-jump" :aria-label="messageJumpLabel" @click="jumpToMessages">
            <MessageSquareText v-if="readState?.unreadCount" :size="13" /><ArrowDown v-else :size="13" />
            <span>{{ messageJumpLabel }}</span>
          </button>
        </Transition>
      </div>
    </div>
    <ChatComposerShell :group="group" :restricted="!!user.restrictionReason" @submit="submit()">
      <template #suggestions>
        <div v-if="mentionOptions.length" id="chat-mentions" class="chat-mentions menu-list" role="listbox" aria-label="选择要提及的成员">
          <button v-for="(member, index) in mentionOptions" :id="'chat-mention-' + index" :key="member.userId"
            type="button" role="option" tabindex="-1" :aria-selected="activeMention === index"
            @pointermove="activeMention = index" @pointerdown.prevent @click="mentions.choose(member)">
            <Avatar :src="member.avatar" :fallback-name="member.userId === 'all' ? '@' : member.nickname" />
            <span class="mention-name">{{ member.nickname }}</span>
          </button>
        </div>
      </template>
      <input ref="fileInput" type="file" hidden :multiple="!editing" @change="chooseFiles" />
      <div ref="composerViewport" class="composer-content">
        <div ref="composerContent">
          <div v-if="editing" class="chat-reply-quote chat-reply-draft">
            <strong>修改消息</strong>
            <span>{{ editing.content || editing.attachment?.fileName || '图片' }}</span>
            <button type="button" class="chat-reply-dismiss" aria-label="取消修改" title="取消修改（Esc）"
              :disabled="saving" @click="leaveEdit"><X :size="14" /></button>
          </div>
          <p v-if="editError" class="chat-edit-error" role="alert">{{ editError }}</p>
          <div v-if="replying" class="chat-reply-quote chat-reply-draft">
            <strong>回复 {{ replying.senderNickname }}</strong><span>{{ replySummary(replying) }}</span>
            <button type="button" class="chat-reply-dismiss" aria-label="取消回复" :disabled="saving" @click="replyTarget = undefined"><X :size="14" /></button>
          </div>
          <div v-if="pendingAttachments.length || keptAttachment" class="composer-attachments">
            <div v-if="keptAttachment" class="composer-attachment">
              <img v-if="editThumbnail" :src="editThumbnail" alt="" class="composer-edit-thumbnail" />
              <span class="composer-attachment-name">{{ keptAttachment.fileName || '图片' }}</span>
              <small>{{ formatAttachmentSize(keptAttachment.byteSize) }}</small>
              <button type="button" class="chat-edit-replace" :disabled="saving" @click="fileInput?.click()">
                {{ editing?.type === 'IMAGE' ? '换图' : '替换' }}
              </button>
              <button type="button" aria-label="移除原附件" :disabled="saving" @click="removedAttachment = true"><X :size="13" /></button>
            </div>
            <component v-for="row in attachmentRows" :key="row.key" :is="row.key === 'stickers' ? HorizontalScroll : 'div'"
              v-bind="row.key === 'stickers' ? { label: '待发送贴纸', centerKey: row.items.at(-1)?.id } : {}">
              <div v-for="item in row.items" :key="item.id" class="composer-attachment" :class="{ 'composer-sticker': item.kind === 'STICKER' }"
                :data-scroll-key="item.kind === 'STICKER' ? item.id : undefined">
                <button type="button" class="composer-attachment-preview"
                  :aria-label="item.kind === 'STICKER' ? '预览贴纸：' + item.sticker.name : '预览 ' + item.file.name"
                  :disabled="!attachmentKind(item) || !item.previewUrl"
                  @click="previewDraft(item)">
                  <RecordingThumbnail v-if="attachmentKind(item) === 'video'" class="composer-video-cover" :source="item.previewUrl" :disabled="!item.previewUrl" hide-unavailable />
                  <img v-else-if="attachmentKind(item) === 'image' && item.previewUrl" :key="item.previewUrl" :src="item.previewUrl" alt=""
                    :draggable="item.kind === 'STICKER' ? false : undefined" @error="($event.target as HTMLImageElement).hidden = true" />
                  <span class="composer-attachment-name">{{ item.kind === 'STICKER' ? item.sticker.name : item.file.name }}</span>
                </button>
                <template v-if="item.kind !== 'STICKER'">
                  <small>{{ formatAttachmentSize(item.file.size) }}</small>
                  <label v-if="item.optimizedImage" class="composer-original">
                    <input type="checkbox" :disabled="saving" :checked="item.sendOriginal" @change="selectOriginal(item, $event)" />发送原文件
                  </label>
                </template>
                <button type="button" :aria-label="item.kind === 'STICKER' ? '移除贴纸：' + item.sticker.name : '移除 ' + item.file.name"
                  :disabled="saving" @click="clearAttachmentErrors(); removePendingAttachment(item.id)"><X :size="13" /></button>
                <span v-if="item.kind !== 'STICKER' && item.originalSizeError" class="composer-attachment-error" role="alert">{{ item.originalSizeError }}</span>
              </div>
            </component>
          </div>
          <div v-if="attachmentErrors.length" class="composer-attachment composer-add-error">
            <div role="alert">
              <div v-for="(message, index) in attachmentErrors" :key="index">{{ message }}</div>
            </div>
            <button type="button" aria-label="关闭添加失败提示" @click="clearAttachmentErrors"><X :size="13" /></button>
          </div>
          <textarea ref="messageInput" v-model="text" aria-label="消息内容" maxlength="2000" rows="1" spellcheck="false" autocorrect="off" placeholder="发送消息" :readonly="saving"
            :aria-controls="mentionOptions.length ? 'chat-mentions' : undefined" :aria-activedescendant="mentionOptions.length ? 'chat-mention-' + activeMention : undefined"
            @input="resizeMessageInput(); if (mentionsEnabled) mentions.search($event)" @blur="mentions.close" @click="mentions.close" @keydown="handleKeydown" @paste="handlePaste" />
        </div>
      </div>
      <ChatStickerPicker :disabled="saving || !!editing" @select="addSticker" />
      <button type="button" aria-label="添加文件" :disabled="saving" @click="fileInput?.click()"><Plus :size="16" /></button>
      <button type="submit" :aria-label="editing ? '保存修改' : '发送消息'" :disabled="!canSend" :aria-busy="preparing || saving" :title="attachmentPreparingHint ? '正在准备附件…' : undefined">
        <LoaderCircle v-if="attachmentPreparingHint || saving" class="chat-pending-icon" :size="15" aria-hidden="true" />
        <Send v-else :size="15" />
      </button>
    </ChatComposerShell>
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
      :nickname="historicalSender?.senderNickname ?? ''" :avatar="historicalSender ? senderAvatar(historicalSender) : ''"
      :deleted-at="historicalSender?.senderDeletedAt" :signature="historicalProfile?.signature" status="OFFLINE" status-label="已注销"
      :loading="historicalLoading" :error="historicalError" :voice-seconds="historicalProfile?.sharedVoiceSeconds ?? null"
      @close="closeHistoricalProfile" @retry="historicalSender && historicalAnchor && showHistoricalProfile(historicalSender, historicalAnchor)" />
    <DialogTransition>
      <ChatMediaViewer v-if="pendingPreview" :key="pendingPreview.id" :group-id="group.id" :attachment="pendingPreview.attachment"
        :image-message="false" :local-source="pendingPreview.previewUrl" @close="pendingPreview = null" />
    </DialogTransition>
    <DialogTransition :defer-open="videoPercent !== null">
      <ChatMediaViewer v-if="viewedMedia?.attachment" :key="viewedMedia.id" :group-id="group.id" :attachment="viewedMedia.attachment"
        :image-message="viewedMedia.type === 'IMAGE'" :image-origin="imageOrigin" :preview-blob="viewedMediaBlob" :thumbnail="previewIsThumbnail" :inline-loading="videoPercent !== null"
        @progress="percent => { if (videoPercent !== null) videoPercent = percent; }" @ready="videoPercent = null" @close="closeMedia" />
    </DialogTransition>
  </section>
</template>
