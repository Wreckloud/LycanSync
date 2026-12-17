import { nextTick, onScopeDispose, ref } from 'vue';
import { ApiRequestError } from '../auth/authApi';
import { multiDeviceEnabled } from '../auth/multiDevice';
import type { AccountCache } from '../cache/localCache';
import { fileStates, findMessages, isChatSystemNotice, type ChatMessage } from './chatApi';
import { messagePollDelay } from './messagePolling';
import type { useChatScroll } from './useChatScroll';

type MessageScroll = Pick<ReturnType<typeof useChatScroll>, 'list' | 'atBottom' | 'followingScroll' | 'unreadMessageIds'
  | 'scrollToBottom' | 'updateReadMessages' | 'preserveHistoryPosition' | 'finishHistoryLoad' | 'resetReadingPosition'>;
type CachedMessage = ChatMessage & { avatarFrom?: number };
type MessageCacheSnapshot = { messages: CachedMessage[]; hasMore: boolean; deletionCursor?: number; editCursor?: number };

const MESSAGE_PAGE_SIZE = 30;
const MESSAGE_CACHE_LIMIT = 500;
const ACTIVE_TRANSFER_CHECK_MS = 2500;

// 每条消息都带完整头像。截取快照后再建立引用，避免淘汰旧消息时丢失头像。
function compactMessageAvatars(messages: ChatMessage[]): CachedMessage[] {
  const previous = new Map<string, number>();
  return messages.map((message, index) => {
    if (!message.senderAvatar) return message;
    const avatarFrom = previous.get(message.senderUserId);
    if (avatarFrom !== undefined && messages[avatarFrom].senderAvatar === message.senderAvatar) {
      return { ...message, senderAvatar: undefined, avatarFrom };
    }
    previous.set(message.senderUserId, index);
    return message;
  });
}

function restoreCachedMessages(messages: CachedMessage[]): ChatMessage[] | null {
  if (!Array.isArray(messages) || messages.length > MESSAGE_CACHE_LIMIT) return null;
  const restored: ChatMessage[] = [];
  for (const message of messages) {
    if (!message || typeof message.id !== 'string' || typeof message.content !== 'string'
        || typeof message.senderUserId !== 'string' || typeof message.senderNickname !== 'string'
        || typeof message.createdAt !== 'string' || !Number.isFinite(Date.parse(message.createdAt))) return null;
    // 旧快照直接保存头像。新引用只能指向本快照中同一发送者的更早原值。
    if (message.avatarFrom === undefined) {
      restored.push(message);
      continue;
    }
    const { avatarFrom, ...fields } = message;
    if (!Number.isInteger(avatarFrom) || avatarFrom < 0 || avatarFrom >= restored.length || fields.senderAvatar !== undefined) return null;
    const source = messages[avatarFrom];
    if (source.senderUserId !== message.senderUserId || typeof source.senderAvatar !== 'string' || !source.senderAvatar) return null;
    restored.push({ ...fields, senderAvatar: source.senderAvatar });
  }
  return restored;
}

function isGroupAccessLost(reason: unknown) {
  return reason instanceof ApiRequestError && ((reason.status === 404 && reason.code === 'GROUP_NOT_FOUND')
    || (reason.status === 403 && reason.code === 'ACCESS_DENIED'));
}

