// 只限制 Android 群聊测试包。窗口宽度、触摸屏和浏览器标识都不决定通话能力。
export const androidChat = import.meta.env.MODE === 'android-chat';

// 旧版系统 WebView 已支持单独的取消和超时，但不能组合两者。任一路结束都移除其余监听。
export function combineAbortSignals(signals: AbortSignal[]): AbortSignal {
  const controller = new AbortController();
  for (const source of signals) {
    if (source.aborted) {
      controller.abort(source.reason);
      break;
    }
    source.addEventListener('abort', () => controller.abort(source.reason), { signal: controller.signal });
  }
  return controller.signal;
}

// 返回键先交给正在操作的弹层，网页消费后 Android 才会留在当前任务。
export function handleAndroidBack(event: Event, returnToChat: () => boolean) {
  const actions = document.querySelector<HTMLDialogElement>('.chat-action-dialog[open]');
  if (actions) {
    actions.close();
    event.preventDefault();
    return;
  }
  const menu = CSS.supports('selector(:popover-open)') && document.querySelector<HTMLElement>(':popover-open');
  if (menu) {
    menu.hidePopover();
    event.preventDefault();
    return;
  }
  const focused = document.activeElement;
  const current = focused?.closest('[role="dialog"]')
    ?? document.querySelector('[role="dialog"]:not([inert])')
    ?? document.querySelector('.settings-view, .pairing-card form');
  if (current) {
    const target = focused && current.contains(focused) ? focused : current;
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    event.preventDefault();
  } else if (returnToChat()) {
    event.preventDefault();
  }
}
