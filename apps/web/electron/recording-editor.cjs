const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const runFile = promisify(execFile);
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const { dirname, join, basename } = require('node:path');
const { recordingFileName } = require('./recording-library.cjs');
const CANCELLED_MESSAGE = '已取消保存片段。';

function createRecordingEditor({ library, executablePath, onProgress, onDiagnostic, spawnProcess = spawn, execProcess = runFile }) {
  let active;
  const frameRateProbes = new Map();
  async function exportClip(requestId, sourceId, startMs, endMs) {
    if (active) throw new Error('已有片段正在保存，请稍后再试。');
    if (!/^[a-f0-9-]{36}$/i.test(requestId) || !Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs)
        || startMs < 0 || endMs - startMs < 100) throw new Error('请选择至少 0.1 秒的片段。');
    const preparation = Promise.withResolvers();
    const task = active = { requestId, child: null, cancelled: false, cancelPreparation: preparation.reject, registering: false, done: null };
    task.done = (async () => {
      let temporary; let destination; let renamed = false; let registered = false;
      try {
        // 读取阶段没有独占文件或编码进程，取消可先结束，索引仍按原顺序提交。
        const sourceReady = (async () => {
          const source = await library.entry(sourceId);
          if (task.cancelled) throw new Error(CANCELLED_MESSAGE);
          return { source, sourcePath: await library.filePath(sourceId) };
        })();
        const { source, sourcePath } = await Promise.race([sourceReady, preparation.promise]);
        task.cancelPreparation = null;
        if (task.cancelled) throw new Error(CANCELLED_MESSAGE);
        if (source.durationMs !== null && endMs > source.durationMs + 100) throw new Error('片段超出了录像时长。');
        const id = randomUUID();
        destination = join(dirname(sourcePath), recordingFileName(source.applicationName, 'clip', id));
        const pendingPath = destination + '.partial';
        const reservation = await fs.open(pendingPath, 'wx'); temporary = pendingPath;
        await reservation.close();
        if (task.cancelled) throw new Error(CANCELLED_MESSAGE);
        await new Promise((resolve, reject) => {
          const child = task.child = spawnProcess(executablePath, [sourcePath, temporary, String(startMs), String(endMs)],
            { windowsHide: true, cwd: dirname(executablePath), stdio: ['ignore', 'pipe', 'pipe'] });
          let lines = ''; let diagnostics = '';
          child.stdout.on('data', chunk => {
            lines += chunk.toString();
            const parts = lines.split(/\r?\n/); lines = parts.pop();
            for (const part of parts) if (/^\d{1,3}$/.test(part)) onProgress({ requestId, percent: Math.min(100, Number(part)) });
          });
          child.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk.toString()).slice(-2048); });
          child.once('error', reject);
          child.once('close', code => {
            task.child = null;
            if (task.cancelled) reject(new Error(CANCELLED_MESSAGE));
            else if (code !== 0) { onDiagnostic?.({ stage: 'recordingClipFailed', code, message: diagnostics.replaceAll(sourcePath, '[recording]').replaceAll(temporary, '[clip]') }); reject(new Error('片段保存失败，请检查磁盘空间或使用系统播放器确认原片能够播放。')); }
            else resolve();
          });
        });
        if (task.cancelled) throw new Error(CANCELLED_MESSAGE);
        await fs.rename(temporary, destination); renamed = true; temporary = null;
        if (task.cancelled) throw new Error(CANCELLED_MESSAGE);
        const clip = { id, librarySessionId: source.sessionId, path: destination, kind: 'clip',
          applicationName: source.applicationName, durationMs: endMs - startMs,
          width: source.width ? source.width & ~1 : null, height: source.height ? source.height & ~1 : null };
        task.registering = true;
        onProgress({ requestId, percent: 100, registering: true });
        const { createdAt, bytes } = await library.register(clip); registered = true;
        return { id, sessionId: source.sessionId, kind: 'clip', applicationName: clip.applicationName || '',
          fileName: basename(destination), createdAt, durationMs: clip.durationMs,
          width: clip.width, height: clip.height, bytes, state: 'saved', availability: 'available' };
      } catch (error) {
        if (error.code === 'ENOENT') throw new Error('剪辑工具或原片不可用，请检查安装与录像文件。');
        if (['ENOSPC', 'EACCES', 'EPERM'].includes(error.code)) throw new Error('无法保存片段，请检查录像目录的空间与写入权限。');
        if (['recordingFileUnavailable', 'recordingEntryMissing', 'recordingBusy'].includes(error.message)) throw new Error('原片暂时无法读取，请关闭剪辑窗口后重新选择。');
        if (error.message === 'recordingLibraryUnavailable') throw new Error('录像列表未能保存，请检查录像目录后重试。');
        throw error;
      } finally {
        // 只删除本任务独占创建、尚未登记的半成品；原片始终只读。
        for (const file of [temporary, renamed && !registered && destination].filter(Boolean)) {
          try { await fs.unlink(file); }
          catch (error) { if (error.code !== 'ENOENT') onDiagnostic?.({ stage: 'recordingClipCleanupFailed', message: error.code }); }
        }
      }
    })();
    try { return await task.done; } finally { if (active === task) active = null; }
  }
  async function cancel(requestId) {
    const task = active;
    if (!task || requestId !== undefined && task.requestId !== requestId) return;
    if (task.registering) {
      if (requestId !== undefined) return;
    } else {
      task.cancelled = true;
      task.cancelPreparation?.(new Error(CANCELLED_MESSAGE));
      task.child?.kill();
    }
    await task.done.catch(() => {});
  }
  async function frameRate(id) {
    const { path, fileIdentity } = await library.fileSource(id);
    const key = JSON.stringify([path, fileIdentity]);
    const pending = frameRateProbes.get(key);
    if (pending) return pending;

    const probe = execProcess(executablePath, ['--frame-rate', path], { windowsHide: true, timeout: 10000, maxBuffer: 4096 })
      .then(({ stdout }) => {
        const match = /^(\d+) (\d+)$/.exec(stdout.trim());
        if (!match || !Number(match[1]) || !Number(match[2])) throw new Error('无法读取录像帧率。');
        return Number(match[1]) / Number(match[2]);
      }).finally(() => frameRateProbes.delete(key));
    frameRateProbes.set(key, probe);
    return probe;
  }
  return { exportClip, cancel, frameRate };
}
module.exports = { createRecordingEditor };
