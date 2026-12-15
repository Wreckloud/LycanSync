import { computed, nextTick, onScopeDispose, ref } from 'vue';
import type { UnreadSnapshot } from './useChatActivity';
import { useChatReadProgress } from './useChatReadProgress';

export function useChatScroll(loadOlder: () => void, reading?: {
  getSnapshot: () => UnreadSnapshot | undefined;
  canRead: () => boolean;
  locate: (id: string) => Promise<void>;
}) {
  const atBottom = ref(true);
  const followingScroll = ref(false);
  const unreadMessageIds = ref<string[]>([]);
  const unseenMessages = computed(() => reading?.getSnapshot()?.unreadCount ?? unreadMessageIds.value.length);
  const progress = reading && useChatReadProgress(reading.getSnapshot, reading.canRead);
  const returningToLatest = ref(false);
  const moreThanScreenAway = ref(false);
  const list = ref<HTMLElement | null>(null);
  const HISTORY_TOP_THRESHOLD = 80;
  const RETURN_SCROLL_THRESHOLD = 48;
  let lastScrollTop = 0;
  let downwardScrollDistance = 0;
  let jumpingToMessage = false;
  let layoutObserver: ResizeObserver | undefined;
  let previousListHeight: number | undefined;
  let previousListWidth = 0;
  let previousTopPadding = 0;
  let layoutScrollRemainder = 0;
  let sidebarAnchor: { message: HTMLElement; offset: number } | undefined;
  let disposed = false;
  let scrollPreference = window.matchMedia('(prefers-reduced-motion: reduce)');

  const showMessageJump = computed(() => !followingScroll.value && (unseenMessages.value > 0
    || (!atBottom.value && returningToLatest.value && moreThanScreenAway.value)));
  const messageJumpLabel = computed(() => unseenMessages.value
    ? `${unseenMessages.value} 条新消息` : '回到最新');
  function isAtBottom() {
    const element = list.value;
    return !element || element.scrollHeight - element.scrollTop - element.clientHeight < 40;
  }

  async function scrollToBottom(behavior: ScrollBehavior = 'smooth', force = false) {
    await nextTick();
    if (disposed || (!force && !atBottom.value && !followingScroll.value)) return;
    const element = list.value;
    if (!element) return;
    const reduce = scrollPreference?.matches;
    sidebarAnchor = undefined;
    layoutScrollRemainder = 0;
    jumpingToMessage = false;
    downwardScrollDistance = 0;
    returningToLatest.value = false;
    followingScroll.value = !reduce && behavior === 'smooth'
      && element.scrollHeight - element.clientHeight - element.scrollTop > 1;
    element.scrollTo({ top: element.scrollHeight, behavior: reduce ? 'auto' : behavior });
    // 发起滚动不代表已读到最新；中途停止时必须保留尚未看到的计数。
    atBottom.value = isAtBottom();
    if (atBottom.value) updateReadMessages();
    lastScrollTop = element.scrollTop;
  }

  function updateReadMessages() {
    const element = list.value;
    if (!element || followingScroll.value || jumpingToMessage || document.visibilityState === 'hidden') return;
    if (reading?.getSnapshot()) {
      const bounds = visibleMessageBounds(element);
      if (bounds.top >= bounds.bottom) return;
      progress?.observe(id => {
        const message = messageElement(element, id);
        if (!message || message.hasAttribute('data-transfer-status') || message.classList.contains('chat-system-notice')) return false;
        const rect = message.getBoundingClientRect();
        const visibleHeight = Math.min(bounds.bottom, rect.bottom) - Math.max(bounds.top, rect.top);
        return visibleHeight > 0 && visibleHeight >= Math.min(16, rect.height);
      });
      return;
    }
    if (!unreadMessageIds.value.length) return;
    if (isAtBottom()) { unreadMessageIds.value = []; return; }
    const bounds = visibleMessageBounds(element);
    const remaining = unreadMessageIds.value.filter(id => {
      const message = messageElement(element, id);
      if (!message) return true;
      const rect = message.getBoundingClientRect();
      return rect.top >= bounds.bottom || rect.bottom <= bounds.top;
    });
    if (remaining.length !== unreadMessageIds.value.length) unreadMessageIds.value = remaining;
  }

  function messageElement(element: HTMLElement, id: string) {
    const message = element.ownerDocument.getElementById(`chat-message-${id}`);
    return message && element.contains(message) ? message : null;
  }

  function visibleMessageBounds(element: HTMLElement) {
    const bounds = element.getBoundingClientRect();
    const overlay = element.parentElement?.closest('.group-main')?.querySelector<HTMLElement>('.voice-panel');
    const top = Math.max(bounds.top, overlay?.getBoundingClientRect().bottom ?? bounds.top);
    return { top: Math.min(top, bounds.bottom), bottom: bounds.bottom };
  }

  function preserveSidebarPosition() {
    sidebarAnchor = undefined;
    const element = list.value;
    if (!element || atBottom.value || followingScroll.value || jumpingToMessage) return;
    const { top, bottom } = visibleMessageBounds(element);
    if (top >= bottom) return;
    const middle = (top + bottom) / 2;
    for (const message of element.querySelectorAll<HTMLElement>('[data-message-id]')) {
      const rect = message.getBoundingClientRect();
      if (rect.top >= middle) break;
      if (rect.bottom <= top) continue;
      // 顶部露出的上一条消息只剩很短一截时，以读区上半部的第一条完整消息为准。
      sidebarAnchor = { message, offset: rect.top - top };
      if (rect.top >= top || rect.bottom >= middle) break;
    }
  }

  function syncChatLayout() {
    const element = list.value;
    if (disposed || !element || !layoutObserver) return false;
    const conversation = element.closest('.group-conversation');
    const owner = element.ownerDocument.defaultView!;
    const listBounds = element.getBoundingClientRect();
    const offset = conversation ? listBounds.top - conversation.getBoundingClientRect().top : 0;
    element.style.setProperty('--chat-list-offset', `${offset}px`);
    const padding = Number.parseFloat(owner.getComputedStyle(element).paddingTop);
    const height = element.clientHeight;
    const width = listBounds.width;
    const previousHeight = previousListHeight;
    const widthChanged = width !== previousListWidth;
    const paddingDelta = padding - previousTopPadding;
    previousListHeight = height;
    previousListWidth = width;
    previousTopPadding = padding;
    if (previousHeight === undefined) { lastScrollTop = element.scrollTop; return false; }
    if (!widthChanged && height === previousHeight && Math.abs(paddingDelta) < 0.01) return false;
    // 输入框收起与新消息滚动可同时进行，不能用位置补偿打断正在跟随最新消息的滚动。
    if (followingScroll.value) {
      void scrollToBottom('smooth', true);
      return true;
    }
    const maxScrollTop = element.scrollHeight - height;
    let target = atBottom.value ? maxScrollTop : lastScrollTop + layoutScrollRemainder + paddingDelta + previousHeight - height;
    if (widthChanged && sidebarAnchor && element.contains(sidebarAnchor.message)) {
      // 侧栏开合会改变前面消息的换行。当前消息变短时，最多滚到这条消息的末尾。
      const rect = sidebarAnchor.message.getBoundingClientRect();
      const anchorOffset = Math.max(sidebarAnchor.offset, 1 - rect.height);
      target = element.scrollTop + rect.top - visibleMessageBounds(element).top - anchorOffset;
    }
    const clampedTarget = Math.max(0, Math.min(maxScrollTop, target));
    element.scrollTop = clampedTarget;
    // 覆盖层缩小时可能触顶。保留达到边界前的补偿量，拖回时才能回到原阅读位置。
    layoutScrollRemainder = (widthChanged || height !== previousHeight ? clampedTarget : target) - element.scrollTop;
    lastScrollTop = element.scrollTop;
    atBottom.value = Math.abs(layoutScrollRemainder) < 1 && isAtBottom();
    const bounds = visibleMessageBounds(element);
    moreThanScreenAway.value = element.scrollHeight - element.scrollTop - height > bounds.bottom - bounds.top;
    updateReadMessages();
    return true;
  }

  async function jumpToMessages() {
    const target = reading?.getSnapshot()?.unreadMessageIds[0];
    if (target && reading) {
      await reading.locate(target);
      if (!disposed && target === reading.getSnapshot()?.unreadMessageIds[0]) await jumpToMessage(target, true);
      return;
    }
    const firstUnread = unreadMessageIds.value[0];
    if (!firstUnread) { await scrollToBottom('smooth', true); return; }
    await jumpToMessage(firstUnread);
  }

  async function jumpToMessage(id: string, showReturn = false) {
    await nextTick();
    const element = list.value;
    if (disposed || !element) return;
    const target = messageElement(element, id);
    if (!target) return;
    sidebarAnchor = undefined;
    layoutScrollRemainder = 0;
    // 仅滚动消息容器，不能让整个页面或语音覆盖区一起移动。
    const top = Math.max(0, Math.min(element.scrollHeight - element.clientHeight,
      element.scrollTop + target.getBoundingClientRect().top - visibleMessageBounds(element).top));
    followingScroll.value = false;
    downwardScrollDistance = 0;
    returningToLatest.value = showReturn;
    if (showReturn) {
      const bounds = visibleMessageBounds(element);
      moreThanScreenAway.value = element.scrollHeight - top - element.clientHeight > bounds.bottom - bounds.top;
    }
    jumpingToMessage = !scrollPreference?.matches && Math.abs(top - element.scrollTop) > 1;
    element.scrollTo({ top, behavior: scrollPreference?.matches ? 'auto' : 'smooth' });
    atBottom.value = isAtBottom();
    lastScrollTop = element.scrollTop;
    if (!jumpingToMessage) updateReadMessages();
    return target;
  }

  function onScroll() {
    const element = list.value;
    if (!element) return;
    if (syncChatLayout()) return;
    const scrollDelta = element.scrollTop - lastScrollTop;
    if (scrollDelta !== 0) {
      layoutScrollRemainder = 0;
      sidebarAnchor = undefined;
    }
    const movingUp = scrollDelta < -1;
    lastScrollTop = element.scrollTop;
    // 自动跟随期间不把中途的位置当作主动翻历史，避免“回到最新”短暂闪现。
    if (followingScroll.value || jumpingToMessage) return;
    // 同方向累计一小段距离再展示，忽略触控板细小回弹；未读入口不受此门槛影响。
    if (movingUp) downwardScrollDistance = 0;
    else if (scrollDelta > 0) downwardScrollDistance += scrollDelta;
    // 即时定位后浏览器还会派发零位移滚动，保留这次定位的「回到最新」。
    if (scrollDelta !== 0) returningToLatest.value = downwardScrollDistance >= RETURN_SCROLL_THRESHOLD;
    const bounds = visibleMessageBounds(element);
    moreThanScreenAway.value = element.scrollHeight - element.scrollTop - element.clientHeight > bounds.bottom - bounds.top;
    atBottom.value = Math.abs(layoutScrollRemainder) < 1 && isAtBottom();
    updateReadMessages();
    if (movingUp && element.scrollTop <= HISTORY_TOP_THRESHOLD) loadOlder();
  }

  function onScrollEnd() {
    syncChatLayout();
    const element = list.value;
    if (followingScroll.value && element && element.scrollHeight - element.clientHeight - element.scrollTop > 1) {
      void scrollToBottom('smooth', true);
      return;
    }
    followingScroll.value = false;
    jumpingToMessage = false;
    atBottom.value = Math.abs(layoutScrollRemainder) < 1 && isAtBottom();
    updateReadMessages();
  }

  function stopAnimatedScroll() {
    const element = list.value;
    if (!scrollPreference?.matches || !element) return;
    followingScroll.value = false;
    jumpingToMessage = false;
    element.scrollTo({ top: element.scrollTop, behavior: 'auto' });
    onScrollEnd();
  }

  function onWheel(event: WheelEvent) {
    sidebarAnchor = undefined;
    layoutScrollRemainder = 0;
    if (jumpingToMessage || event.deltaY < 0) cancelScrollFollow();
    if (event.deltaY < 0 && list.value && list.value.scrollTop <= HISTORY_TOP_THRESHOLD) loadOlder();
  }

  function cancelScrollFollow() {
    sidebarAnchor = undefined;
    layoutScrollRemainder = 0;
    followingScroll.value = false;
    jumpingToMessage = false;
  }

  function preserveHistoryPosition() {
    const element = list.value;
    if (!element) return () => {};
    // 日期分割线会随历史插入变化，优先保持当前可见消息的位置。
    const bounds = visibleMessageBounds(element);
    const anchor = [...element.querySelectorAll<HTMLElement>('[data-message-id]')]
      .find(message => message.getBoundingClientRect().bottom > bounds.top);
    const anchorTop = anchor?.getBoundingClientRect().top;
    const previousHeight = element.scrollHeight;
    const previousTop = element.scrollTop;
    return () => {
      if (disposed || list.value !== element) return;
      if (anchor && anchorTop !== undefined) element.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
      else element.scrollTop = previousTop + element.scrollHeight - previousHeight;
      layoutScrollRemainder = 0;
      lastScrollTop = element.scrollTop;
    };
  }

  function finishHistoryLoad() { atBottom.value = isAtBottom(); }

  function resetReadingPosition() {
    cancelScrollFollow();
    unreadMessageIds.value = [];
    downwardScrollDistance = 0;
    returningToLatest.value = false;
    moreThanScreenAway.value = false;
    atBottom.value = true;
  }

  function start() {
    layoutObserver = new list.value!.ownerDocument.defaultView!.ResizeObserver(syncChatLayout);
    syncChatLayout();
    layoutObserver.observe(list.value!);
    scrollPreference = list.value!.ownerDocument.defaultView!.matchMedia('(prefers-reduced-motion: reduce)');
    scrollPreference.addEventListener('change', stopAnimatedScroll);
  }

  onScopeDispose(() => {
    disposed = true;
    layoutObserver?.disconnect();
    scrollPreference.removeEventListener('change', stopAnimatedScroll);
  });

  return { list, atBottom, followingScroll, unreadMessageIds, unseenMessages, showMessageJump, messageJumpLabel, progress,
    scrollToBottom, updateReadMessages, jumpToMessages, jumpToMessage, onScroll, onScrollEnd, onWheel, cancelScrollFollow,
    stopAnimatedScroll, preserveHistoryPosition, preserveSidebarPosition, finishHistoryLoad, resetReadingPosition, start };
}
