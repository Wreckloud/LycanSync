import { fetchFileDownload, fileDownloads, fileUploads } from '../../electron/chat-pacing.mjs';
import { authenticatedFetch, readApiError } from '../auth/authApi';
import { nextPresenceWaitRequest } from '../group/groupApi';

export type ChatMessageType = 'TEXT' | 'STICKER' | 'IMAGE' | 'FILE' | 'MEMBER_JOINED' | 'OWNER_CHANGED' | 'GROUP_RENAMED' | 'GROUP_EDITED';

export function isChatSystemNotice(message: ChatMessage) {
  return message.type === 'MEMBER_JOINED' || message.type === 'OWNER_CHANGED'
    || message.type === 'GROUP_RENAMED' || message.type === 'GROUP_EDITED';
}

export interface ChatAttachment {
  id: string;
  contentType: string;
  width?: number;
  height?: number;
  byteSize: number;
  fileName?: string;
  transferStatus?: 'PENDING' | 'FAILED';
}

export interface ChatMessage {
  sequenceNumber?: number;
  changeSequence?: number;
  id: string;
  senderUserId: string;
  senderNickname: string;
  senderAvatar?: string | null;
  senderDeletedAt?: string | null;
  type: ChatMessageType;
  content: string;
  createdAt: string;
  attachment: ChatAttachment | null;
  replyTo?: ChatReply | null;
  deleted?: boolean;
  editSequence?: number | null;
  editedAt?: string | null;
}

export interface ChatReply {
  editSequence?: number | null;
  editedAt?: string | null;
  id: string;
  available: boolean;
  senderNickname: string | null;
  type: ChatMessageType | null;
  preview: string | null;
  fileName: string | null;
}

export interface ChatProgress {
  membershipId: string;
  syncCursor: number;
}

export interface ChatMessagePage {
  membershipId?: string | null;
  syncCursor?: number | null;
  fromSequence?: number | null;
  moreChanges?: boolean;
  messages: ChatMessage[];
  hasMore: boolean;
  replySupported?: boolean;
  senderProfiles?: boolean;
  streamSupported?: boolean;
  deletionCursor?: number | null;
  deletedMessageIds?: string[];
  editCursor?: number | null;
  editedMessages?: ChatMessage[];
}

function messagePath(groupId: string) {
  return '/api/groups/' + encodeURIComponent(groupId) + '/messages';
}

export interface ChatSender {
  userId: string;
  deletedAt: string | null;
  version: string;
  avatar: string | null;
}

export async function findChatSenders(groupId: string, ids: string[], versions: string[], signal: AbortSignal): Promise<ChatSender[]> {
  const response = await authenticatedFetch(messagePath(groupId) + '/senders?ids=' + ids.join(',') + '&versions=' + versions.join(','), {
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]), cache: 'no-store',
  });
  if (!response.ok) throw await readApiError(response);
  return response.json();
}

export async function findMessages(groupId: string,
  cursor?: { beforeMessageId: string; afterMessageId?: never } | { afterMessageId: string; beforeMessageId?: never }
    | (ChatProgress & { beforeMessageId?: never; afterMessageId?: never }),
  signal?: AbortSignal, wait = false, afterDeletion?: number, afterEdit?: number): Promise<ChatMessagePage> {
  const search = new URLSearchParams();
  if (cursor?.beforeMessageId) search.set('beforeMessageId', cursor.beforeMessageId);
  if (cursor?.afterMessageId) search.set('afterMessageId', cursor.afterMessageId);
  if (afterDeletion !== undefined) search.set('afterDeletion', String(afterDeletion));
  if (afterEdit !== undefined) search.set('afterEdit', String(afterEdit));
  if (cursor && 'syncCursor' in cursor) {
    search.set('sync', 'true');
    search.set('membershipId', cursor.membershipId);
    search.set('afterSequence', String(cursor.syncCursor));
  } else if (!wait && !cursor?.beforeMessageId) search.set('sync', 'true');
  const waiter = wait ? nextPresenceWaitRequest() : null;
  if (waiter) {
    search.set('wait', 'true');
    search.set('clientId', waiter.clientId);
    search.set('requestId', String(waiter.requestId));
  }
  search.set('compact', 'true');
  const response = await authenticatedFetch(messagePath(groupId) + '?' + search, {
    headers: { Accept: 'application/json' },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(wait ? 35_000 : 15_000)]) : AbortSignal.timeout(wait ? 35_000 : 15_000),
  });
  if (!response.ok) throw await readApiError(response);
  return response.json() as Promise<ChatMessagePage>;
}

