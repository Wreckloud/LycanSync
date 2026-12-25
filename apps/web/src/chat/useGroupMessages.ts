import { nextTick, onScopeDispose, ref } from 'vue';
import { ApiRequestError, subscribeChat } from '../auth/authApi';
import { multiDeviceEnabled } from '../auth/multiDevice';
import type { AccountCache } from '../cache/localCache';
import { fileStates, findMessages, isChatSystemNotice, type ChatMessage, type ChatMessagePage, type ChatProgress } from './chatApi';
import { useChatSenders } from './useChatSenders';
import { messagePollDelay } from './messagePolling';
import type { useChatScroll } from './useChatScroll';

type MessageScroll = Pick<ReturnType<typeof useChatScroll>, 'list' | 'atBottom' | 'followingScroll' | 'unreadMessageIds'
  | 'scrollToBottom' | 'updateReadMessages' | 'preserveHistoryPosition' | 'finishHistoryLoad' | 'resetReadingPosition'>;
type CachedMessage = ChatMessage & { avatarFrom?: number };
type MessageCacheSnapshot = { progress?: ChatProgress; messages: CachedMessage[]; hasMore: boolean; deletionCursor?: number; editCursor?: number };

const emptyMembers = new Map<string, { avatar: string }>();
const MESSAGE_PAGE_SIZE = 30;
const MESSAGE_CACHE_LIMIT = 500;
const ACTIVE_TRANSFER_CHECK_MS = 2500;

function restoreCachedMessages(messages: CachedMessage[]): ChatMessage[] | null {
  if (!Array.isArray(messages) || messages.length > MESSAGE_CACHE_LIMIT) return null;
  const restored: ChatMessage[] = [];
  for (const message of messages) {
    if (!message || typeof message.id !== 'string' || typeof message.content !== 'string'
        || typeof message.senderUserId !== 'string' || typeof message.senderNickname !== 'string'
        || typeof message.createdAt !== 'string' || !Number.isFinite(Date.parse(message.createdAt))) return null;
    // 兼容旧快照的内嵌头像与下标引用，只保留消息，避免离线期间注销的头像重新出现。
    const { avatarFrom, senderAvatar, ...fields } = message;
    if (avatarFrom !== undefined && (!Number.isInteger(avatarFrom) || avatarFrom < 0 || avatarFrom >= restored.length
        || senderAvatar !== undefined || messages[avatarFrom].senderUserId !== fields.senderUserId
        || !messages[avatarFrom].senderAvatar)) return null;
    restored.push(fields);
  }
  return restored;
}

function isGroupAccessLost(reason: unknown) {
  return reason instanceof ApiRequestError && ((reason.status === 404 && reason.code === 'GROUP_NOT_FOUND')
    || (reason.status === 403 && reason.code === 'ACCESS_DENIED'));
}

function restoreSnapshot(cache: AccountCache, groupId: string, cached: MessageCacheSnapshot | null) {
  if (!cached) return null;
  const messages = restoreCachedMessages(cached.messages);
  if (!messages) {
    void cache.discard('messages', groupId);
    return null;
  }
  const progress = cached.progress?.membershipId && Number.isSafeInteger(cached.progress.syncCursor)
    && messages.every(row => Number.isSafeInteger(row.sequenceNumber) && Number.isSafeInteger(row.changeSequence))
    ? cached.progress : undefined;
  return { ...cached, messages, progress };
}

