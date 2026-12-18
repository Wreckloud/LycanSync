const { randomUUID } = require('node:crypto');
const { validNativeAudioSessionId } = require('./native-audio-session.cjs');

// 间隔超过 200 ms 的心跳才取现场，避免 250 ms 的停顿被旧采样周期掩盖。
const LOOP_SAMPLE_MS = 100;
const WORKLET_CONNECT_TIMEOUT_MS = 5000;
const SNAPSHOT_TIMEOUT_MS = 500;

function mainStallSinceHeartbeat(audio, now) {
  const windowMs = Math.round(now - audio.loopTick);
  const delayMs = windowMs - LOOP_SAMPLE_MS;
  if (delayMs < 100) return null;
  const cpu = audio.loopThreadCpu && process.threadCpuUsage(audio.loopThreadCpu);
  const { video, lastWindowChangeAt } = audio.stallContext();
  const age = at => at == null ? null : Math.max(0, Math.round(now - at));
  const sync = video?.lastSlowTextureSync;
  const ack = video?.lastSlowTextureAck;
  return {
    at: now, delayMs, windowMs, threadCpuMs: cpu ? Math.round((cpu.user + cpu.system) / 1000) : null,
    // 只留主窗口、当前采集及慢纹理操作相对心跳的时间，不持有窗口或旧共享对象。
    context: {
      windowChangeAgeMs: age(lastWindowChangeAt), captureStartAgeMs: age(video?.startedAt),
      suspensionChangeAgeMs: age(video?.suspensionChangedAt), suspended: video?.suspended ?? null,
      textureSyncStage: sync?.stage ?? null, textureSyncMs: sync?.durationMs ?? null, textureSyncAgeMs: age(sync?.at),
      textureAckMs: ack?.durationMs ?? null, textureAckAgeMs: age(ack?.at),
    },
  };
}

function microphoneDelivery(audio, snapshot) {
  const now = performance.now();
  const stall = mainStallSinceHeartbeat(audio, now) ?? audio.lastStall;
  return {
    ...snapshot,
    lastMainStallMs: stall?.delayMs ?? null,
    lastMainStallAgeMs: stall ? Math.round(now - stall.at) : null,
    mainStallWindowMs: stall?.windowMs ?? null,
    mainStallThreadCpuMs: stall?.threadCpuMs ?? null,
    mainStallContext: stall?.context ?? null,
    hostDroppedChunks: audio.hostDroppedChunks,
    hostDropSampleAgeMs: audio.hostSampleAt === null ? null : Math.round(now - audio.hostSampleAt),
  };
}

function droppedChunks(hostDrops, snapshot) {
  return hostDrops === null || !snapshot ? null
    : hostDrops + snapshot.deliveryDroppedChunks + snapshot.rendererDroppedChunks + snapshot.workletDroppedChunks;
}

function validMicrophoneSettings(settings) {
  return settings && typeof settings === 'object' && !Array.isArray(settings)
    && Object.keys(settings).length === 5
    && typeof settings.inputGain === 'number' && Number.isFinite(settings.inputGain)
    && settings.inputGain >= 0 && settings.inputGain <= 2
    && typeof settings.noiseSuppression === 'boolean'
    && typeof settings.autoGainControl === 'boolean'
    && typeof settings.voiceEnhancement === 'boolean'
    && typeof settings.echoCancellation === 'boolean';
}