export async function deleteChatMessage(groupId: string, messageId: string, signal: AbortSignal): Promise<void> {
  const response = await authenticatedFetch(messagePath(groupId) + '/' + encodeURIComponent(messageId),
    { method: 'DELETE', signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) });
  if (!response.ok) throw await readApiError(response);
}

export async function editMessage(groupId: string, original: ChatMessage, content: string, removeAttachment: boolean,
  replacement: { file: File; kind: 'FILE' | 'IMAGE' } | undefined, signal: AbortSignal): Promise<ChatMessage> {
  const version = original.editSequence ?? 0;
  if (replacement?.kind === 'FILE') {
    return sendFile(groupId, replacement.file, crypto.randomUUID(), signal, () => {}, original.id, { version, content });
  }
  const body = new FormData();
  body.append('version', String(version));
  body.append('content', content);
  if (replacement) body.append('image', replacement.file, replacement.file.name);
  else if (removeAttachment) body.append('removeAttachment', 'true');
  const response = await authenticatedFetch(messagePath(groupId) + '/' + encodeURIComponent(original.id) + '/edit', {
    method: 'POST', body, headers: replacement && window.lycanDesktop ? { 'X-Chat-Image': '1' } : {},
    signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
  });
  if (!response.ok) throw await readApiError(response);
  return response.json();
}

function trackBytes(stream: ReadableStream<Uint8Array<ArrayBuffer>>, progress: (bytes: number) => void) {
  let loaded = 0;
  return stream.pipeThrough(new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
    transform(chunk, controller) {
      loaded += chunk.byteLength;
      if (chunk.byteLength) progress(loaded);
      controller.enqueue(chunk);
    },
  }));
}

export interface ChatMentions { userIds: string[]; all: boolean }

export async function sendMessage(groupId: string, content: string | { stickerId: string }, image?: File, signal?: AbortSignal,
  messageId?: string, progress?: (bytes: number) => void, replyToMessageId?: string, attemptId?: string,
  mentions?: ChatMentions): Promise<ChatMessage> {
  const body = new FormData();
  if (typeof content !== 'string') body.append('stickerId', content.stickerId);
  else if (content) body.append('content', content);
  if (image) body.append('image', image, image.name);
  if (messageId) body.append('messageId', messageId);
  if (attemptId) body.append('attemptId', attemptId);
  if (replyToMessageId) body.append('replyToMessageId', replyToMessageId);
  if (mentions?.all) body.append('mentionAll', 'true');
  else if (mentions?.userIds.length) body.append('mentionUserIds', mentions.userIds.join(','));
  const response = await authenticatedFetch(messagePath(groupId), {
    method: 'POST', headers: { Accept: 'application/json', ...(image && window.lycanDesktop ? { 'X-Chat-Image': '1' } : {}) }, body,
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000),
  }, image && progress ? fraction => progress(Math.floor(fraction * image.size)) : undefined);
  if (!response.ok) throw await readApiError(response);
  return response.json() as Promise<ChatMessage>;
}

export interface UploadLimits { maxFileBytes: number; maxStorageBytes: number; imageTransferSupported?: boolean }

export async function uploadLimits(signal?: AbortSignal, limits?: UploadLimits): Promise<UploadLimits> {
  const response = await authenticatedFetch('/api/chat/upload-limits', {
    method: limits ? 'PUT' : 'GET', headers: limits ? { 'Content-Type': 'application/json' } : {},
    body: limits ? JSON.stringify(limits) : undefined, cache: 'no-store',
    signal: timedRequest(signal),
  });
  if (!response.ok) throw await readApiError(response);
  return response.json();
}

