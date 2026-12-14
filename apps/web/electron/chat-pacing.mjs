// 两端共用。每个方向只有一个队列，每条流最多排一个分块，消费端停读时不预读整个文件。
const START_MBPS = 4;
const MIN_MBPS = 0.5;
const MAX_MBPS = 128;
const SLICE_MS = 20;
const HEALTHY_SAMPLES = 3;
const BYTES_PER_MS_PER_MBPS = 125;

export function createFilePacer() {
  let mbps = 0;
  let healthy = 0;
  let active = false;
  let nextSend = 0;
  let timer;
  const queue = new Set();

  function pump() {
    if (timer !== undefined) return;
    while (queue.size) {
      const now = performance.now();
      if (mbps && nextSend > now) {
        timer = setTimeout(() => { timer = undefined; pump(); }, Math.ceil(nextSend - now));
        return;
      }
      const next = queue.values().next().value;
      queue.delete(next);
      // 每次最多放行约 20ms 的流量，系统唤醒后不补发积攒的额度。
      const bytesPerMs = mbps * BYTES_PER_MS_PER_MBPS;
      const count = mbps ? Math.min(next.bytes, bytesPerMs * SLICE_MS, 65536) : next.bytes;
      // Windows 定时器可能晚醒，最多校正一个时间片，避免慢传时持续少发。
      if (mbps) nextSend = (nextSend && now - nextSend < SLICE_MS ? nextSend : now) + count / bytesPerMs;
      next.resolve(count);
    }
  }

  function update(state) {
    if (state === 'off') {
      mbps = 0;
      nextSend = 0;
      clearTimeout(timer);
      timer = undefined;
      pump();
    } else if (state === 'poor') mbps = MIN_MBPS;
    else if (state === 'busy') mbps = Math.max(MIN_MBPS, Math.min(START_MBPS, Math.floor(mbps / 2)));
    else if (state === 'start') mbps = mbps ? Math.min(START_MBPS, mbps) : START_MBPS;
    else if (state === 'good' && mbps) {
      // 空闲时也能从弱网恢复，但不能凭空闲样本把下一份大文件直接提到高速。
      if (!active) mbps = Math.min(START_MBPS, mbps);
      if (++healthy >= HEALTHY_SAMPLES) {
        mbps = Math.min(active ? MAX_MBPS : START_MBPS, Math.ceil(mbps * 1.5));
        healthy = 0;
      }
    }
    if (state !== 'good') healthy = 0;
    active = false;
  }

  function stream(source, signal) {
    signal.throwIfAborted();
    const reader = source.getReader();
    let pending;
    let rest;
    let closed = false;
    function cleanup() {
      if (closed) return;
      closed = true;
      reader.releaseLock();
      signal.removeEventListener('abort', abort);
      if (pending && queue.delete(pending)) {
        pending.resolve(0);
        if (!queue.size) {
          clearTimeout(timer);
          timer = undefined;
        }
      }
    }
    function abort() {
      void reader.cancel(signal.reason).catch(() => { /* 取消时原流也可能已断开。 */ });
      cleanup();
    }
    signal.addEventListener('abort', abort, { once: true });
    return new ReadableStream({
      async pull(controller) {
        try {
          signal.throwIfAborted();
          if (!rest) {
            const { done, value } = await reader.read();
            signal.throwIfAborted();
            if (closed) return;
            if (done) {
              cleanup();
              controller.close();
              return;
            }
            rest = value;
          }
          if (!mbps || !rest.byteLength) {
            controller.enqueue(rest);
            rest = undefined;
            return;
          }
          active = true;
          const count = await new Promise(resolve => {
            pending = { bytes: rest.byteLength, resolve };
            queue.add(pending);
            pump();
          });
          pending = undefined;
          signal.throwIfAborted();
          if (closed) return;
          controller.enqueue(rest.subarray(0, count));
          rest = count < rest.byteLength ? rest.subarray(count) : undefined;
        } catch (error) {
          cleanup();
          throw error;
        }
      },
      cancel(reason) {
        if (closed) return;
        const cancelled = reader.cancel(reason);
        cleanup();
        return cancelled;
      },
    }, { highWaterMark: 0 });
  }

  function rangeBytes() {
    return mbps ? Math.min(1024 * 1024, Math.max(32768, mbps * BYTES_PER_MS_PER_MBPS * 500)) : Infinity;
  }

  return { update, stream, rangeBytes };
}

export const fileUploads = createFilePacer();
export const fileDownloads = createFilePacer();

export function updateFileTraffic(state) {
  fileUploads.update(state);
  fileDownloads.update(state);
}

// Chromium 和系统接收缓冲可提前读取数 MiB。通话期间只请求约半秒的内容，读完才取下一段。
export async function fetchFileDownload(size, signal, request) {
  const nextEnd = offset => Math.min(size, offset + fileDownloads.rangeBytes()) - 1;
  let end = nextEnd(0);
  if (end >= size - 1) return request();
  let offset = 0;
  let reader;
  let cancelled = false;
  async function openPart() {
    signal.throwIfAborted();
    const response = await request('bytes=' + offset + '-' + end);
    // 部分代理不支持 Range。只有第一段可以安全地按完整文件读取。
    if (offset === 0 && response.status !== 206) return response;
    if (cancelled || response.status !== 206 || !response.body
        || response.headers.get('Content-Range') !== 'bytes ' + offset + '-' + end + '/' + size) {
      await response.body?.cancel();
      throw new Error('文件分段不完整，请重新下载。');
    }
    reader = response.body.getReader();
  }
  const full = await openPart();
  if (full) return full;
  return new Response(new ReadableStream({
    async pull(controller) {
      while (!cancelled) {
        const { done, value } = await reader.read();
        if (cancelled) return;
        if (!done) {
          offset += value.byteLength;
          if (offset > end + 1) {
            await reader.cancel();
            throw new Error('文件分段不完整，请重新下载。');
          }
          controller.enqueue(value);
          return;
        }
        reader.releaseLock();
        reader = undefined;
        if (offset !== end + 1) throw new Error('文件分段不完整，请重新下载。');
        if (offset === size) {
          controller.close();
          return;
        }
        end = nextEnd(offset);
        await openPart();
      }
    },
    cancel(reason) {
      cancelled = true;
      return reader?.cancel(reason);
    },
  }, { highWaterMark: 0 }));
}