// 主进程保留设备、权限和会话控制。每次开麦只转交一次端口，停止后不复用交付进程。
function createNativeMicrophone({ host: obsAudioHost, getWindow, createChannel, forkDelivery, isClosing,
  stallContext, writeDiagnostic: writeMediaDiagnostic, platform = process.platform }) {
  let nativeMicrophoneSession;
  let lastMicrophoneDroppedChunks = 0;

  function connectWorklet(audio) {
    const child = forkDelivery();
    audio.child = child;
    const { port1, port2 } = createChannel();
    return new Promise((resolve, reject) => {
      audio.connectTimeout = setTimeout(() => reject(new Error('microphoneWorkletTimedOut')), WORKLET_CONNECT_TIMEOUT_MS);
      audio.cancelConnect = () => reject(new Error('microphoneCaptureSessionStopped'));
      const fail = (code, snapshot) => {
        if (audio.stopping || nativeMicrophoneSession !== audio) return;
        if (!audio.connected) reject(new Error(code));
        else if (!audio.hostReady && code === 'microphoneCapturePipeClosed') {
          // 启动失败时管道可能先关闭，等待宿主返回更具体的错误。
          audio.pipeClosed = true;
        } else notifyNativeMicrophoneError(audio, code, snapshot);
      };
      child.once('error', () => fail('microphoneDeliveryExited'));
      child.once('exit', () => {
        audio.exited = true;
        audio.pendingSnapshot?.finish(null);
        fail('microphoneDeliveryExited');
      });
      child.on('message', message => {
        if (audio.stopping || nativeMicrophoneSession !== audio) return;
        switch (message.type) {
          case 'listening':
            try {
              getWindow().webContents.postMessage('media:native-microphone-port', audio.sessionId, [port2]);
              audio.transferred = true;
            } catch (error) { reject(error); }
            break;
          case 'ready':
            audio.connected = true;
            resolve();
            break;
          case 'failure':
            fail(message.code, message.snapshot);
            break;
          case 'gap':
            void writeMediaDiagnostic({ stage: 'microphonePipeReadResumed', ...microphoneDelivery(audio, message.snapshot) });
            break;
          case 'snapshot':
            if (audio.pendingSnapshot?.id === message.id) audio.pendingSnapshot.finish(message.snapshot);
            break;
        }
      });
      child.postMessage({ sessionId: audio.sessionId, pipeId: audio.pipeId }, [port1]);
    }).finally(() => {
      if (!audio.transferred) port2.close();
      clearTimeout(audio.connectTimeout);
      audio.cancelConnect = null;
    });
  }

  // 只在采样时跨进程取一次统计。超时保留未知值，不让迟到回复覆盖下一次采样。
  function readDelivery(audio) {
    if (!audio.connected || audio.exited) return Promise.resolve(null);
    if (audio.pendingSnapshot) return audio.pendingSnapshot.promise;
    const id = ++audio.snapshotId;
    const { promise, resolve } = Promise.withResolvers();
    const timer = setTimeout(() => finish(null), SNAPSHOT_TIMEOUT_MS);
    function finish(snapshot) {
      clearTimeout(timer);
      audio.pendingSnapshot = null;
      resolve(snapshot);
    }
    audio.pendingSnapshot = { id, promise, finish };
    try { audio.child.postMessage({ type: 'snapshot', id }); }
    catch { finish(null); } // 交付进程退出时由退出事件负责通知，诊断不可影响通话。
    return promise;
  }

  function cancelDelivery(audio) {
    if (audio.stopping) return;
    audio.stopping = true;
    clearInterval(audio.loopTimer);
    audio.cancelConnect?.();
    audio.pendingSnapshot?.finish(null);
  }

  function releaseDeliveryProcess(audio) {
    const child = audio.child;
    audio.child = null;
    if (!child || audio.exited) return;
    // 快速取消时子进程可能还没有 PID，此时直接 kill 不生效。仅收尾原进程。
    if (child.pid === undefined) child.once('spawn', () => child.kill());
    else child.kill();
  }

  function notifyNativeMicrophoneError(audio, code, snapshot) {
    if (!audio || nativeMicrophoneSession !== audio || audio.failureNotified || audio.stopping) return;
    audio.failureNotified = true;
    const safeCode = /^[a-z][A-Za-z0-9]{0,63}$/.test(code) ? code : 'microphoneCaptureFailed';
    void writeMediaDiagnostic({ stage: 'microphoneCaptureFailed', code: safeCode, ...microphoneDelivery(audio, snapshot) });
    const mainWindow = getWindow();
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('media:native-microphone-error', { sessionId: audio.sessionId, code: safeCode });
    }
    // 宿主管理器记录停止失败；错误通知与主动停止使用同一结果，不能提前清除会话身份。
    void stopNativeMicrophoneCapture(audio.sessionId, code === 'microphoneWorkletClosed' ? 'workletClosed' : 'deliveryFailure').catch(() => {});
  }

  async function startNativeMicrophoneCapture(sessionId, settings, deviceId, pushToTalk) {
    if (isClosing() || platform !== 'win32') throw new Error('platformUnsupported');
    if (!validNativeAudioSessionId(sessionId) || !validMicrophoneSettings(settings)) {
      throw new Error('invalidMicrophoneCaptureStart');
    }
    if (nativeMicrophoneSession) {
      if (nativeMicrophoneSession.sessionId === sessionId && !nativeMicrophoneSession.stopping) {
        return nativeMicrophoneSession.startPromise;
      }
      throw new Error('microphoneCaptureAlreadyRunning');
    }
    lastMicrophoneDroppedChunks = 0;
    const pipeId = randomUUID();
    const audio = {
      sessionId, pipeId, stallContext, snapshotId: 0, stopping: false, failureNotified: false,
      hostDroppedChunks: null, hostSampleAt: null, hostStarted: false, hostReady: false,
      loopTick: performance.now(), loopThreadCpu: process.threadCpuUsage?.(), lastStall: null,
    };
    // 用同一窗口的墙钟和主线程 CPU 时间区分忙算与等待；不为正常音频包额外采样。
    audio.loopTimer = setInterval(() => {
      const now = performance.now();
      audio.lastStall = mainStallSinceHeartbeat(audio, now) ?? audio.lastStall;
      audio.loopTick = now;
      audio.loopThreadCpu = process.threadCpuUsage?.();
    }, LOOP_SAMPLE_MS);
    audio.loopTimer.unref();
    nativeMicrophoneSession = audio;
    audio.startPromise = (async () => {
      try {
        await connectWorklet(audio);
        if (nativeMicrophoneSession !== audio || audio.stopping) throw new Error('microphoneCaptureSessionStopped');
        audio.hostStarted = true;
        const format = await obsAudioHost.start(pipeId, sessionId, settings, deviceId, pushToTalk);
        if (nativeMicrophoneSession !== audio || audio.stopping) throw new Error('microphoneCaptureSessionStopped');
        if (audio.pipeClosed) throw new Error('microphoneCapturePipeClosed');
        audio.hostReady = true;
        return format;
      } catch (error) {
        if (!audio.hostStarted && !audio.stopping) {
          cancelDelivery(audio);
          releaseDeliveryProcess(audio);
        }
        if (nativeMicrophoneSession === audio) {
          if (audio.hostStarted) {
            try { await stopNativeMicrophoneCapture(sessionId, 'startFailure'); }
            catch (stopError) {
              // 参数校验或创建进程之前失败时，宿主没有接管这个会话。
              if (stopError.message === 'microphoneCaptureSessionMismatch' && nativeMicrophoneSession === audio) {
                nativeMicrophoneSession = undefined;
              }
            }
          } else nativeMicrophoneSession = undefined;
        }
        if (error.message !== 'microphoneCaptureSessionStopped') {
          const code = /^[a-z][A-Za-z0-9]{0,63}$/.test(error.message) ? error.message : 'microphoneCaptureStartFailed';
          void writeMediaDiagnostic({ stage: 'microphoneStartFailed', code });
        }
        throw error;
      }
    })();
    return audio.startPromise;
  }

  async function stopNativeMicrophoneCapture(sessionId, source) {
    const audio = nativeMicrophoneSession;
    if (!audio) return { changed: false };
    if (audio.sessionId !== sessionId) throw new Error('microphoneCaptureSessionMismatch');
    if (audio.stopPromise) return audio.stopPromise;
    const releaseSession = () => {
      if (nativeMicrophoneSession !== audio) return;
      lastMicrophoneDroppedChunks = droppedChunks(audio.hostDroppedChunks, audio.lastSnapshot);
      nativeMicrophoneSession = undefined;
    };
    audio.stopPromise = (async () => {
      // 立即撤销页面交付，但保持管道排空至宿主停止，避免正常停止被误报为写管道故障。
      cancelDelivery(audio);
      if (audio.child && !audio.exited) {
        try { audio.child.postMessage({ type: 'drain' }); }
        catch {
          // 通道已断时直接撤销交付，不得因此跳过宿主停止。
          releaseDeliveryProcess(audio);
        }
      }
      try { return audio.hostStarted ? await obsAudioHost.stop(sessionId, source, releaseSession) : { changed: false }; }
      finally { releaseDeliveryProcess(audio); }
    })().then(result => {
      releaseSession();
      return result;
    }).catch(error => {
      // 停止失败仍占用会话；允许之后核对迟到的宿主退出，但不把重试当作已经成功。
      audio.stopPromise = undefined;
      throw error;
    });
    return audio.stopPromise;
  }

  async function diagnostics() {
    const diagnostics = {};
    const microphone = nativeMicrophoneSession;
    let microphoneDrops = null;
    diagnostics.microphoneCapture = null;
    if (microphone && !microphone.stopping) {
      const delivery = readDelivery(microphone);
      try {
        const capture = await obsAudioHost.getDiagnostics(microphone.sessionId);
        microphoneDrops = capture.droppedChunks;
        if (nativeMicrophoneSession === microphone && !microphone.stopping) {
          diagnostics.microphoneCapture = { sourceState: capture.sourceState, sourceFrames: capture.sourceFrames,
            framesReceived: capture.framesReceived, pushToTalk: capture.pushToTalk, transmissionAllowed: capture.transmissionAllowed,
            processingMetrics: capture.processingMetrics, echoMetrics: capture.echoMetrics };
        }
        microphone.hostDroppedChunks = microphoneDrops;
        microphone.hostSampleAt = performance.now();
      } catch { /* 可选统计缺失不终止语音；报告保留未知值。 */ }
      const snapshot = await delivery;
      if (nativeMicrophoneSession !== microphone || microphone.stopping) {
        diagnostics.microphoneCapture = null;
        microphoneDrops = null;
      } else {
        microphone.lastSnapshot = snapshot;
        if (snapshot) diagnostics.microphoneDelivery = microphoneDelivery(microphone, snapshot);
      }
    }
    diagnostics.microphoneCaptureDroppedChunks = microphone
      ? droppedChunks(microphoneDrops, microphone.lastSnapshot) : lastMicrophoneDroppedChunks;
    return diagnostics;
  }

  function notifyFailure(sessionId, code) {
    if (nativeMicrophoneSession?.sessionId === sessionId) notifyNativeMicrophoneError(nativeMicrophoneSession, code);
  }

  function setTransmission(sessionId, pushToTalk, held, epoch) {
    if (nativeMicrophoneSession?.sessionId === sessionId && !nativeMicrophoneSession.stopping) {
      obsAudioHost.setTransmission(sessionId, pushToTalk, held, epoch);
    }
  }

  return { start: startNativeMicrophoneCapture, stop: stopNativeMicrophoneCapture,
    notifyFailure, diagnostics, setTransmission,
    configure: (sessionId, settings) => obsAudioHost.configure(sessionId, settings),
    cancelTransmission: () => { if (nativeMicrophoneSession) obsAudioHost.cancelTransmission(nativeMicrophoneSession.sessionId); },
    get sessionId() { return nativeMicrophoneSession?.sessionId; } };
}

module.exports = { createNativeMicrophone, validMicrophoneSettings };
