// 只限制 Android 群聊包。窗口宽度、触摸屏和浏览器标识都不决定通话能力。
export const androidChat = import.meta.env.MODE === 'android-chat';
export const androidLab = androidChat && window.location.protocol === 'http:';
// 只有安卓包生成扫码解码模块，用户打开取景框后才加载。
export const loadPairingDecoder = androidChat ? () => import('jsqr') : undefined;

interface AndroidSession {
  restore(): string | null;
  remember(token: string): boolean;
  requiresLogin(): boolean;
  setManualLogin(manual: boolean): boolean;
  clear(): boolean;
}

export const androidSession = androidChat
  ? (window as Window & { lycanSession?: AndroidSession }).lycanSession : undefined;

const qq = androidChat ? (window as Window & { lycanQq?: { open(request: string): boolean } }).lycanQq : undefined;
export const androidQq = qq && {
  async openQqLogin(url: string) {
    const prefix = window.location.origin + '/api/auth/qq/authorize?request=';
    const request = url.slice(prefix.length);
    if (!url.startsWith(prefix) || !/^[A-Za-z0-9_-]{43}$/.test(request)) {
      throw new Error('QQ 授权地址与当前服务器不匹配。');
    }
    if (!qq.open(request)) throw new Error('无法打开系统浏览器，请检查浏览器设置后重试。');
  },
  onQqLogin(callback: (request: string) => void) {
    const receive = (event: Event) => callback((event as CustomEvent<string>).detail);
    window.addEventListener('lycan:qq-return', receive);
    return () => window.removeEventListener('lycan:qq-return', receive);
  },
};

export interface AndroidVoiceMember {
  identity: string;
  name: string;
  speaking: boolean;
  mic: boolean;
  self: boolean;
  screen?: string;
  audio: boolean;
}

export interface AndroidVoiceState {
  participantSid?: string;
  voiceGroups?: string;
  members: AndroidVoiceMember[];
  screenFailed?: boolean;
  groupId: string | null;
  phase: 'idle' | 'joining' | 'connected' | 'reconnecting';
  microphone: boolean;
  notice: string;
}

interface AndroidVoice {
  watch(groupId: string, layout: string, audio: string, covered: boolean): void;
  fullscreen(enabled: boolean): void;
  join(groupId: string, login: string): void;
  microphone(enabled: boolean): void;
  leave(): void;
  sync(): void;
}

export const androidVoice = androidChat
  ? (window as Window & { lycanVoice?: AndroidVoice }).lycanVoice : undefined;

// 手机包只有一个服务器。只解析本服生成的网页链接，不访问粘贴的地址。
export function parseAndroidAccessLink(value: string) {
  const server = window.location.origin;
  const prefix = server + '/join#';
  const link = value.trim();
  if (!link.startsWith(prefix)) throw new Error('请粘贴本服完整的邀请或登录链接。');
  const fields = new URLSearchParams(link.slice(prefix.length));
  if (fields.size !== 1) throw new Error('请粘贴本服完整的邀请或登录链接。');
  const token = fields.get('token') ?? '';
  const groupCode = fields.get('group') ?? '';
  if (/^[A-Za-z0-9_-]{43}$/.test(token)) return { server, token };
  if (/^[A-Za-z0-9_-]{43}$/.test(groupCode)) return { server, groupCode };
  throw new Error('请粘贴本服完整的邀请或登录链接。');
}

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
