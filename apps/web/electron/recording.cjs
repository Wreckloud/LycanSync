const { mkdir, readFile, writeFile, rename, open, stat, statfs } = require('node:fs/promises');
const { join, isAbsolute } = require('node:path');
const { randomUUID } = require('node:crypto');
const { createRecordingLibrary, recordingFileName } = require('./recording-library.cjs');

const RECORDING_CODES = new Set(['recordingShareUnavailable', 'recordingBusy', 'recordingPathInvalid',
  'recordingHardwareEncoderUnavailable', 'recordingEncoderStartFailed', 'recordingAudioEncoderUnavailable',
  'recordingOutputUnavailable', 'recordingModuleUnavailable', 'recordingApplicationAudioUnavailable',
  'recordingDiskFull', 'recordingWriteFailed', 'recordingHostExited', 'recordingStartTimedOut', 'recordingStopUnconfirmed', 'recordingVoiceUnavailable', 'recordingLibraryUnavailable']);

function recordingError(error) {
  return RECORDING_CODES.has(error?.message) ? error.message
    : error?.code === 'ENOSPC' ? 'recordingDiskFull' : 'recordingWriteFailed';
}

// 主进程唯一持有录像路径、文件段和输出状态；页面只能修改偏好及请求开始／停止。
function createRecording({ dataDirectory, host, getVideo, getApplicationName = () => '窗口', ensureAudio, releaseAudio, ensureVoice, releaseVoice, onChange, onDiagnostic,
  io = { mkdir, readFile, writeFile, rename, open, stat, statfs }, createId = randomUUID }) {
  const settingsPath = join(dataDirectory, 'recording-settings.json');
  const defaultDirectory = join(dataDirectory, 'recordings');
  let settings = { directory: defaultDirectory, autoRecord: false, applicationAudio: true, microphone: true, friends: true,
    videoHeight: 1080, videoFps: 60 };
  let loaded;
  let active;
  let latest;
  let media;
  let continuing = false;
  let resuming;
  let generation = 0;
  let diagnosticSequence = 0;
  let saveSettings = Promise.resolve();
  const library = createRecordingLibrary({ dataDirectory, isActive: id => active?.id === id });

  function snapshot() {
    const current = active ?? latest;
    return { holdingResources: Boolean(active), phase: current?.phase ?? 'idle', recordingId: current?.id ?? null, startedAt: current?.startedAt ?? null,
      bytes: current?.bytes ?? 0, error: current?.error ?? null, saved: Boolean(current?.saved),
      continuing, applicationAudio: current?.options.applicationAudio ?? settings.applicationAudio,
      mediaId: media?.id ?? null, mediaVoices: Boolean(media && !media.stopping && (media.options.microphone || media.options.friends)
        && active?.media === media && ['starting', 'recording'].includes(active.phase)) };
  }
  function publish() { onChange(snapshot()); }
  async function load() {
    loaded ??= (async () => {
      try {
        const value = JSON.parse(await io.readFile(settingsPath, 'utf8'));
        if (!value || !isAbsolute(value.directory) || !['applicationAudio', 'microphone', 'friends'].every(key => typeof value[key] === 'boolean')) {
          throw new Error('recordingPathInvalid');
        }
        const { autoRecord = false } = value;
        const videoHeight = value.videoHeight ?? 1080, videoFps = value.videoFps ?? 60;
        if (typeof autoRecord !== 'boolean' || ![720, 1080, 1440].includes(videoHeight) || ![30, 60, 120].includes(videoFps)) throw new Error('recordingPathInvalid');
        settings = { directory: value.directory, autoRecord, applicationAudio: value.applicationAudio, microphone: value.microphone, friends: value.friends,
          videoHeight, videoFps };
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    })();
    await loaded;
    return { ...settings };
  }
  async function configure(patch) {
    await load();
    const result = saveSettings.then(async () => {
      if (active || continuing) throw new Error('recordingBusy');
      const next = { ...settings, ...patch };
      if (typeof next.directory !== 'string' || !isAbsolute(next.directory) || next.directory.includes('\0')
          || !['autoRecord', 'applicationAudio', 'microphone', 'friends'].every(key => typeof next[key] === 'boolean')
          || ![720, 1080, 1440].includes(next.videoHeight) || ![30, 60, 120].includes(next.videoFps)) throw new Error('recordingPathInvalid');
      await io.mkdir(dataDirectory, { recursive: true });
      await io.writeFile(settingsPath + '.pending', JSON.stringify(next));
      await io.rename(settingsPath + '.pending', settingsPath);
      settings = next;
      return { ...settings };
    });
    saveSettings = result.catch(() => {});
    return result;
  }
  async function updateSize(current) {
    try { current.bytes = (await io.stat(current.path)).size; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  async function acquireMedia(current) {
    if (media) throw new Error('recordingBusy');
    const shared = { id: current.id, videoSessionId: current.videoSessionId, options: current.options };
    media = shared;
    current.media = shared;
    publish();
    await host.setRecordingFrameRate(shared.videoSessionId, shared.options.videoFps);
    shared.videoPrepared = true;
    if (shared.cancelled) throw new Error('recordingCancelled');
    if (shared.options.applicationAudio) {
      shared.audioPreparing = true;
      try { await ensureAudio(shared.videoSessionId); shared.audioAcquired = true; }
      catch { throw new Error('recordingApplicationAudioUnavailable'); }
      finally { shared.audioPreparing = false; }
    }
    if (shared.options.microphone || shared.options.friends) {
      if (shared.cancelled) throw new Error('recordingCancelled');
      shared.voicePreparing = true;
      try { await ensureVoice(shared.id); shared.voiceAcquired = true; }
      catch { throw new Error('recordingVoiceUnavailable'); }
      finally { shared.voicePreparing = false; }
    }
    return shared.id;
  }
  async function cancelPreparing(shared) {
    if (!shared) return;
    shared.cancelled = true; shared.stopping = true;
    if (shared.audioPreparing) await releaseAudio(shared.videoSessionId);
    if (shared.voicePreparing) await releaseVoice(shared.id);
  }
  async function finishMedia(current) {
    const shared = current.media;
    if (!shared) return;
    current.media = undefined;
    shared.stopping = true;
    const cleanups = [];
    if (shared.voiceAcquired) { shared.voiceAcquired = false; cleanups.push(releaseVoice(shared.id)); }
    if (shared.audioAcquired) { shared.audioAcquired = false; cleanups.push(releaseAudio(shared.videoSessionId)); }
    if (shared.videoPrepared) { shared.videoPrepared = false; cleanups.push(host.setRecordingFrameRate(shared.videoSessionId, 0)); }
    const results = await Promise.allSettled(cleanups);
    if (media === shared) media = undefined;
    publish();
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
  }
  async function start(previousId, continuationVersion) {
    await load();
    if (continuationVersion !== undefined && continuationVersion !== generation) throw new Error('recordingCancelled');
    if (active || (continuing && continuationVersion === undefined)) throw new Error('recordingBusy');
    if (previousId !== undefined && (latest?.id !== previousId || latest.error || !['saved', 'idle'].includes(latest.phase))) throw new Error('recordingSessionMismatch');
    const video = getVideo();
    if (!video || video.starting || video.stopping) throw new Error('recordingShareUnavailable');
    generation++;
    const current = { id: createId(), videoSessionId: video.sessionId, applicationName: getApplicationName(video), kind: 'recording', options: { ...settings },
      diagnosticId: ++diagnosticSequence, requestedAt: performance.now(),
      phase: 'starting', startedAt: null, bytes: 0, error: null, saved: false };
    current.librarySessionId = previousId ? latest.librarySessionId : current.id;
    active = current; publish();
    current.start = (async () => {
      try {
        await library.ready();
        await io.mkdir(current.options.directory, { recursive: true });
        const space = await io.statfs(current.options.directory);
        if (space.bavail * space.bsize < 256 * 1024 * 1024) throw new Error('recordingDiskFull');
        current.path = join(current.options.directory, recordingFileName(current.applicationName, 'recording', current.id));
        // 独占预留，绝不覆盖已有文件；失败时保留部分录像供用户检查。
        const file = await io.open(current.path, 'wx'); await file.close();
        await library.register(current); current.registered = true;
        if (active !== current || current.phase !== 'starting' || getVideo() !== video) throw new Error('recordingShareUnavailable');
        const pipelineId = await acquireMedia(current);
        if (active !== current || current.phase !== 'starting' || getVideo() !== video) throw new Error('recordingShareUnavailable');
        current.hostStarted = true;
        const started = await host.startRecording(current.videoSessionId, current.id, current.path, current.options.applicationAudio,
          current.options.microphone || current.options.friends, pipelineId, current.options);
        if (active !== current || current.phase !== 'starting') throw new Error('recordingShareUnavailable');
        if (current.hostEnded) throw new Error(current.error ?? 'recordingWriteFailed');
        current.phase = 'recording'; current.startedAt = Date.now();
        current.monotonicStart = performance.now(); current.width = started?.width; current.height = started?.height;
        onDiagnostic({ operationId: current.diagnosticId, stage: 'recordingStarted', startupMs: Math.round(performance.now() - current.requestedAt), applicationAudio: current.options.applicationAudio,
          width: started?.width, height: started?.height, configuredFrameRate: started?.frameRate,
          encoder: started?.encoder, configuredRateControl: started?.configuredRateControl, configuredLookahead: started?.configuredLookahead,
          microphone: current.options.microphone, friends: current.options.friends }); publish(); return snapshot();
      } catch (error) {
        const cancelled = current.phase === 'stopping' && !current.error;
        if (current.hostStarted) {
          try { await host.stopRecording(current.videoSessionId, current.id); }
          catch (stopError) { current.error = recordingError(stopError); }
        }
        if (current.error === 'recordingStopUnconfirmed') {
          current.phase = 'failed'; publish();
          throw new Error(current.error);
        }
        await finishMedia(current).catch(error => { current.error ??= recordingError(error); });
        current.phase = cancelled ? 'idle' : 'failed';
        if (!cancelled) current.error ??= recordingError(error);
        if (current.registered && !cancelled) {
          try { await library.finish(current); }
          catch { current.error = 'recordingLibraryUnavailable'; }
        }
        if (active === current) { active = undefined; latest = current; publish(); }
        if (!cancelled) onDiagnostic({ operationId: current.diagnosticId, stage: 'recordingFailed', code: current.error });
        throw new Error(cancelled ? 'recordingCancelled' : current.error);
      }
    })();
    return current.start;
  }
  async function stop(preserveContinuation = false) {
    if (!preserveContinuation) {
      generation++;
      continuing = false;
    }
    const current = active;
    if (!current) return snapshot();
    if (current.stop) return current.stop;
    const stopRequestedAt = performance.now();
    current.phase = 'stopping'; publish();
    current.stop = (async () => {
      try {
        await cancelPreparing(current.media);
        if (current.hostStarted && !current.hostEnded) {
          const result = await host.stopRecording(current.videoSessionId, current.id);
          current.hostEnded = true;
          current.outputFrames = result?.outputFrames ?? current.outputFrames ?? 0;
        }
        if (current.start) await current.start.catch(() => {});
        await finishMedia(current);
        await updateSize(current);
        current.saved = current.startedAt !== null && current.outputFrames > 0 && current.bytes > 0 && !current.error;
        current.durationMs = current.monotonicStart === undefined ? null : Math.max(0, Math.round(performance.now() - current.monotonicStart));
        if (current.registered) await library.finish(current);
        current.phase = current.error ? 'failed' : current.saved ? 'saved' : 'idle';
        onDiagnostic({ operationId: current.diagnosticId, stage: 'recordingStopped', ...(current.error ? { code: current.error } : {}), bytes: current.bytes, outputFrames: current.outputFrames ?? 0,
          durationMs: current.durationMs ?? 0, stopMs: Math.round(performance.now() - stopRequestedAt), saved: current.saved });
      } catch (error) {
        current.phase = 'failed'; current.error = recordingError(error);
        // 只有输出停止未确认才继续阻挡；落盘或音频清理失败不能把已停止输出永久锁住。
        if (current.hostEnded || !current.hostStarted) {
          if (active === current) { active = undefined; latest = current; }
        }
        onDiagnostic({ operationId: current.diagnosticId, stage: 'recordingFailed', code: current.error });
        publish(); throw new Error(current.error);
      }
      if (active === current) { active = undefined; latest = current; }
      publish(); return snapshot();
    })();
    return current.stop;
  }
  function hostEvent(_state, event) {
    const current = active;
    if (!current || current.id !== event.recordingId || event.event === 'recordingStarted') return;
    current.hostEnded = true;
    current.outputFrames = event.outputFrames ?? 0;
    if (current.error === 'recordingStopUnconfirmed') current.error = null;
    if (event.code) current.error = RECORDING_CODES.has(event.code) ? event.code : 'recordingWriteFailed';
    if (current.phase === 'failed') current.stop = undefined;
    if (current.phase === 'recording' || current.phase === 'failed') void stop().catch(() => {});
  }
  async function withVideoChange(operation, { resumeInBackground = false } = {}) {
    // 下一次改画面要等上一段续录确认，不能和新编码器同时重设画布。
    if (resuming) await resuming;
    if (continuing) throw new Error('recordingBusy');
    if (!active) return operation();
    if (active.phase !== 'recording') throw new Error('recordingBusy');
    const previousId = active.id;
    // 旧片段还在收尾时，主动停止也应使本次续录失效。
    const version = generation;
    continuing = true;
    let background = false;
    const finish = () => { continuing = false; publish(); };
    try {
      await stop(true);
      const result = await operation();
      if (version === generation && getVideo()) {
        const resume = start(previousId, version).catch(() => {
          // 共享配置已完成，本地输出失败由录像状态反馈。
        });
        if (resumeInBackground) {
          background = true;
          resuming = resume.finally(() => { resuming = undefined; finish(); });
        } else await resume;
      }
      return result;
    } finally { if (!background) finish(); }
  }
  return { defaultDirectory, load, configure, start, stop, hostEvent, withVideoChange, snapshot, library,
    get media() { return media; },
    async stopAll() {
      let cancellationFailure;
      if (media) {
        media.stopping = true; publish();
        try { await cancelPreparing(media); } catch (error) { cancellationFailure = error; }
      }
      await stop();
      if (cancellationFailure) throw cancellationFailure;
      return snapshot();
    },
    async failMedia(id, code) {
      if (media?.id !== id) throw new Error('recordingSessionMismatch');
      if (!['recordingVoiceUnavailable', 'recordingApplicationAudioUnavailable'].includes(code)) throw new Error('recordingSessionMismatch');
      if (active) active.error = code;
      return this.stopAll();
    },
    get active() { return active; },
    async status() { if (active?.path) await updateSize(active); return snapshot(); },
  };
}

module.exports = { createRecording };