function timedRequest(signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(15_000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function transferPath(groupId: string) {
  return '/api/groups/' + encodeURIComponent(groupId) + '/files/transfers';
}

function headerText(value: string) {
  return btoa(String.fromCharCode(...new TextEncoder().encode(value)))
    .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

export async function declareFile(groupId: string, id: string, attemptId: string, file: Pick<File, 'name' | 'size'>,
  signal: AbortSignal, thumbnail?: string, replyToMessageId?: string, image = false,
  imageSize?: { width: number; height: number }): Promise<ChatMessage> {
  const response = await authenticatedFetch(transferPath(groupId) + '/' + id, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: timedRequest(signal),
    body: JSON.stringify({ attemptId, encodedName: headerText(file.name), byteSize: file.size, thumbnail, replyToMessageId,
      ...(image ? { image: true, imageSize } : {}) }),
  });
  if (!response.ok) throw await readApiError(response);
  return response.json();
}

export async function stopFile(groupId: string, id: string, attemptId: string, signal: AbortSignal) {
  const response = await authenticatedFetch(transferPath(groupId) + '/' + id + '/' + attemptId, {
    method: 'DELETE', signal: timedRequest(signal),
  });
  if (!response.ok) throw await readApiError(response);
}

export async function fileStates(groupId: string, ids: string[], signal: AbortSignal): Promise<ChatMessage[]> {
  const response = await authenticatedFetch(transferPath(groupId) + '?compact=true&ids=' + ids.join(','), { signal: timedRequest(signal), cache: 'no-store' });
  if (!response.ok) throw await readApiError(response);
  return response.json();
}

function watchFileProgress(signal: AbortSignal, failure: string) {
  const idle = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  function renew() {
    clearTimeout(timer);
    timer = setTimeout(() => idle.abort(new DOMException(failure, 'TimeoutError')), 60_000);
  }
  renew();
  return { signal: AbortSignal.any([signal, idle.signal]), renew, stop: () => clearTimeout(timer) };
}

export async function sendFile(groupId: string, file: Pick<File, 'name' | 'size' | 'stream'>, uploadId: string, signal: AbortSignal,
  onProgress: (loadedBytes: number) => void, messageId: string, edit?: { version: number; content: string }): Promise<ChatMessage> {
  // 桌面端由代理按实际分块发送计时，页面读完文件时网络可能还在上传。
  const idle = window.lycanDesktop ? null : watchFileProgress(signal, '文件上传长时间没有进展，请检查网络后重试。');
  try {
    const source = file.stream();
    const body = trackBytes(idle ? fileUploads.stream(source, idle.signal) : source, bytes => {
      idle?.renew();
      onProgress(bytes);
    });
    const path = '/api/groups/' + encodeURIComponent(groupId) + '/files';
    const response = await authenticatedFetch(edit ? path + '?editVersion=' + edit.version : path, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/octet-stream',
        'X-File-Message': messageId,
        ...(edit ? { 'X-Message-Content': headerText(edit.content) } : {}),
        'X-File-Name': headerText(file.name),
        'X-File-Size': String(file.size),
        'X-Upload-Id': uploadId,
      },
      body,
      duplex: 'half',
      signal: idle?.signal ?? signal,
    } as RequestInit & { duplex: 'half' });
    if (!response.ok) throw await readApiError(response);
    return await response.json() as ChatMessage;
  } finally {
    idle?.stop();
  }
}

interface WritableFileHandle {
  createWritable(): Promise<{ write(data: Uint8Array): Promise<void>; close(): Promise<void>; abort(): Promise<void> }>;
}

interface FilePickerWindow extends Window {
  showSaveFilePicker?: (options: { suggestedName: string }) => Promise<WritableFileHandle>;
}

export async function downloadFile(groupId: string, attachment: ChatAttachment, signal: AbortSignal,
  onProgress: (loadedBytes: number) => void): Promise<void> {
  signal.throwIfAborted();
  const path = '/api/groups/' + encodeURIComponent(groupId) + '/files/' + encodeURIComponent(attachment.id);
  const desktop = window.lycanDesktop;
  if (desktop?.downloadChatFile) {
    const id = crypto.randomUUID();
    const cancel = () => desktop.cancelChatDownload(id);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const result = await desktop.downloadChatFile(id, path, attachment.fileName ?? 'download', attachment.byteSize, onProgress);
      if (typeof result === 'object') throw new Error(result.error);
      if (result === 'cancelled') throw new DOMException('已取消下载', 'AbortError');
      if (result === 'expired') {
        window.dispatchEvent(new Event('lycan:unauthorized'));
        throw new Error('登录已过期，请重新登录。');
      }
    } finally { signal.removeEventListener('abort', cancel); }
    return;
  }
  const picker = (window as FilePickerWindow).showSaveFilePicker;
  if (!picker) throw new Error('当前客户端不支持保存这类大文件。');
  const handle = await picker.call(window, { suggestedName: attachment.fileName ?? 'download' });
  // 系统保存对话框不能强制关闭，但取消后的迟到选择不得创建写入或发起下载。
  signal.throwIfAborted();
  const writer = await handle.createWritable();
  const idle = watchFileProgress(signal, '下载长时间没有进展，已停止。请重试。');
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    signal.throwIfAborted();
    const response = await fetchFileDownload(attachment.byteSize, idle.signal, range => authenticatedFetch(path, {
      headers: { Accept: 'application/octet-stream', ...(range ? { Range: range } : {}) }, signal: idle.signal,
    }));
    if (!response.ok) throw await readApiError(response);
    if (!response.body) throw new Error('服务器未返回文件内容');
    reader = fileDownloads.stream(response.body, idle.signal).getReader();
    let loadedBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (value.byteLength > attachment.byteSize - loadedBytes) throw new Error('文件未能完整下载，请重试。');
      await writer.write(value);
      idle.signal.throwIfAborted();
      if (value.byteLength) idle.renew();
      loadedBytes += value.byteLength;
      onProgress(loadedBytes);
    }
    signal.throwIfAborted();
    if (loadedBytes !== attachment.byteSize) throw new Error('文件未能完整下载，请重试。');
    await writer.close();
  } catch (reason) {
    await reader?.cancel(reason).catch(() => undefined);
    await writer.abort().catch(() => undefined);
    throw reason;
  } finally {
    idle.stop();
    reader?.releaseLock();
  }
}

