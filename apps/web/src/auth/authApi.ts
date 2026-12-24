import { connectChatStream } from '../../electron/chat-stream.mjs';
import type { ChatMessagePage, ChatProgress } from '../chat/chatApi';
import { androidVoice } from '../androidChat';

interface AccountRestriction {
  restrictionReason?: string | null;
  downloadsBlocked?: boolean;
}

export interface AuthUser extends AccountRestriction {
  id: string;
  nickname: string;
  avatar: string;
  administrator: boolean;
  signature?: string;
  createdAt?: string;
  deletedAt?: string | null;
}

export interface ProfileUpdate {
  nickname: string;
  avatar: string;
  signature?: string;
}

export interface AuthSessionStatus extends AccountRestriction {
  id: string;
  nickname: string;
  administrator: boolean;
}

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiRequestError';
  }
}

let browserSession: string | null = null;

const requestErrorMessages: Record<number, string> = {
  400: '提交内容不符合要求，请检查后重试。',
  401: '登录已失效，请重新登录。',
  403: '没有权限执行此操作。',
  404: '内容不存在或已被移除。',
  409: '当前状态无法完成此操作，请刷新后重试。',
  413: '提交的内容过大，请缩小图片或减少内容后重试。',
  429: '操作过于频繁，请稍后重试。',
};

// 桌面代理和反向代理可能返回空正文或 HTML；保留状态与业务代码，不把它们当作成功。
export async function readApiError(response: Response): Promise<ApiRequestError> {
  const problem = await response.json().catch(() => null);
  const detail = typeof problem?.detail === 'string' ? problem.detail.trim() : '';
  const message = typeof problem?.message === 'string' ? problem.message.trim() : '';
  const fallback = requestErrorMessages[response.status]
    ?? (response.status >= 500 ? '服务暂时不可用，请稍后重试。' : '请求未完成，请稍后重试。');
  return new ApiRequestError(response.status,
    typeof problem?.code === 'string' ? problem.code : response.status === 413 ? 'REQUEST_TOO_LARGE' : 'UNKNOWN_ERROR',
    detail || message || fallback);
}

const publicApiPaths = new Set([
  '/api/auth/options',
  '/api/auth/access/preview',
  '/api/auth/access/redeem',
  '/api/auth/devices/start',
  '/api/auth/devices/cancel',
  '/api/auth/devices/exchange',
  '/api/auth/qq/start',
  '/api/auth/qq/exchange',
  '/api/system/initialization',
]);

export function subscribeChat(groupId: string, progress: ChatProgress, receive: (page: ChatMessagePage | null) => void) {
  if (window.lycanDesktop) return window.lycanDesktop.subscribeChat?.(groupId, progress, receive);
  const token = browserSession;
  if (!token || !['http:', 'https:'].includes(window.location.protocol)) return;
  return connectChatStream(window.location.origin, token, groupId, progress, page => {
    if (browserSession === token) receive(page);
  });
}

export function setBrowserSession(token: string | null) {
  if (token !== null && !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('登录未完成。');
  browserSession = token;
}

// 使用当前登录，不能从本机存储重新读取可能已被替换的旧账号。
export function joinAndroidVoice(groupId: string) {
  if (!androidVoice || !browserSession) throw new Error('无法加入语音，请重新登录。');
  androidVoice.join(groupId, browserSession);
}

// multipart 交给浏览器编码；XHR 提供上传字节进度，并沿用下方同一套会话过期处理。
function uploadForm(path: string, form: FormData, headers: Headers, signal: AbortSignal | null | undefined,
  progress: (fraction: number) => void): Promise<Response> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    xhr.open('POST', path);
    headers.forEach((value, name) => xhr.setRequestHeader(name, value));
    xhr.upload.onprogress = event => { if (event.lengthComputable && event.total) progress(event.loaded / event.total); };
    xhr.onload = () => resolve(new Response(xhr.responseText, { status: xhr.status, headers: {
      'Content-Type': xhr.getResponseHeader('Content-Type') ?? '',
      'X-Lycan-Session-Expired': xhr.getResponseHeader('X-Lycan-Session-Expired') ?? '',
    } }));
    xhr.onerror = () => reject(new DOMException('图片上传连接中断。', 'NetworkError'));
    xhr.onabort = () => reject(signal?.reason ?? new DOMException('已取消', 'AbortError'));
    xhr.onloadend = () => signal?.removeEventListener('abort', abort);
    signal?.addEventListener('abort', abort, { once: true });
    xhr.send(form);
  });
}

// 浏览器开发仅在内存保留会话；桌面凭据由主进程保存并只附加到允许转发的接口。
export async function authenticatedFetch(input: string, init: RequestInit = {}, uploadProgress?: (fraction: number) => void) {
  const headers = new Headers(init.headers);
  const requestSession = browserSession;
  const path = new URL(input, 'http://localhost').pathname;
  // 过期凭据也会被服务端过滤器拒绝。先匿名取得登录方式，再让 /me 判断是否需要重新登录。
  if (requestSession && path !== '/api/auth/options') headers.set('Authorization', 'Bearer ' + requestSession);
  const response = uploadProgress && init.method === 'POST' && init.body instanceof FormData
    ? await uploadForm(input, init.body, headers, init.signal, uploadProgress)
    : await fetch(input, { ...init, headers, credentials: 'omit', cache: 'no-store' });
  if (response.status === 502 && path === '/api/auth/account/close' && window.lycanDesktop
      && response.headers.get('X-Lycan-Session-Expired') === 'true') {
    // 代理已确认注销，只需把本机凭据清理提示带回登录入口。
    const warning = await readApiError(response.clone());
    window.dispatchEvent(new CustomEvent('lycan:unauthorized', { detail: warning.message }));
  } else if (response.status === 401 && !publicApiPaths.has(path)) {
    if (window.lycanDesktop) {
      if (response.headers.get('X-Lycan-Session-Expired') === 'true') {
        window.dispatchEvent(new Event('lycan:unauthorized'));
      }
    } else if (browserSession === requestSession) {
      browserSession = null;
      window.dispatchEvent(new Event('lycan:unauthorized'));
    }
  }
  return response;
}

export async function authRequest<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await authenticatedFetch('/api/auth/' + path, {
    method, headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
  });
  if (!response.ok) throw await readApiError(response);
  if (response.status === 204) return undefined as T;
  return response.json();
}
