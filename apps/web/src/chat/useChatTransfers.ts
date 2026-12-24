import { shallowReactive, type InjectionKey } from 'vue';
import { declareFile, downloadFile, sendFile, sendMessage, stopFile, type ChatAttachment, type ChatMentions, type ChatMessage, type ChatReply } from './chatApi';
import { cachedRecordingJpeg } from '../recording/recordingThumbnails';
import { ApiRequestError, type AuthUser } from '../auth/authApi';

type DraftSticker = { id: string; kind: 'STICKER'; stickerId: string };

export type DraftAttachment = {
  id: string;
  previewUrl: string;
  previewSize?: { width: number; height: number };
  thumbnail?: string;
  backgroundImage?: boolean;
} & (
  | { kind: 'IMAGE' | 'FILE'; file: File; recordingId?: never }
  | { kind: 'FILE'; file: Pick<File, 'name' | 'size'>; recordingId: string }
);

export interface Outgoing {
  groupId: string;
  message: ChatMessage;
  item?: DraftAttachment;
  mentions?: ChatMentions;
  progress: number;
  error: string;
  unconfirmed?: boolean;
  controller: AbortController;
  registration?: AbortController;
  attemptId: string;
  retried?: boolean;
  state: 'queued' | 'sending' | 'failed';
}

function needsDeclaration(item?: DraftAttachment): item is DraftAttachment & ({ kind: 'FILE' } | { backgroundImage: true }) {
  return item?.kind === 'FILE' || item?.backgroundImage === true;
}

function missingReceipt(job: Outgoing, reason: unknown) {
  if (job.state !== 'sending' || job.controller.signal.aborted) return false;
  // 文件还没读完就停滞时保留具体错误，读完也不代表服务器已保存。
  if (job.item?.kind === 'FILE' && job.progress < job.item.file.size) return false;
  if (reason instanceof ApiRequestError) return reason.status === 502 || reason.status === 504;
  // fetch 断线抛出 TypeError，图片上传和超时则使用 DOMException。
  return reason instanceof TypeError
    || (reason instanceof DOMException && (reason.name === 'NetworkError' || reason.name === 'TimeoutError'));
}

function recordingFile(item: DraftAttachment, signal: AbortSignal): Pick<File, 'name' | 'size' | 'stream'> {
  return { name: item.file.name, size: item.file.size, stream: () => {
    let reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>> | undefined;
    return new ReadableStream<Uint8Array<ArrayBuffer>>({
      async start() {
        const response = await fetch(item.previewUrl, { signal });
        if (!response.ok || !response.body) throw new Error('无法读取录像，原片可能已移动或删除。');
        reader = response.body.getReader();
      },
      async pull(controller) {
        const chunk = await reader!.read();
        if (chunk.done) { reader!.releaseLock(); controller.close(); }
        else controller.enqueue(chunk.value);
      },
      cancel: reason => reader?.cancel(reason),
    });
  } };
}
export const CHAT_TRANSFERS: InjectionKey<ReturnType<typeof createChatTransfers>> = Symbol('chat transfers');