async function previewBlob(response: Response, progress?: (bytes: number) => void) {
  if (!response.ok) throw await readApiError(response);
  if (!progress || !response.body) return response.blob();
  return new Response(trackBytes(response.body, progress), { headers: response.headers }).blob();
}

export async function fetchAttachment(groupId: string, attachmentId: string, signal?: AbortSignal, progress?: (bytes: number) => void): Promise<Blob> {
  const response = await authenticatedFetch(
    '/api/groups/' + encodeURIComponent(groupId) + '/attachments/' + encodeURIComponent(attachmentId),
    { headers: { Accept: 'image/png,image/jpeg' },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000) },
  );
  return previewBlob(response, progress);
}

export async function copyChatVideo(groupId: string, attachment: ChatAttachment, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const desktop = window.lycanDesktop;
  if (!desktop?.copyChatVideo) throw new Error('当前设备无法复制视频文件，请下载视频。');
  const id = crypto.randomUUID();
  const path = '/api/groups/' + encodeURIComponent(groupId) + '/files/' + encodeURIComponent(attachment.id);
  const cancel = () => desktop.cancelChatDownload(id);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const result = await desktop.copyChatVideo(id, path, attachment.fileName ?? 'video', attachment.byteSize);
    signal.throwIfAborted();
    if (result === 'expired') {
      window.dispatchEvent(new Event('lycan:unauthorized'));
      throw new Error('登录已过期，请重新登录。');
    }
    if (result === 'cancelled') throw new DOMException('已取消复制', 'AbortError');
    if (typeof result === 'object') throw new Error(result.error);
  } finally { signal.removeEventListener('abort', cancel); }
}

export async function fetchFilePreview(groupId: string, attachmentId: string, signal: AbortSignal, progress?: (bytes: number) => void): Promise<Blob> {
  const response = await authenticatedFetch(
    '/api/groups/' + encodeURIComponent(groupId) + '/files/' + encodeURIComponent(attachmentId),
    { headers: { Accept: 'application/octet-stream' }, signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]) },
  );
  return previewBlob(response, progress);
}

export async function fetchChatThumbnail(groupId: string, attachmentId: string, signal: AbortSignal,
  kind: 'image' | 'file', pending = false): Promise<Blob | null> {
  const collection = kind === 'image' ? '/attachments/' : '/files/';
  const response = await authenticatedFetch(
    '/api/groups/' + encodeURIComponent(groupId) + collection + encodeURIComponent(attachmentId) + '/thumbnail' + (pending ? '?pending=true' : ''),
    { headers: { Accept: 'image/jpeg' }, signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) },
  );
  if (!response.ok) throw await readApiError(response);
  return response.status === 204 ? null : response.blob();
}

export function desktopMediaUrl(groupId: string, attachmentId: string, compatible = false): string | null {
  // 桌面协议代理为每次 Range 请求附加会话；浏览器不能在 video.src 上附加 Bearer。
  return window.lycanDesktop
    ? '/api/groups/' + encodeURIComponent(groupId) + '/files/' + encodeURIComponent(attachmentId) + (compatible ? '/preview/media' : '/media')
    : null;
}

export interface VideoPreviewStatus { status: 'absent' | 'processing' | 'ready' | 'failed'; message: string | null }

export async function videoPreviewStatus(groupId: string, attachmentId: string, start: boolean, signal: AbortSignal): Promise<VideoPreviewStatus> {
  const response = await authenticatedFetch(
    '/api/groups/' + encodeURIComponent(groupId) + '/files/' + encodeURIComponent(attachmentId) + '/preview',
    { method: start ? 'POST' : 'GET', signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) },
  );
  if (!response.ok) throw await readApiError(response);
  return response.json() as Promise<VideoPreviewStatus>;
}

export async function fetchCompatibleVideo(groupId: string, attachmentId: string, signal: AbortSignal): Promise<Blob> {
  const response = await authenticatedFetch(
    '/api/groups/' + encodeURIComponent(groupId) + '/files/' + encodeURIComponent(attachmentId) + '/preview/media',
    { signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]) },
  );
  if (!response.ok) throw await readApiError(response);
  return response.blob();
}