// 按下时只准备首屏。确认点击后由目标群接管请求，拖动或长按不保留先前的授权结果。
export function useGroupMessagePrefetch(cache: AccountCache) {
  async function loadFirstPage(groupId: string, signal: AbortSignal) {
    const cached = cache.peekMessages?.<MessageCacheSnapshot>(groupId) ?? await cache.read<MessageCacheSnapshot>('messages', groupId);
    signal.throwIfAborted();
    const snapshot = restoreSnapshot(cache, groupId, cached);
    // 旧协议需要先恢复历史，沿用原来的游标查询。
    const page = snapshot && !snapshot.progress ? undefined : await findMessages(groupId, snapshot?.progress, signal);
    return { snapshot, page };
  }

  function start(groupId: string) {
    const controller = new AbortController();
    // 请求可能先于松手结束。只有确认切群才交给原同步流程处理结果或报错。
    const result = loadFirstPage(groupId, controller.signal).catch((error: unknown) => ({ error }));
    return { groupId, controller, result, revision: cache.revision, expiry: setTimeout(cancel, 500) };
  }
  let pending: ReturnType<typeof start> | undefined;

  function cancel() {
    if (!pending) return;
    clearTimeout(pending.expiry);
    pending.controller.abort();
    pending = undefined;
  }

  function prepare(groupId: string) {
    cancel();
    pending = start(groupId);
  }

  function take(groupId: string) {
    if (!pending) return;
    if (pending.groupId !== groupId || pending.revision !== cache.revision) {
      cancel();
      return;
    }
    const request = pending;
    clearTimeout(request.expiry);
    pending = undefined;
    return request;
  }

  onScopeDispose(cancel);
  return { prepare, cancel, take };
}