export function createChatTransfers(user: AuthUser, onSent: (groupId: string) => void,
  onGroupAccessLost?: (groupId: string) => void) {
  const outgoing = shallowReactive(new Map<string, Outgoing>());
  const downloads = shallowReactive(new Map<string, { groupId: string; controller?: AbortController; loaded: number; error: string }>());
  const listeners = new Set<(groupId: string, message: ChatMessage) => void>();
  const declarations = new Map<string, Promise<void>>();
  const waiting: Array<() => void> = [];
  let uploading = 0;

  function registrationSignal(job: Outgoing) {
    // 用户取消时仍需等登记结束再要求服务器停止。撤群或退出账号时则一并中止。
    return (job.registration ??= new AbortController()).signal;
  }

  function reportLostGroup(groupId: string, reason: unknown) {
    if (!onGroupAccessLost || !(reason instanceof ApiRequestError)
        || reason.status !== 404 || reason.code !== 'GROUP_NOT_FOUND') return false;
    onGroupAccessLost(groupId);
    return true;
  }

  function forget(job: Outgoing) {
    if (outgoing.get(job.message.id) !== job) return;
    outgoing.delete(job.message.id);
    job.registration?.abort();
    if (job.item?.previewUrl.startsWith('blob:')) URL.revokeObjectURL(job.item.previewUrl);
  }

  function notify(groupId: string, message: ChatMessage) {
    for (const listener of listeners) listener(groupId, message);
  }

  function acknowledge(job: Outgoing) {
    if (outgoing.get(job.message.id) !== job) return;
    onSent(job.groupId);
    forget(job);
    // 同步可能先于登记回执确认消息，取消尚未开始的重复上传。
    if (job.state === 'queued') job.controller.abort();
  }

  function complete(job: Outgoing, message: ChatMessage) {
    if (outgoing.get(job.message.id) !== job) return;
    notify(job.groupId, message);
    acknowledge(job);
  }

  async function failed(job: Outgoing, reason: unknown) {
    if (outgoing.get(job.message.id) !== job || reportLostGroup(job.groupId, reason)) return;
    job.unconfirmed = missingReceipt(job, reason);
    if (job.controller.signal.aborted) job.error = '已取消发送';
    else if (job.unconfirmed) {
      const kind = job.item?.kind === 'IMAGE' ? '图片' : job.item ? '文件' : '消息';
      job.error = `未收到${kind}发送确认，恢复连接后会自动同步。`;
    } else job.error = reason instanceof Error ? reason.message : '发送失败';
    if (needsDeclaration(job.item)) {
      try { await stopFile(job.groupId, job.message.id, job.attemptId, registrationSignal(job)); }
      catch (error) {
        // 断线时服务端会让本次登记过期，重试前再确认。
        if (outgoing.get(job.message.id) !== job || reportLostGroup(job.groupId, error)) return;
      }
    }
    job.state = 'failed';
  }

  function declare(job: Outgoing, item: DraftAttachment, thumbnail?: string) {
    // 普通图片不公开本机文件名，内容仍由图片接口校验并保存。
    const file = item.kind === 'IMAGE'
      ? { name: item.file.type === 'image/png' ? '图片.png' : '图片.jpg', size: item.file.size }
      : item.file;
    return declareFile(job.groupId, job.message.id, job.attemptId, file, registrationSignal(job),
      thumbnail, job.message.replyTo?.id, item.kind === 'IMAGE', item.previewSize);
  }

  async function transfer(job: Outgoing, item: DraftAttachment, registeredAt: number) {
    const controller = job.controller;
    try {
      controller.signal.throwIfAborted();
      // 排队时间计入登记租期，长队列开始读取原文件前重新核验。
      if (Date.now() - registeredAt > 4 * 60_000) {
        const registered = await declare(job, item);
        if (!registered.attachment?.transferStatus) { complete(job, registered); return; }
        controller.signal.throwIfAborted();
      }
      job.state = 'sending';
      const progress = (bytes: number) => { job.progress = bytes; };
      const message = item.kind === 'IMAGE'
        ? await sendMessage(job.groupId, '', item.file, controller.signal, job.message.id, progress, job.message.replyTo?.id, job.attemptId)
        : await sendFile(job.groupId, item.recordingId !== undefined ? recordingFile(item, controller.signal) : item.file,
          job.attemptId, controller.signal, progress, job.message.id);
      complete(job, message);
    } catch (reason) {
      // 停止确认只影响原消息重试，不占用下一份文件的上传名额。
      return failed(job, reason);
    } finally {
      controller.abort();
      uploading--;
      waiting.shift()?.();
    }
  }

  function queueUpload(job: Outgoing, item: DraftAttachment) {
    const registeredAt = Date.now();
    const { signal } = job.controller;
    function cancelQueued() {
      const index = waiting.indexOf(start);
      if (index >= 0) waiting.splice(index, 1);
      void failed(job, signal.reason);
    }
    function start() {
      signal.removeEventListener('abort', cancelQueued);
      uploading++;
      void transfer(job, item, registeredAt);
    }
    if (uploading < 2) start();
    else {
      waiting.push(start);
      signal.addEventListener('abort', cancelQueued, { once: true });
    }
  }

  function schedule(job: Outgoing) {
    const { groupId, message, item } = job;
    // 只串行确定消息顺序。旧服务器没有图片登记能力，仍需等图片发送完成。
    const registration = (declarations.get(groupId) ?? Promise.resolve()).then(async () => {
      try {
        job.controller.signal.throwIfAborted();
        if (!needsDeclaration(item)) {
          job.state = 'sending';
          const content = message.type === 'STICKER' ? { stickerId: message.content } : message.content;
          complete(job, await sendMessage(groupId, content, item?.file, job.controller.signal, message.id,
            bytes => { job.progress = bytes; }, message.replyTo?.id, undefined, job.mentions));
          return;
        }
        const thumbnail = item.thumbnail ?? cachedRecordingJpeg(item.previewUrl);
        const registered = await declare(job, item, thumbnail);
        if (!registered.attachment?.transferStatus) { complete(job, registered); return; }
        job.controller.signal.throwIfAborted();
        notify(groupId, registered);
        job.controller.signal.throwIfAborted();
        queueUpload(job, item);
      } catch (reason) { await failed(job, reason); }
    });
    declarations.set(groupId, registration);
    void registration.finally(() => { if (declarations.get(groupId) === registration) declarations.delete(groupId); });
  }

  function enqueue(groupId: string, draft: string | DraftSticker | DraftAttachment, replyTo?: ChatReply, mentions?: ChatMentions) {
    const item = typeof draft !== 'string' && draft.kind !== 'STICKER' ? draft : undefined;
    const content = typeof draft === 'string' ? draft : draft.kind === 'STICKER' ? draft.stickerId : '';
    const id = typeof draft === 'string' ? crypto.randomUUID() : draft.id;
    const message: ChatMessage = { id, senderUserId: user.id, senderNickname: user.nickname,
      type: typeof draft === 'string' ? 'TEXT' : draft.kind, content, replyTo, createdAt: new Date().toISOString(), attachment: item ? {
        id, fileName: item.file.name, byteSize: item.file.size, contentType: 'application/octet-stream', transferStatus: 'PENDING',
      } : null };
    const job = shallowReactive<Outgoing>({ groupId, message, item, mentions, progress: 0, error: '', attemptId: crypto.randomUUID(),
      state: 'queued', controller: new AbortController() });
    outgoing.set(id, job);
    schedule(job);
  }

  async function retry(job: Outgoing) {
    if (job.state !== 'failed' || outgoing.get(job.message.id) !== job) return;
    const controller = job.controller = new AbortController();
    job.state = 'queued';
    job.unconfirmed = false;
    job.error = '';
    job.progress = 0;
    try {
      // 先确认旧登记已停止，期间取消只放弃这次重试。
      if (needsDeclaration(job.item)) await stopFile(job.groupId, job.message.id, job.attemptId, registrationSignal(job));
      controller.signal.throwIfAborted();
    } catch (reason) {
      if (outgoing.get(job.message.id) !== job || reportLostGroup(job.groupId, reason)) return;
      job.state = 'failed';
      job.error = controller.signal.aborted ? '已取消发送' : reason instanceof Error ? reason.message : '无法重试';
      return;
    }
    if (outgoing.get(job.message.id) !== job) return;
    job.attemptId = crypto.randomUUID();
    job.retried = true;
    schedule(job);
  }

  async function download(groupId: string, attachment: ChatAttachment) {
    if (downloads.get(attachment.id)?.controller) return;
    const controller = new AbortController();
    const job = shallowReactive({ groupId, controller: controller as AbortController | undefined, loaded: 0, error: '' });
    downloads.set(attachment.id, job);
    try {
      await downloadFile(groupId, attachment, controller.signal, loaded => { job.loaded = loaded; });
    } catch (reason) {
      if (!controller.signal.aborted && !(reason instanceof DOMException && reason.name === 'AbortError')
          && !reportLostGroup(groupId, reason)) {
        job.error = reason instanceof Error ? reason.message : '文件下载失败';
      }
    } finally {
      job.controller = undefined;
      if (!job.error && downloads.get(attachment.id) === job) downloads.delete(attachment.id);
    }
  }

  function revokeGroup(groupId: string) {
    declarations.delete(groupId);
    for (const job of outgoing.values()) {
      if (job.groupId !== groupId) continue;
      forget(job);
      job.controller.abort();
    }
    for (const [id, job] of downloads) {
      if (job.groupId !== groupId) continue;
      downloads.delete(id);
      job.controller?.abort();
    }
  }

  function dispose() {
    declarations.clear();
    waiting.length = 0;
    for (const job of outgoing.values()) { forget(job); job.controller.abort(); }
    for (const job of downloads.values()) job.controller?.abort();
    downloads.clear();
    listeners.clear();
  }

  return { outgoing, downloads, enqueue, retry, forget, acknowledge, download, listeners, revokeGroup, dispose };
}
