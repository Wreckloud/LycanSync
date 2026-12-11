const { spawn } = require('node:child_process');

const MAX_PREVIEW_BYTES = 256 * 144 * 4 + 8;
const MAX_PREVIEW_AGE_MS = 60_000;

// 截图在短命子进程中执行，超时不会卡住主进程或来源注册表。
function captureSourceThumbnail(executablePath, target, { spawnProcess = spawn, timeoutMs = 1200, monitor = false } = {}) {
  const child = spawnProcess(executablePath, [monitor ? '--monitor-thumbnail' : '--window-thumbnail'],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let failure;
  const promise = new Promise((resolve, reject) => {
    const chunks = [];
    let byteLength = 0;
    let workerError = '';
    const fail = code => { failure ??= new Error(code); child.kill(); };
    const timer = setTimeout(() => fail('thumbnailTimeout'), timeoutMs);
    child.stdout.on('data', chunk => {
      byteLength += chunk.length;
      if (byteLength > MAX_PREVIEW_BYTES) fail('thumbnailOutputInvalid');
      else chunks.push(chunk);
    });
    child.stderr.on('data', chunk => {
      if (workerError.length < 64) workerError += chunk.toString('utf8', 0, 64 - workerError.length);
    });
    child.stdin.on('error', () => { failure ??= new Error('thumbnailInputFailed'); });
    child.once('error', () => { failure ??= new Error('thumbnailWorkerFailed'); });
    child.once('close', code => {
      clearTimeout(timer);
      if (failure || code !== 0) {
        const reason = workerError.trim() === 'thumbnailSourceExpired' ? 'thumbnailSourceExpired' : 'thumbnailCaptureFailed';
        reject(failure ?? new Error(reason)); return;
      }
      const bitmap = Buffer.concat(chunks);
      if (bitmap.length < 8) { reject(new Error('thumbnailOutputInvalid')); return; }
      const width = bitmap.readUInt32LE(0), height = bitmap.readUInt32LE(4);
      if (!width || width > 256 || !height || height > 144 || bitmap.length !== 8 + width * height * 4) {
        reject(new Error('thumbnailOutputInvalid')); return;
      }
      resolve({ width, height, bitmap: bitmap.subarray(8) });
    });
    child.stdin.end(JSON.stringify(target));
  });
  return { promise, cancel: () => { failure ??= new Error('thumbnailCancelled'); child.kill(); } };
}

function createSourceThumbnailLoader({ executablePath, inspectSource, encode,
  onTiming = () => {}, capture = captureSourceThumbnail, now = Date.now }) {
  let owner, disposed = false;
  const cache = new Map(), pending = new Map(), queue = [], active = new Set();
  const sameSource = (entry, source) => entry && entry.title === source.title && entry.kind === source.kind
    && entry.windowId === source.windowId && (source.kind !== 'monitor' || (entry.width === source.width
      && entry.height === source.height && entry.monitorOrigin?.x === source.monitorOrigin?.x
      && entry.monitorOrigin?.y === source.monitorOrigin?.y));
  function reset() {
    for (const job of pending.values()) {
      job.resolve([]);
      job.worker?.cancel();
    }
    cache.clear(); pending.clear(); queue.length = 0;
  }
  function pump() {
    while (!disposed && active.size < 2 && queue.length) {
      const visible = queue.findIndex(job => job.pickerIds.size > 0);
      const [job] = queue.splice(Math.max(0, visible), 1);
      active.add(job);
      void run(job).finally(() => {
        active.delete(job);
        if (pending.get(job.source.sourceId) === job) pending.delete(job.source.sourceId);
        pump();
      });
    }
  }
  async function run(job) {
    const started = now();
    const current = () => !disposed && owner === job.owner && pending.get(job.source.sourceId) === job;
    let result = [], outcome = 'failed', sourceExpired = false;
    try {
      const { source } = job;
      const monitor = source.kind === 'monitor';
      const target = monitor ? { ...source.monitorOrigin, width: source.width, height: source.height, device: source.title }
        : await inspectSource(source.sourceId);
      if (!current()) return;
      job.worker = capture(executablePath(), target, { monitor });
      const image = await job.worker.promise;
      if (!current()) return;
      const thumbnail = encode(image);
      if (typeof thumbnail !== 'string' || !/^data:image\/jpeg;base64,/.test(thumbnail)
          || Buffer.byteLength(thumbnail) > 64 * 1024) throw new Error('thumbnailOutputInvalid');
      result = [{ sourceId: job.source.sourceId, thumbnail }]; outcome = 'ready';
    } catch (error) {
      outcome = error.message === 'thumbnailTimeout' ? 'timeout' : 'failed';
      sourceExpired = error.message === 'thumbnailSourceExpired' || error.message === 'videoSourceExpired';
    } finally {
      if (current()) {
        const previous = cache.get(job.source.sourceId);
        const matching = sameSource(previous, job.source);
        const finishedAt = now();
        const failures = result.length ? 0 : (matching ? previous.failures : 0) + 1;
        // 失败只改变重试时间；确认来源失效或超过原寿命时不能再留旧图。
        let preview = matching && !sourceExpired ? previous.preview : undefined;
        if (result.length) preview = { result, capturedAt: finishedAt };
        else if (preview && finishedAt - preview.capturedAt >= MAX_PREVIEW_AGE_MS) preview = undefined;
        cache.delete(job.source.sourceId);
        cache.set(job.source.sourceId, { ...job.source, preview, failures, attemptedAt: finishedAt });
        while (cache.size > 24) cache.delete(cache.keys().next().value);
        onTiming({ stage: job.source.kind === 'monitor' ? 'sourceMonitorThumbnail' : 'sourceWindowThumbnail',
          durationMs: now() - started, outcome, sourceCount: 1 });
      }
      job.resolve(current() ? result : []);
    }
  }
  function load(state, source, pickerId) {
    if (disposed) return Promise.resolve([]);
    if (owner !== state) { reset(); owner = state; }
    const entry = cache.get(source.sourceId);
    const previous = sameSource(entry, source) ? entry : undefined;
    if (entry && !previous) cache.delete(source.sourceId);
    const time = now();
    const preview = previous?.preview;
    const cached = preview && time - preview.capturedAt < MAX_PREVIEW_AGE_MS ? preview.result : [];
    // 首次空图尽快重试；持续失败逐步退避，避免对不支持截图的应用不断创建进程。
    const retryMs = previous?.failures ? [1500, 5000, 15_000][Math.min(previous.failures - 1, 2)] : 10_000;
    if (previous && time - previous.attemptedAt < retryMs) {
      return Promise.resolve(cached);
    }
    let job = pending.get(source.sourceId);
    if (job && !sameSource(job.source, source)) {
      // 同一窗口改名时不使用旧快照；现有任务结束后由选择器再次请求。
      return Promise.resolve([]);
    }
    if (!job) {
      if (pending.size >= 32) return Promise.resolve(cached);
      job = { owner: state, source, pickerIds: new Set(), preloaded: false };
      job.promise = new Promise(resolve => { job.resolve = resolve; });
      pending.set(source.sourceId, job); queue.push(job);
    }
    if (pickerId === undefined) job.preloaded = true;
    else job.pickerIds.add(pickerId);
    pump();
    return cached.length ? Promise.resolve(cached) : job.promise;
  }

  function cancelPicker(pickerId) {
    for (const [sourceId, job] of pending) {
      if (!job.pickerIds.delete(pickerId) || job.pickerIds.size || job.preloaded) continue;
      pending.delete(sourceId);
      const index = queue.indexOf(job);
      if (index >= 0) queue.splice(index, 1);
      // 活动槽位等进程退出或身份检查收尾后再释放，避免突破截图并发上限。
      job.worker?.cancel();
      job.resolve([]);
    }
  }

  return { load, cancelPicker, dispose() { disposed = true; reset(); } };
}

module.exports = { captureSourceThumbnail, createSourceThumbnailLoader };
