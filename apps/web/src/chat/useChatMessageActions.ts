import { onScopeDispose, watch, type Ref } from 'vue';

// 复用消息行的按钮，复制、删除权限和编辑中的禁用条件只需维护一处。
export function useChatMessageActions(messages: Ref<readonly unknown[]>) {
  let active: { menu: HTMLElement; dispose: () => void } | undefined;
  let hold: AbortController | undefined;

  function close() {
    hold?.abort();
    if (active?.menu.matches(':popover-open')) active.menu.hidePopover();
    else active?.dispose();
  }

  function open(event: MouseEvent) {
    if (!(event.target instanceof Element) || event.target.closest('a, .chat-message-actions')) return;
    // 有文本选区时保留系统菜单，跨消息复制仍走 copyChatSelection。
    if (window.getSelection()?.isCollapsed === false) return;
    const row = event.target.closest<HTMLElement>('.chat-message');
    const menu = row?.querySelector<HTMLElement>('.chat-message-actions');
    if (!row?.isConnected || !menu?.showPopover || !menu.querySelector('button:enabled')) return;
    event.preventDefault();
    if (menu === active?.menu) return;
    close();
    // 浮到顶层时留出原宽度，避免桌面正文重新换行。
    row.style.setProperty('--action-space', menu.offsetWidth + 'px');
    menu.popover = 'auto';
    menu.showPopover();
    const { width, height } = menu.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(event.clientX, innerWidth - width - 8)) + 'px';
    menu.style.top = (event.clientY + height + 12 <= innerHeight
      ? event.clientY + 4 : Math.max(8, event.clientY - height - 4)) + 'px';
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    const dispose = () => {
      listeners.abort();
      row.style.removeProperty('--action-space');
      menu.style.removeProperty('left');
      menu.style.removeProperty('top');
      queueMicrotask(() => { if (!menu.matches(':popover-open')) menu.removeAttribute('popover'); });
      active = undefined;
    };
    active = { menu, dispose };
    menu.addEventListener('beforetoggle', dispose, options);
    menu.addEventListener('click', close, options);
    window.addEventListener('resize', close, options);
    window.addEventListener('blur', close, options);
    if (event.type === 'contextmenu' && event.button === 0) {
      menu.querySelector<HTMLButtonElement>('button:enabled')?.focus({ preventScroll: true });
    }
  }

  function press(event: PointerEvent) {
    hold?.abort();
    if (!event.isPrimary || event.pointerType !== 'touch' || !(event.target instanceof Element)
      || event.target.closest('a, .chat-message-actions') || !event.target.closest('.chat-message')) return;
    const pending = hold = new AbortController();
    const options = { signal: pending.signal };
    const cancel = () => pending.abort();
    const timer = setTimeout(() => { cancel(); open(event); }, 480);
    pending.signal.addEventListener('abort', () => {
      clearTimeout(timer);
      hold = undefined;
    }, { once: true });
    window.addEventListener('pointermove', move => {
      if (Math.hypot(move.clientX - event.clientX, move.clientY - event.clientY) > 10) cancel();
    }, options);
    window.addEventListener('pointerup', cancel, options);
    window.addEventListener('pointercancel', cancel, options);
    window.addEventListener('blur', cancel, options);
    window.addEventListener('resize', cancel, options);
  }

  function finishTouch(event: TouchEvent) {
    // 手指仍在原消息上时，阻止松手合成的点击立即关闭菜单或打开原图。
    const menu = active?.menu;
    if (menu && event.cancelable && event.target instanceof Node && !menu.contains(event.target)
      && menu.parentElement?.contains(event.target)) event.preventDefault();
  }

  // 另一端删除消息时，浏览器移除浮层不一定会发送关闭事件。
  watch(messages, () => {
    if (active && !active.menu.isConnected) active.dispose();
  }, { flush: 'post' });
  onScopeDispose(close);
  return { open, press, close, finishTouch };
}