// 随按群 ID 创建的 GroupChat 销毁，独占该群的请求、游标与缓存写入计时器。
export function useGroupMessages({ getGroupId, getUserId, getMembers = () => emptyMembers, cache, scroll, takePrefetch, onInitialLoad, onGroupAccessLost }: {
  getGroupId: () => string;
  getUserId: () => string;
  getMembers?: () => ReadonlyMap<string, { avatar: string }>;
  cache: AccountCache | null;
  takePrefetch?: ReturnType<typeof useGroupMessagePrefetch>['take'];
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
  const senders = useChatSenders(getGroupId(), getUserId(), getMembers, () => {
    messages.value = messages.value.map(closedSender);
    if (cachedHistory) cachedHistory.messages = cachedHistory.messages.map(closedSender);
    saveMessageCache();
  }, reason => {
    if (isGroupAccessLost(reason)) revokeAccess(getGroupId());
    else pollError.value = '暂时无法更新聊天头像，稍后自动重试。';
  });

  function closedSender(message: ChatMessage): ChatMessage {
    const deletedAt = senders.profiles.get(message.senderUserId)?.deletedAt;
    return deletedAt ? { ...message, senderAvatar: undefined, senderDeletedAt: deletedAt, senderNickname: '账号已注销' } : message;
  }

  let pollRequest: AbortController | null = null;
  let historyRequest: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let progress: ChatProgress | undefined;
  let streamSupported = false;
  let unsubscribe: (() => void) | undefined;
  let streamRetryAt = 0;
  let streamRevision = 0;
  let streamFailures = 0;
  let retryingGap = false;
  let pendingCache: MessageCacheSnapshot | undefined;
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
    if (current && (current.deleted || (current.changeSequence ?? 0) > (incoming.changeSequence ?? 0)
        || (current.editSequence ?? 0) > (incoming.editSequence ?? 0))) return current;
    const reply = current?.replyTo;
    if (reply && !reply.available && incoming.replyTo?.id === reply.id) return { ...incoming, replyTo: reply };
    if (reply?.available && incoming.replyTo?.available && reply.id === incoming.replyTo.id
        && (reply.editSequence ?? 0) > (incoming.replyTo.editSequence ?? 0)) {
      return { ...incoming, replyTo: reply };
    }
    return incoming;
  }

  function mergeEdit(message: ChatMessage, edits: Map<string, ChatMessage>): ChatMessage {
    if (message.deleted) return message;
    const update = edits.get(message.id);
    if (update && !isDeleted(message.id) && ((update.changeSequence ?? 0) > (message.changeSequence ?? 0)
        || (update.editSequence ?? 0) > (message.editSequence ?? 0))) {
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
    if (disposed || !updates.length) return;
    const edits = new Map(updates.map(message => [message.id, message]));
    if (historyRequest) for (const [id, message] of edits) {
      const previous = historyEdits.get(id);
      if ((previous?.changeSequence ?? previous?.editSequence ?? 0) < (message.changeSequence ?? message.editSequence ?? 0)) {
        historyEdits.set(id, message);
      }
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
    if (disposed || !ids.some(id => !isDeleted(id))) return;
    ids.forEach(id => deletedIds.add(id));
    messages.value = messages.value.map(redactDeleted);
    if (cachedHistory) cachedHistory.messages = cachedHistory.messages.map(redactDeleted);
    unreadMessageIds.value = unreadMessageIds.value.filter(id => !isDeleted(id));
    saveMessageCache();
  }

  function preparePage(incoming: ChatMessage[]) {
    applyDeletions(incoming.flatMap(message => message.deleted ? [message.id]
      : message.replyTo && !message.replyTo.available ? [message.replyTo.id] : []));
    senders.observe(incoming);
    return incoming.map(message => redactDeleted(closedSender(message)));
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
        if (isGroupAccessLost(reason)) {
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
    if (disposed) return 0;
    const known = new Set(messages.value.map((message) => message.id));
    const added = preparePage(incoming).filter((message) => {
      if (known.has(message.id)) return false;
      known.add(message.id);
      return true;
    });
    if (!added.length) return 0;
    messages.value = [...messages.value, ...added].sort(displayOrder);
    if (forceScroll || atBottom.value || followingScroll.value) void scrollToBottom(behavior, forceScroll);
    return added.length;
  }

  function displayOrder(a: ChatMessage, b: ChatMessage) {
    return (a.sequenceNumber ?? Number.MAX_SAFE_INTEGER) - (b.sequenceNumber ?? Number.MAX_SAFE_INTEGER);
  }

  function writeMessageCache() {
    if (pendingCache || cache?.revision !== cacheWriteRevision) return;
    // 本机回执可能越过尚未收到的消息，不能把这些尾部记录当作连续历史写入缓存。
    const confirmedThrough = progress?.syncCursor;
    const confirmedEnd = confirmedThrough !== undefined
      ? messages.value.filter(row => (row.sequenceNumber ?? Infinity) <= confirmedThrough).length
      : latestFetchedMessageId ? messages.value.findIndex(message => message.id === latestFetchedMessageId) + 1 : 0;
    if (!confirmedEnd && (!initialLoaded.value || messages.value.length)) return;
    const historyRoom = Math.max(0, MESSAGE_CACHE_LIMIT - confirmedEnd);
    const retainedHistory = historyRoom && cachedHistory ? cachedHistory.messages.slice(-historyRoom) : [];
    const recent = messages.value.slice(Math.max(0, confirmedEnd - MESSAGE_CACHE_LIMIT), confirmedEnd);
    void cache?.write('messages', getGroupId(), {
      messages: [...retainedHistory, ...recent].map(({ senderAvatar, ...message }) => message),
      hasMore: (cachedHistory?.hasMore ?? hasMore.value) || confirmedEnd + (cachedHistory?.messages.length ?? 0) > MESSAGE_CACHE_LIMIT,
      deletionCursor, editCursor, progress,
    });
  }

  function saveMessageCache() {
    if (!cache || cacheWriteTimer) return;
    cacheWriteRevision = cache.revision;
    // 连续消息合并落盘，切群时再补最后一份快照。
    cacheWriteTimer = setTimeout(() => { cacheWriteTimer = null; writeMessageCache(); }, 1_000);
  }

  function restoreHistory(cached: MessageCacheSnapshot, restored: ChatMessage[]) {
    // 只渲染最近一页，其余消息保留在快照，向上翻页时仍按服务端游标读取。
    const recent = restored.slice(-MESSAGE_PAGE_SIZE);
    if (restored.length > recent.length) {
      cachedHistory = { messages: restored.slice(0, -MESSAGE_PAGE_SIZE), hasMore: Boolean(cached.hasMore) };
    }
    const cachedIds = new Set(recent.map(message => message.id));
    const arriving = new Map(messages.value.map(row => [row.id, row]));
    messages.value = [...preparePage(recent).map(row => preserveNewerReply(row, arriving.get(row.id))),
      ...messages.value.filter(message => !cachedIds.has(message.id))].sort(displayOrder);
    hasMore.value = Boolean(cached.hasMore) || restored.length > recent.length;
    latestFetchedMessageId = recent.at(-1)?.id;
    restoringFromCache = Boolean(latestFetchedMessageId);
    if (Number.isSafeInteger(cached.editCursor)) editCursor = cached.editCursor;
    if (Number.isSafeInteger(cached.deletionCursor)) deletionCursor = cached.deletionCursor;
    initialLoaded.value = true;
    void scrollToBottom('auto', true);
  }

  // HTTP 补齐和推送共用这条入口。只有接在当前进度上的完整页才有权推进游标。
  function applySyncPage(page: ChatMessagePage): number | null {
    const { membershipId, syncCursor, fromSequence } = page;
    if (disposed || !membershipId || syncCursor == null || !Number.isSafeInteger(syncCursor)) return null;
    const snapshot = fromSequence == null;
    if (!snapshot && (progress?.membershipId !== membershipId || progress.syncCursor !== fromSequence
        || syncCursor < fromSequence || (page.moreChanges && syncCursor === fromSequence))) return null;
    if (page.messages.some(row => !Number.isSafeInteger(row.sequenceNumber)
        || !Number.isSafeInteger(row.changeSequence))) return null;
    retryingGap = false;
    if (pendingCache && !snapshot) restoreHistory(pendingCache, pendingCache.messages);
    pendingCache = undefined;
    if (snapshot) {
      cancelHistoryLoad();
      if (progress) {
        resetMessageHistory();
        void cache?.discard('messages', getGroupId());
      }
      cachedHistory = null;
      hasMore.value = page.hasMore;
    }
    const current = new Map(messages.value.map(row => [row.id, row]));
    if (snapshot) messages.value = messages.value.filter(row => (row.sequenceNumber ?? 0) > syncCursor);
    if (page.senderProfiles) senders.enable(messages.value);
    const rows = preparePage(page.messages);
    const added: ChatMessage[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      if (!snapshot && (current.has(row.id) || (row.sequenceNumber ?? 0) <= fromSequence)) continue;
      added.push(preserveNewerReply(row, current.get(row.id)));
    }
    if (added.length) messages.value = [...messages.value, ...added].sort(displayOrder);
    const updates = rows.filter(row => !row.deleted && (row.changeSequence ?? 0) > (row.sequenceNumber ?? 0));
    applyEdits(updates);
    progress = { membershipId, syncCursor };
    streamSupported = page.streamSupported === true;
    latestFetchedMessageId = undefined;
    restoringFromCache = false;
    initialLoaded.value = true;
    synchronized.value = !page.moreChanges;
    replySupported.value = page.replySupported === true;
    editSupported.value = deletionSupported.value = true;
    pollError.value = '';
    if (snapshot || rows.length) saveMessageCache();
    if (!snapshot && !multiDeviceEnabled()) {
      unreadMessageIds.value.push(...added.filter(row => !row.deleted && !isChatSystemNotice(row) && row.senderUserId !== getUserId())
        .map(row => row.id));
    }
    if (rows.some(row => row.attachment?.transferStatus === 'PENDING') || (!initialLoadNotified && !snapshot)) {
      nextStateCheck = 0;
      void refreshFileStates();
    }
    if (snapshot || (added.length && (atBottom.value || followingScroll.value))) {
      void scrollToBottom(snapshot ? 'auto' : 'smooth', snapshot);
    } else if (added.length) void nextTick(() => { if (!disposed) updateReadMessages(); });
    return rows.length;
  }

  async function refresh(wait = false) {
    if (disposed) return null;
    const cacheRevision = cache?.revision;
    const groupId = getGroupId();
    const prepared = !cacheLoaded ? takePrefetch?.(groupId) : undefined;
    pollRequest?.abort();
    const controller = prepared?.controller ?? new AbortController();
    pollRequest = controller;
    refreshing.value = true;
    const initial = !initialLoaded.value;
    try {
      let page: ChatMessagePage | undefined;
      if (!cacheLoaded && cache) {
        cacheLoaded = true;
        let snapshot;
        if (prepared) {
          const result = await prepared.result;
          if (controller.signal.aborted) return null;
          if ('error' in result) throw result.error;
          snapshot = result.snapshot;
          page = result.page;
        } else {
          const cached = cache.peekMessages?.<MessageCacheSnapshot>(groupId) ?? await cache.read<MessageCacheSnapshot>('messages', groupId);
          if (controller.signal.aborted) return null;
          snapshot = restoreSnapshot(cache, groupId, cached);
        }
        if (snapshot) {
          progress = snapshot.progress;
          // 新版缓存需先验证本次成员关系，旧服务器沿用原有的离线预览。
          if (progress) pendingCache = snapshot;
          else restoreHistory(snapshot, snapshot.messages);
        }
      }
      // 只有查询结果能推进轮询游标；本机发送成功不代表游标之前的其他消息已经读完。
      let latestId = latestFetchedMessageId;
      if (!page) {
        page = progress ? await findMessages(groupId, progress, controller.signal, wait)
          : await findMessages(groupId, latestId ? { afterMessageId: latestId } : undefined, controller.signal, wait,
          latestId ? deletionCursor ?? 0 : undefined, latestId ? editCursor ?? 0 : undefined);
      }
      if (controller.signal.aborted || disposed || pollRequest !== controller || getGroupId() !== groupId) return null;
      if (page.syncCursor != null) {
        let total = 0;
        while (true) {
          const count = applySyncPage(page);
          if (count === null) {
            // 单次乱序保留已确认位置重试；持续不匹配（例如服务端回退）再重新请求快照。
            if (retryingGap || page.syncCursor == null) resetMessageHistory();
            retryingGap = true;
            throw new Error('消息进度不连续，正在重新同步。');
          }
          total += count;
          if (!page.moreChanges) return total;
          page = await findMessages(groupId, progress, controller.signal);
          if (controller.signal.aborted || disposed || pollRequest !== controller || getGroupId() !== groupId) return null;
        }
      }
      if (progress) {
        // 服务端回退到旧版本时，重新建立旧协议的三个游标。
        resetMessageHistory();
        latestId = undefined;
      }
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
      if (page.senderProfiles) senders.enable(messages.value);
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
    stateRequest?.abort();
    clearTimeout(stateTimer);
    nextStateCheck = 0;
    hasMore.value = false;
    replySupported.value = false;
    editSupported.value = false;
    deletionSupported.value = false;
    deletionCursor = undefined;
    editCursor = undefined;
    deletedIds.clear();
    senders.reset();
    historyError.value = '';
    scroll.resetReadingPosition();
    messages.value = [];
    cachedHistory = null;
    pendingCache = undefined;
    stopStream();
    progress = undefined;
    latestFetchedMessageId = undefined;
    restoringFromCache = false;
    initialLoaded.value = false;
    synchronized.value = false;
  }

  function revokeAccess(groupId: string) {
    // 本实例只服务本次群成员关系，撤权后重连也不能恢复旧请求。
    disposed = true;
    if (cacheWriteTimer) clearTimeout(cacheWriteTimer);
    cacheWriteTimer = null;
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

  function stopStream() {
    streamRevision++;
    unsubscribe?.();
    unsubscribe = undefined;
  }

  function startStream() {
    if (!progress || !streamSupported || streamRetryAt > Date.now()) return false;
    const groupId = getGroupId();
    const revision = ++streamRevision;
    const receive = (page: ChatMessagePage | null) => {
      if (disposed || revision !== streamRevision || getGroupId() !== groupId) return;
      if (page && progress && page.membershipId === progress.membershipId && page.fromSequence != null) {
        streamFailures = 0;
        if (page.syncCursor != null && page.syncCursor <= progress.syncCursor) return;
        if (!page.moreChanges && applySyncPage(page) !== null) return;
      }
      // 无法确认连续性时只从本机已确认位置恢复，不能采信断开连接所见的最大序号。
      stopStream();
      streamFailures = Math.min(streamFailures + 1, 4);
      streamRetryAt = Date.now() + Math.min(30_000, 2_500 * 2 ** streamFailures) + Math.random() * 1_000;
      void pollMessages(true);
    };
    try {
      unsubscribe = subscribeChat(groupId, progress, receive);
    } catch {
      // 代理不支持升级时继续使用经过同样鉴权的 HTTP 等待。
      streamRetryAt = Date.now() + 30_000;
    }
    return !!unsubscribe;
  }

  async function pollMessages(immediate = false) {
    clearRefreshTimer();
    if (disposed || unsubscribe) return;
    const initial = !initialLoadNotified;
    const startedAt = Date.now();
    void refreshFileStates();
    // 断线后的第一次补查立即返回，空群也能及时结束错误提示。
    const added = await refresh(!immediate && !initial && !pollError.value && (progress !== undefined || synchronized.value));
    if (added === null || disposed || document.visibilityState === 'hidden') return;
    if (!pollError.value && startStream()) return;
    consecutiveEmptyPolls = pollError.value ? consecutiveEmptyPolls + 1 : 0;
    // 正常空响应已在服务器等待；异常提前返回时限速，避免代理或旧服务造成空转。
    if (pollError.value || (!initial && !immediate && added === 0 && Date.now() - startedAt < 1_000)) scheduleRefresh();
    else timer = setTimeout(() => void pollMessages(), 0);
  }

  function retryRefresh() {
    if (refreshing.value || disposed) return;
    consecutiveEmptyPolls = 0;
    stopStream();
    return pollMessages(true);
  }

  function refreshOnReconnect() {
    if (disposed) return;
    void senders.refresh();
    stopStream();
    streamRetryAt = 0;
    // 登记过的图片可能已经在消息游标之前，重连时也要核对附件状态。
    nextStateCheck = 0;
    if (document.visibilityState === 'hidden') return;
    consecutiveEmptyPolls = 0;
    void pollMessages(true);
  }

  function refreshOnActivation() {
    if (document.visibilityState === 'hidden') return;
    if (pollRequest && !pollRequest.signal.aborted) return;
    consecutiveEmptyPolls = 0;
    void pollMessages(true);
  }

  function handleVisibilityChange() {
    if (document.visibilityState === 'hidden') {
      clearRefreshTimer();
      stopStream();
      pollRequest?.abort();
      cancelHistoryLoad();
      return;
    }
    void senders.refresh();
    refreshOnActivation();
  }

  function refreshAfterSend() {
    consecutiveEmptyPolls = 0;
    scheduleRefresh();
  }

  onScopeDispose(() => {
    disposed = true;
    stopStream();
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

  return { messages, senderProfiles: senders.profiles, pollError, historyError, initialLoaded, synchronized, refreshing, loadingOlder, hasMore, replySupported,
    deletionSupported, editSupported, applyEdits, applyDeletions, isDeleted, redactDeleted, preserveNewerReply, refresh, loadOlder, appendMessages, pollMessages,
    retryRefresh, refreshAfterSend, refreshOnActivation, refreshOnReconnect, handleVisibilityChange };
}