// 随按群 ID 创建的 GroupChat 销毁，独占该群的请求、游标与缓存写入计时器。
export function useGroupMessages({ getGroupId, getUserId, cache, scroll, onInitialLoad, onGroupAccessLost }: {
  getGroupId: () => string;
  getUserId: () => string;
  cache: AccountCache | null;
  scroll: MessageScroll;
  onInitialLoad: (groupId: string) => void;
  onGroupAccessLost: (groupId: string) => void;
}) {
  const { list, atBottom, followingScroll, unreadMessageIds, scrollToBottom, updateReadMessages } = scroll;
  let cacheLoaded = false;
  let cachedHistory: { messages: ChatMessage[]; hasMore: boolean } | null = null;
  let restoringFromCache = false;
  let initialLoadNotified = false;
  let cacheWriteTimer: ReturnType<typeof setTimeout> | null = null;
  let cacheWriteRevision = cache?.revision;
  const messages = ref<ChatMessage[]>([]);
  const pollError = ref('');
  const historyError = ref('');
  const initialLoaded = ref(false);
  const synchronized = ref(false);
  const refreshing = ref(false);
  const loadingOlder = ref(false);
  const hasMore = ref(false);
  const replySupported = ref(false);
  const deletionSupported = ref(false);
  const editSupported = ref(false);
  let deletionCursor: number | undefined;
  let editCursor: number | undefined;
  // 历史请求在途时可能被修改通知超越，仅在这一页返回前保留差异。
  const historyEdits = new Map<string, ChatMessage>();
  const deletedIds = new Set<string>();
  const senderAvatars = new Map<string, string>();
  let pollRequest: AbortController | null = null;
  let historyRequest: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let latestFetchedMessageId: string | undefined;
  let consecutiveEmptyPolls = 0;
  let disposed = false;

  function isDeleted(id: string) { return deletedIds.has(id); }

  function discardAttachment(message: ChatMessage) {
    const attachment = message.attachment;
    if (attachment) {
      const groupId = getGroupId();
      const key = message.type === 'IMAGE' ? attachment.id : 'file:' + attachment.id;
      void cache?.discard('image', groupId, key);
      void cache?.discard('image', groupId, 'thumb:' + key);
      void cache?.discard('image', groupId, 'cover:' + attachment.id);
      void cache?.discard('video', groupId, attachment.id);
    }
  }

  // 回复本身与被引用的原消息可以分别修改，迟到的回复回执不能把引用退回旧版本。
  function preserveNewerReply(incoming: ChatMessage, current: ChatMessage | undefined): ChatMessage {
    const reply = current?.replyTo;
    if (reply?.available && incoming.replyTo?.available && reply.id === incoming.replyTo.id
        && (reply.editSequence ?? 0) > (incoming.replyTo.editSequence ?? 0)) {
      return { ...incoming, replyTo: reply };
    }
    return incoming;
  }

  function mergeEdit(message: ChatMessage, edits: Map<string, ChatMessage>): ChatMessage {
    if (message.deleted) return message;
    const update = edits.get(message.id);
    if (update && !isDeleted(message.id) && (update.editSequence ?? 0) > (message.editSequence ?? 0)) {
      if (message.attachment?.id !== update.attachment?.id) discardAttachment(message);
      message = preserveNewerReply(redactDeleted(update), message);
    }
    const reply = message.replyTo;
    const target = reply?.available && edits.get(reply.id);
    if (!target || !reply || !target.editedAt || isDeleted(target.id)
        || (reply.editSequence ?? 0) >= (target.editSequence ?? 0)) return message;
    return { ...message, replyTo: { ...reply, type: target.type, editedAt: target.editedAt, editSequence: target.editSequence,
      preview: Array.from(target.content.trim().replace(/\s+/g, ' ')).slice(0, 120).join(''),
      fileName: target.attachment?.fileName ?? null } };
  }

  function applyEdits(updates: ChatMessage[]) {
    if (!updates.length) return;
    const edits = new Map(updates.map(message => [message.id, message]));
    if (historyRequest) for (const [id, message] of edits) {
      if ((historyEdits.get(id)?.editSequence ?? 0) < (message.editSequence ?? 0)) historyEdits.set(id, message);
    }
    messages.value = messages.value.map(message => mergeEdit(message, edits));
    if (cachedHistory) cachedHistory.messages = cachedHistory.messages.map(message => mergeEdit(message, edits));
    saveMessageCache();
  }

  function redactDeleted(message: ChatMessage): ChatMessage {
    if (!message.deleted && isDeleted(message.id)) {
      discardAttachment(message);
      return { ...message, content: '', attachment: null, replyTo: null, deleted: true };
    }
    if (message.replyTo?.available && isDeleted(message.replyTo.id)) {
      return { ...message, replyTo: { id: message.replyTo.id, available: false, senderNickname: null, type: null, preview: null, fileName: null } };
    }
    return message;
  }

  function applyDeletions(ids: string[]) {
    if (!ids.some(id => !isDeleted(id))) return;
    ids.forEach(id => deletedIds.add(id));
    messages.value = messages.value.map(redactDeleted);
    if (cachedHistory) cachedHistory.messages = cachedHistory.messages.map(redactDeleted);
    unreadMessageIds.value = unreadMessageIds.value.filter(id => !isDeleted(id));
    saveMessageCache();
  }

  function preparePage(incoming: ChatMessage[]) {
    applyDeletions(incoming.filter(message => message.deleted).map(message => message.id));
    return incoming.map(message => {
      const visible = redactDeleted(message);
      if (!visible.senderAvatar) return visible;
      // 跨页和单条轮询也复用相同字符串，换头像后保留每条消息收到的实际内容。
      const avatar = senderAvatars.get(visible.senderUserId);
      if (avatar === visible.senderAvatar) return { ...visible, senderAvatar: avatar };
      senderAvatars.set(visible.senderUserId, visible.senderAvatar);
      return visible;
    });
  }

  let stateTimer: ReturnType<typeof setTimeout> | undefined;
  let stateRequest: AbortController | undefined;
  let nextStateCheck = 0;
  async function refreshFileStates() {
    if (disposed || document.visibilityState === 'hidden' || stateRequest || Date.now() < nextStateCheck) return;
    const pending = messages.value.filter(message => message.attachment?.transferStatus);
    if (!pending.length) return;
    nextStateCheck = Date.now() + (pending.some(message => message.attachment?.transferStatus === 'PENDING') ? ACTIVE_TRANSFER_CHECK_MS : 30_000);
    const controller = stateRequest = new AbortController();
    const groupId = getGroupId();
    try {
      for (let offset = 0; offset < pending.length; offset += 50) {
        const updates = await fileStates(groupId, pending.slice(offset, offset + 50).map(message => message.id), controller.signal);
        if (disposed || controller.signal.aborted || groupId !== getGroupId()) return;
        const byId = new Map(preparePage(updates).map(message => [message.id, message]));
        let changed = false;
        const refreshed = messages.value.map(message => {
          const updated = byId.get(message.id);
          const attachment = message.attachment;
          if (!attachment?.transferStatus || !updated) return message;
          if (updated.attachment?.transferStatus === attachment.transferStatus
            && updated.attachment.width === attachment.width && updated.attachment.height === attachment.height) return message;
          changed = true;
          return preserveNewerReply(updated, message);
        });
        if (changed) {
          messages.value = refreshed;
          saveMessageCache();
        }
      }
    } catch (reason) {
      if (!controller.signal.aborted && !disposed && groupId === getGroupId()) {
        if (reason instanceof ApiRequestError && reason.status === 404 && reason.code === 'GROUP_NOT_FOUND') {
          revokeAccess(groupId);
          return;
        }
        pollError.value = reason instanceof Error && reason.name !== 'TypeError' ? reason.message : '暂时无法更新文件状态。';
      }
    } finally {
      stateRequest = undefined;
      clearTimeout(stateTimer);
      if (!disposed) stateTimer = setTimeout(() => void refreshFileStates(), Math.max(0, nextStateCheck - Date.now()) + 1);
    }
  }

  function appendMessages(incoming: ChatMessage[], forceScroll = false, behavior: ScrollBehavior = 'smooth') {
    const known = new Set(messages.value.map((message) => message.id));
    const added = preparePage(incoming).filter((message) => {
      if (known.has(message.id)) return false;
      known.add(message.id);
      return true;
    });
    if (!added.length) return 0;
    messages.value = [...messages.value, ...added];
    if (forceScroll || atBottom.value || followingScroll.value) void scrollToBottom(behavior, forceScroll);
    return added.length;
  }

  function writeMessageCache() {
    if (cache?.revision !== cacheWriteRevision) return;
    const confirmedEnd = latestFetchedMessageId ? messages.value.findIndex(message => message.id === latestFetchedMessageId) + 1 : 0;
    if (!confirmedEnd && (!initialLoaded.value || messages.value.length)) return;
    const historyRoom = Math.max(0, MESSAGE_CACHE_LIMIT - confirmedEnd);
    const retainedHistory = historyRoom && cachedHistory ? cachedHistory.messages.slice(-historyRoom) : [];
    const recent = messages.value.slice(Math.max(0, confirmedEnd - MESSAGE_CACHE_LIMIT), confirmedEnd);
    void cache?.write('messages', getGroupId(), {
      messages: compactMessageAvatars([...retainedHistory, ...recent]),
      hasMore: (cachedHistory?.hasMore ?? hasMore.value) || confirmedEnd + (cachedHistory?.messages.length ?? 0) > MESSAGE_CACHE_LIMIT,
      deletionCursor, editCursor,
    });
  }

  function saveMessageCache() {
    if (!cache || cacheWriteTimer) return;
    cacheWriteRevision = cache.revision;
    // 连续消息合并落盘，切群时再补最后一份快照。
    cacheWriteTimer = setTimeout(() => { cacheWriteTimer = null; writeMessageCache(); }, 1_000);
  }

  async function refresh(wait = false) {
    if (disposed) return null;
    const cacheRevision = cache?.revision;
    pollRequest?.abort();
    const controller = new AbortController();
    pollRequest = controller;
    refreshing.value = true;
    const groupId = getGroupId();
    const initial = !initialLoaded.value;
    try {
      if (!cacheLoaded) {
        cacheLoaded = true;
        const warm = cache?.peekMessages?.<MessageCacheSnapshot>(groupId);
        const cached = warm ?? (cache ? await cache.read<MessageCacheSnapshot>('messages', groupId) : null);
        if (controller.signal.aborted || disposed || pollRequest !== controller) return null;
        const restored = cached && restoreCachedMessages(cached.messages);
        if (cached && restored) {
          // 只渲染最近一页，其余消息保留在快照，向上翻页时仍按服务端游标读取。
          const recent = restored.slice(-MESSAGE_PAGE_SIZE);
          if (restored.length > recent.length) {
            cachedHistory = { messages: restored.slice(0, -MESSAGE_PAGE_SIZE), hasMore: Boolean(cached.hasMore) };
          }
          const cachedIds = new Set(recent.map(message => message.id));
          messages.value = [...recent, ...messages.value.filter(message => !cachedIds.has(message.id))];
          hasMore.value = Boolean(cached.hasMore) || restored.length > recent.length;
          latestFetchedMessageId = recent.at(-1)?.id;
          restoringFromCache = Boolean(latestFetchedMessageId);
          if (Number.isSafeInteger(cached.editCursor)) editCursor = cached.editCursor;
          if (Number.isSafeInteger(cached.deletionCursor)) deletionCursor = cached.deletionCursor;
          initialLoaded.value = true;
          void scrollToBottom('auto', true);
        } else if (cached) { void cache?.discard('messages', groupId); }
      }
      // 只有查询结果能推进轮询游标；本机发送成功不代表游标之前的其他消息已经读完。
      let latestId = latestFetchedMessageId;
      let page = await findMessages(groupId, latestId ? { afterMessageId: latestId } : undefined, controller.signal, wait,
        latestId ? deletionCursor ?? 0 : undefined, latestId ? editCursor ?? 0 : undefined);
      if (controller.signal.aborted || disposed || pollRequest !== controller || getGroupId() !== groupId) return null;
      const catchingUp = restoringFromCache && page.messages.length >= MESSAGE_PAGE_SIZE;
      if (catchingUp && latestId && (!multiDeviceEnabled() || messages.value.length + page.messages.length > MESSAGE_CACHE_LIMIT)) {
        // 多端按页追赶至缓存上限，更早未读仍能从未读入口定位。旧端保持只恢复最近一页。
        page = await findMessages(groupId, undefined, controller.signal);
        if (controller.signal.aborted || disposed || pollRequest !== controller) return null;
        cancelHistoryLoad();
        historyError.value = '';
        // 缓存游标之前可能已加载更早的消息，整段换页时只保留它之后的本机回执。
        messages.value = messages.value.slice(messages.value.findIndex(message => message.id === latestId) + 1);
        cachedHistory = null;
        latestId = undefined;
      }
      restoringFromCache = !!latestId && catchingUp;
      synchronized.value = true;
      pollError.value = '';
      replySupported.value = page.replySupported === true;
      if (typeof page.editCursor === 'number') {
        editSupported.value = true;
        if (editCursor !== page.editCursor) saveMessageCache();
        editCursor = page.editCursor;
      }
      const previousDeletionCursor = deletionCursor;
      deletionSupported.value = typeof page.deletionCursor === 'number';
      deletionCursor = page.deletionCursor ?? undefined;
      applyDeletions(page.deletedMessageIds ?? []);
      const edits = preparePage(page.editedMessages ?? []);
      const snapshot = preparePage(page.messages);
      if (previousDeletionCursor !== deletionCursor) saveMessageCache();
      if (!latestId) {
        hasMore.value = page.hasMore;
        initialLoaded.value = true;
      }
      // 空长轮询只确认游标仍有效，不重建列表触发整段消息渲染。
      const changes = edits.length + (page.deletedMessageIds?.length ?? 0);
      if (!initial && latestId && !snapshot.length) {
        applyEdits(edits);
        return changes;
      }
      // 历史或轮询可能晚于本机发送返回；游标之后先按服务端顺序合并，再补上快照之后发出的消息。
      const currentById = new Map(messages.value.map(message => [message.id, message]));
      const snapshotIds = new Set(page.messages.map((message) => message.id));
      const prefixEnd = latestId ? messages.value.findIndex((message) => message.id === latestId) + 1 : 0;
      const prefix = messages.value.slice(0, prefixEnd);
      const known = new Set(prefix.map((message) => message.id));
      // 游标之前的重复响应不能再次插入，游标之后仍按快照顺序纠正本机消息的位置。
      const orderedPage = snapshot.filter((message) => {
        if (known.has(message.id)) return false;
        known.add(message.id);
        return true;
      }).map(message => {
        // 上传回执可能比登记时的轮询快照先到，已就绪的附件不能退回上传中。
        const current = currentById.get(message.id);
        if (current && (current.editSequence ?? 0) > (message.editSequence ?? 0)) return current;
        if (message.attachment?.transferStatus && current?.attachment && !current.attachment.transferStatus) return current;
        return preserveNewerReply(message, current);
      });
      const newMessages = orderedPage.filter((message) => !currentById.has(message.id));
      // 历史失败附件按低频检查，新上传不能沿用它的等待时间。
      if (nextStateCheck > Date.now() + ACTIVE_TRANSFER_CHECK_MS
          && newMessages.some(message => message.attachment?.transferStatus === 'PENDING')) nextStateCheck = 0;
      const added = newMessages.length;
      messages.value = [...prefix, ...orderedPage,
        ...messages.value.slice(prefixEnd).filter((message) => !snapshotIds.has(message.id))];
      applyEdits(edits);
      latestFetchedMessageId = page.messages.at(-1)?.id ?? latestId;
      if ((added || initial) && cache?.revision === cacheRevision) saveMessageCache();
      if (!initial && !multiDeviceEnabled()) {
        unreadMessageIds.value.push(...newMessages.filter(message => !message.deleted && !isChatSystemNotice(message) && message.senderUserId !== getUserId())
          .map(message => message.id));
      }
      if (added && (initial || atBottom.value || followingScroll.value)) void scrollToBottom(initial ? 'auto' : 'smooth', initial);
      else if (added) {
        await nextTick();
        if (!disposed) updateReadMessages();
      }
      return added + changes;
    } catch (reason) {
      if (controller.signal.aborted || disposed || pollRequest !== controller) return null;
      pollError.value = reason instanceof Error && reason.name !== 'TypeError' ? reason.message : '暂时无法同步群聊消息。';
      if (isGroupAccessLost(reason)) {
        revokeAccess(groupId);
        return null;
      }
      if (reason instanceof ApiRequestError && reason.status === 400) resetMessageHistory();
      return 0;
    } finally {
      if (pollRequest === controller) {
        pollRequest = null;
        refreshing.value = false;
        if (!initialLoadNotified && !disposed && !controller.signal.aborted) {
          initialLoadNotified = true;
          onInitialLoad(groupId);
        }
      }
    }
  }

  function cancelHistoryLoad() {
    historyEdits.clear();
    historyRequest?.abort();
    historyRequest = null;
    loadingOlder.value = false;
    scroll.finishHistoryLoad();
  }

  function resetMessageHistory() {
    // 未完成的历史请求不能重新填回失效的消息快照。
    cancelHistoryLoad();
    hasMore.value = false;
    replySupported.value = false;
    editSupported.value = false;
    deletionSupported.value = false;
    deletionCursor = undefined;
    editCursor = undefined;
    deletedIds.clear();
    senderAvatars.clear();
    historyError.value = '';
    scroll.resetReadingPosition();
    messages.value = [];
    cachedHistory = null;
    latestFetchedMessageId = undefined;
    restoringFromCache = false;
    initialLoaded.value = false;
    synchronized.value = false;
  }

  function revokeAccess(groupId: string) {
    // 本实例只服务本次群成员关系，撤权后重连也不能恢复旧请求。
    disposed = true;
    clearRefreshTimer();
    clearTimeout(stateTimer);
    stateRequest?.abort();
    pollRequest?.abort();
    resetMessageHistory();
    onGroupAccessLost(groupId);
  }

  async function loadOlder() {
    const cacheRevision = cache?.revision;
    const cursor = messages.value[0]?.id;
    if (!list.value || !cursor || !initialLoaded.value || !hasMore.value || loadingOlder.value || disposed) return;
    const controller = new AbortController();
    historyRequest = controller;
    loadingOlder.value = true;
    historyError.value = '';
    atBottom.value = false;
    const groupId = getGroupId();
    try {
      const page = await findMessages(groupId, { beforeMessageId: cursor }, controller.signal);
      if (controller.signal.aborted || disposed || historyRequest !== controller || getGroupId() !== groupId) return;
      const known = new Set(messages.value.map((message) => message.id));
      const older = preparePage(page.messages).filter((message) => {
        if (known.has(message.id)) return false;
        known.add(message.id);
        return true;
      });
      hasMore.value = page.hasMore && older.length > 0;
      if (cachedHistory) {
        // 历史以服务端返回为准，只保留仍与最早可见消息连续的缓存前缀。
        const overlap = hasMore.value ? cachedHistory.messages.findIndex(message => message.id === older[0].id) : -1;
        cachedHistory = overlap > 0 ? { ...cachedHistory, messages: cachedHistory.messages.slice(0, overlap) } : null;
        if (!older.length && cache?.revision === cacheRevision) saveMessageCache();
      }
      if (!older.length) return;
      const restorePosition = scroll.preserveHistoryPosition();
      messages.value = [...older.map(message => mergeEdit(message, historyEdits)), ...messages.value];
      if (cache?.revision === cacheRevision) saveMessageCache();
      await nextTick();
      if (controller.signal.aborted || disposed) return;
      restorePosition();
    } catch (reason) {
      if (!controller.signal.aborted && !disposed && historyRequest === controller) {
        if (isGroupAccessLost(reason)) revokeAccess(groupId);
        else historyError.value = reason instanceof Error ? reason.message : '无法读取更早消息';
      }
    } finally {
      if (historyRequest === controller) {
        historyEdits.clear();
        historyRequest = null;
        loadingOlder.value = false;
        scroll.finishHistoryLoad();
      }
    }
  }

  function clearRefreshTimer() {
    if (timer) clearTimeout(timer);
    timer = null;
  }

  function scheduleRefresh() {
    clearRefreshTimer();
    if (disposed || document.visibilityState === 'hidden') return;
    timer = setTimeout(() => void pollMessages(), messagePollDelay(consecutiveEmptyPolls));
  }

  async function pollMessages() {
    clearRefreshTimer();
    const initial = !initialLoadNotified;
    const startedAt = Date.now();
    void refreshFileStates();
    // 断线后的第一次补查立即返回，空群也能及时结束错误提示。
    const added = await refresh(!initial && !pollError.value);
    if (added === null || disposed || document.visibilityState === 'hidden') return;
    consecutiveEmptyPolls = pollError.value ? consecutiveEmptyPolls + 1 : 0;
    // 正常空响应已在服务器等待；异常提前返回时限速，避免代理或旧服务造成空转。
    if (pollError.value || (!initial && added === 0 && Date.now() - startedAt < 1_000)) scheduleRefresh();
    else timer = setTimeout(() => void pollMessages(), 0);
  }

  function retryRefresh() {
    if (refreshing.value || disposed) return;
    consecutiveEmptyPolls = 0;
    return pollMessages();
  }

  function refreshOnReconnect() {
    if (disposed) return;
    // 登记过的图片可能已经在消息游标之前，重连时也要核对附件状态。
    nextStateCheck = 0;
    if (document.visibilityState === 'hidden') return;
    consecutiveEmptyPolls = 0;
    void pollMessages();
  }

  function refreshOnActivation() {
    if (document.visibilityState === 'hidden') return;
    if (pollRequest && !pollRequest.signal.aborted) return;
    consecutiveEmptyPolls = 0;
    void pollMessages();
  }

  function handleVisibilityChange() {
    if (document.visibilityState === 'hidden') {
      clearRefreshTimer();
      pollRequest?.abort();
      cancelHistoryLoad();
      return;
    }
    refreshOnActivation();
  }

  function refreshAfterSend() {
    consecutiveEmptyPolls = 0;
    scheduleRefresh();
  }

  onScopeDispose(() => {
    disposed = true;
    stateRequest?.abort();
    clearTimeout(stateTimer);
    if (cacheWriteTimer) {
      clearTimeout(cacheWriteTimer);
      cacheWriteTimer = null;
      writeMessageCache();
    }
    pollRequest?.abort();
    historyEdits.clear();
    historyRequest?.abort();
    historyRequest = null;
    clearRefreshTimer();
  });

  return { messages, pollError, historyError, initialLoaded, synchronized, refreshing, loadingOlder, hasMore, replySupported,
    deletionSupported, editSupported, applyEdits, applyDeletions, isDeleted, redactDeleted, preserveNewerReply, refresh, loadOlder, appendMessages, pollMessages,
    retryRefresh, refreshAfterSend, refreshOnActivation, refreshOnReconnect, handleVisibilityChange };
}
