import { onScopeDispose, watch, type Ref } from 'vue';
import { androidChat } from '../androidChat';

// 复用消息行的按钮，复制、删除权限和编辑中的禁用条件只需维护一处。
export function useChatMessageActions(messages: Ref<readonly unknown[]>) {
  let active: { menu: HTMLElement; dispose: () => void } | undefined;
  let hold: AbortController | undefined;

  function close() {
    hold?.abort();
    if (active?.menu.popover && active.menu.matches(':popover-open')) active.menu.hidePopover();
    else active?.dispose();
  }

  function open(event: MouseEvent) {
    if (!(event.target instanceof Element) || event.target.closest('a, .chat-message-actions, .chat-action-dialog')) return;
    // 有文本选区时保留系统菜单，跨消息复制仍走 copyChatSelection。
    if (window.getSelection()?.isCollapsed === false) return;
    const row = event.target.closest<HTMLElement>('.chat-message');
    const menu = row?.querySelector<HTMLElement>('.chat-message-actions');
    if (!row || !menu) return;
    if (active?.menu === menu) return event.preventDefault();
    show(row, menu, event);
  }

  function openMore(event: MouseEvent) {
    const trigger = event.currentTarget as HTMLButtonElement;
    const row = trigger.closest<HTMLElement>('.chat-message');
    const menu = row?.querySelector<HTMLElement>('.chat-more-menu');
    if (!row || !menu) return;
    if (active?.menu === menu) return close();
    show(row, menu, event, trigger);
  }

  function show(row: HTMLElement, menu: HTMLElement, event: MouseEvent, trigger?: HTMLButtonElement) {
    if (!row.isConnected || !menu.querySelector('button:enabled')) return;
    event.preventDefault();
    close();
    const anchor = trigger?.getBoundingClientRect();
    // 只有右键和长按会把整条操作栏移入浮层，需要保留原宽度。
    if (!trigger) row.style.setProperty('--action-space', menu.offsetWidth + 'px');
    // 旧 WebView 没有 Popover。用临时对话框托起同一组按钮，避免被滚动容器裁切。
    const dialog = typeof menu.showPopover === 'function' ? null : document.createElement('dialog');
    menu.classList.add('is-menu-open');
    if (dialog) {
      dialog.className = 'chat-action-dialog';
      menu.before(dialog);
      dialog.append(menu);
      dialog.showModal();
    } else {
      menu.popover = 'auto';
      menu.showPopover();
    }
    const { width, height } = menu.getBoundingClientRect();
    const left = anchor ? (anchor.left < innerWidth / 2 ? anchor.left : anchor.right - width) : event.clientX;
    const below = (anchor?.bottom ?? event.clientY) + 4;
    const above = (anchor?.top ?? event.clientY) - height - 4;
    menu.style.left = Math.max(8, Math.min(left, innerWidth - width - 8)) + 'px';
    const opensAbove = below + height > innerHeight - 8;
    menu.classList.toggle('opens-above', opensAbove);
    menu.style.top = Math.max(8, opensAbove ? above : below) + 'px';
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    const dispose = () => {
      listeners.abort();
      if (dialog) {
        dialog.close();
        dialog.replaceWith(menu);
      } else {
        // 点外部或按 Esc 时，beforetoggle 的微任务仍处于打开状态。绘制前再检查，避免误清刚重开的菜单。
        requestAnimationFrame(() => { if (!menu.matches(':popover-open')) menu.removeAttribute('popover'); });
      }
      menu.classList.remove('is-menu-open', 'opens-above');
      row.style.removeProperty('--action-space');
      menu.style.removeProperty('left');
      menu.style.removeProperty('top');
      active = undefined;
    };
    active = { menu, dispose };
    if (dialog) dialog.addEventListener('close', dispose, options);
    else menu.addEventListener('beforetoggle', dispose, options);
    (dialog ?? menu).addEventListener('click', close, options);
    window.addEventListener('resize', close, options);
    window.addEventListener('blur', close, options);
    if (trigger || (event.type === 'contextmenu' && event.button === 0)) {
      menu.querySelector<HTMLButtonElement>('button:enabled')?.focus({ preventScroll: true });
    }
  }

  function press(event: PointerEvent) {
    hold?.abort();
    if (!event.isPrimary || event.pointerType !== 'touch' || !(event.target instanceof Element)
      || event.target.closest('a, .chat-message-actions, .chat-action-dialog')) return;
    const row = event.target.closest('.chat-message');
    if (!row || window.getSelection()?.isCollapsed === false || !row.querySelector('.chat-message-actions button:enabled')) return;
    // 系统长按选词会抢先取消指针事件。仅在 Android 触摸候选行上暂时阻止选词。
    if (androidChat) row.classList.add('is-holding');
    const pending = hold = new AbortController();
    const options = { signal: pending.signal };
    const cancel = () => pending.abort();
    const timer = setTimeout(() => { cancel(); open(event); }, 480);
    pending.signal.addEventListener('abort', () => {
      clearTimeout(timer);
      row.classList.remove('is-holding');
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
    if (menu && event.cancelable && event.target instanceof Element && !event.target.closest('.chat-message-actions, .chat-action-dialog')
      && menu.closest('.chat-message')?.contains(event.target)) event.preventDefault();
  }

  // 另一端删除消息时，浏览器移除浮层不一定会发送关闭事件。
  watch(messages, () => {
    if (active && !active.menu.isConnected) active.dispose();
  }, { flush: 'post' });
  onScopeDispose(close);
  return { open, openMore, press, close, finishTouch };
}
