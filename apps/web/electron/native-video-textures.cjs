const { randomUUID } = require('node:crypto');

// 负责 Electron 纹理引用和宿主句柄；会话停止必须等待接收方释放，不能提前复用槽位。
const TEXTURE_TRANSFER_TIMEOUT_MS = 5_000;
const SLOW_TEXTURE_MS = 50;

const syncDelayStages = { import: 'textureImportDelayed', submit: 'textureSubmitDelayed', release: 'textureReleaseDelayed' };

function createNativeVideoTextures({ getVideo, getBridge, getWindow, sharedTexture,
  writeDiagnostic: writeMediaDiagnostic, recordFailure: recordVideoFailure, notifyFailure: notifyNativeVideoError }) {
  const helperProcessBridges = new WeakMap();

  function recordTextureStep(video, stage, startedAt) {
    const at = performance.now();
    const elapsed = at - startedAt;
    if (elapsed < SLOW_TEXTURE_MS) return at;
    const step = { stage, at, durationMs: Math.round(elapsed) };
    // 回执等待包含渲染端和调度时间，不能算成主线程同步执行。
    if (stage === 'ack') video.lastSlowTextureAck = step;
    else {
      video.lastSlowTextureSync = step;
      if (elapsed >= 1_000) void writeMediaDiagnostic({ stage: syncDelayStages[stage], durationMs: step.durationMs });
    }
    return at;
  }

  function releaseHelperProcessBridge(state) {
    const bridge = helperProcessBridges.get(state);
    if (!bridge) return;
    bridge.release();
    helperProcessBridges.delete(state);
  }

  function waitForRelease(video) {
    if (!video.imported.size && !video.pendingSlotReleases.size) return;
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        video.onTextureReleased = undefined;
        resolve();
      };
      const timer = setTimeout(finish, 1_200);
      video.onTextureReleased = () => {
        if (!video.imported.size && !video.pendingSlotReleases.size) finish();
      };
    });
  }

  function releaseNativeVideoSlot(state, sessionId, slotIndex) {
    return state.releaseSharedTextureSlot(sessionId, slotIndex);
  }

  function handleNativeSharedTextureFrame(state, frame) {
    const video = getVideo();
    if (!video || video.sessionId !== frame.sessionId || video.stopping || video.suspended) {
      if (video && video.sessionId === frame.sessionId && !video.imported.has(frame.slotIndex)) {
        void releaseNativeVideoSlot(state, frame.sessionId, frame.slotIndex).catch(() => {});
      }
      return;
    }
    const transferStarted = performance.now();
    video.helperState = state;
    if (!video.sourceFrameReceived) {
      video.sourceFrameReceived = true;
      void writeMediaDiagnostic({ stage: 'obsSourceFirstFrame', durationMs: Math.round(performance.now() - video.startedAt) });
    }
    video.frameWidth = frame.contentSize.width;
    video.frameHeight = frame.contentSize.height;
    // 宿主仅为可映射到窗口客户区的来源报告缩放前尺寸。
    video.annotationFrameSize = frame.sourceSize;
    let helperBridge = helperProcessBridges.get(state);
    let owned;
    let imported;
    let importStage = 'loadBridge';
    const releaseSlot = () => {
      if (!video.imported.delete(frame.slotIndex)) return;
      if (state.alive && !state.closed) {
        video.pendingSlotReleases.add(frame.slotIndex);
        void releaseNativeVideoSlot(state, video.sessionId, frame.slotIndex).catch((error) => {
          if (getVideo() !== video) return;
          if (!video.failureNotified) recordVideoFailure('releaseTextureSlot', error, frame);
          notifyNativeVideoError(video, 'sharedTextureSlotReleaseFailed');
        }).finally(() => {
          video.pendingSlotReleases.delete(frame.slotIndex);
          video.onTextureReleased?.();
        });
      } else video.onTextureReleased?.();
    };
    try {
      const nativeMediaBridge = getBridge();
      if (!helperBridge) {
        importStage = 'openHelper';
        helperBridge = nativeMediaBridge.openSpawnedMediaHelper(state.child.pid, state.executablePath);
        helperProcessBridges.set(state, helperBridge);
      }
      importStage = 'validateTexturePool';
      if (video.imported.has(frame.slotIndex) || video.imported.size >= 3) {
        throw new Error('sharedTexturePoolInvariantFailed');
      }
      importStage = 'duplicateHandle';
      owned = helperBridge.duplicateSharedTexture(frame.sourceHandleHex);
      importStage = 'importTexture';
      imported = owned.withImportHandle(ntHandle => sharedTexture.subtle.importSharedTexture({
        pixelFormat: frame.pixelFormat,
        codedSize: frame.codedSize,
        visibleRect: { x: 0, y: 0, width: frame.contentSize.width, height: frame.contentSize.height },
        timestamp: frame.timestampMicros,
        handle: { ntHandle },
      }));
      owned.release();
      owned = undefined;
      video.imported.add(frame.slotIndex);
      const importedAt = recordTextureStep(video, 'import', transferStarted);
      importStage = 'sendTexture';
      const target = video.renderer.mainFrame;
      const transfer = imported.startTransferSharedTexture();
      // 回执只接受原主页面和这一帧；同一槽位复用后，旧回执不能释放新画面。
      const ipc = target.ipc;
      const transferId = randomUUID();
      const reply = 'media:native-video:released:' + transferId;
      const expiresAt = performance.timeOrigin + performance.now() + TEXTURE_TRANSFER_TIMEOUT_MS;
      target.send('media:native-video:frame', video.sessionId, transfer, transferId, expiresAt);
      const submittedAt = recordTextureStep(video, 'submit', importedAt);
      // 主进程阻塞恢复时，计时器可能抢在已到的 IPC 前执行。让出一次事件循环，仍按页面释放时间判定期限。
      let timer = setTimeout(() => {
        timer = setTimeout(onTimeout, 0);
      }, TEXTURE_TRANSFER_TIMEOUT_MS);
      function onTimeout() {
        ipc.removeListener(reply, onReleased);
        // 未确认接收端用完，槽位保持占用，让停止流程销毁宿主而非复用这张纹理。
        imported.release();
        if (video.failureNotified || video.stopping || getVideo() !== video) return;
        const code = 'sharedTextureTransferTimedOut';
        const mainWindow = getWindow();
        const rendererAlive = !video.renderer.isDestroyed();
        recordVideoFailure('sendTexture', new Error(code), frame, { code, rendererAlive,
          durationMs: Math.round(performance.now() - submittedAt),
          ...(rendererAlive ? { rendererLoading: video.renderer.isLoadingMainFrame(),
            backgroundThrottling: video.renderer.getBackgroundThrottling() } : {}),
          ...(mainWindow && !mainWindow.isDestroyed() ? { windowMinimized: mainWindow.isMinimized(),
            windowVisible: mainWindow.isVisible() } : {}),
          importedCount: video.imported.size, pendingReleaseCount: video.pendingSlotReleases.size });
        notifyNativeVideoError(video, code);
      }
      function onReleased(_event, receivedAt, copiedAt, releasedAt) {
        clearTimeout(timer);
        if (!Number.isFinite(releasedAt) || releasedAt >= expiresAt) return onTimeout();
        const at = recordTextureStep(video, 'ack', submittedAt);
        imported.release(releaseSlot);
        recordTextureStep(video, 'release', at);
        if (video.stopping || getVideo() !== video) return;
        video.textureTransfers++;
        video.totalTextureTransferMs += at - transferStarted;
        // 三个槽位可能同时积压，同一段停顿只记一次，正常帧不写日志。
        if (at - submittedAt >= 1_000 && (video.lastTextureDelayAt == null || video.lastTextureDelayAt < submittedAt)) {
          video.lastTextureDelayAt = at;
          void writeMediaDiagnostic({ stage: 'screenTextureDelayed', durationMs: Math.round(at - submittedAt),
            rendererQueueMs: Math.max(0, Math.round(receivedAt - (performance.timeOrigin + submittedAt))),
            rendererCopyMs: Math.round(copiedAt - receivedAt),
            rendererReleaseMs: Math.round(releasedAt - copiedAt),
            mainAckMs: Math.max(0, Math.round(performance.timeOrigin + at - releasedAt)) });
        }
        if (!video.textureDelivered) {
          video.textureDelivered = true;
          void writeMediaDiagnostic({ stage: 'screenTextureDelivered', durationMs: Math.round(at - video.startedAt) });
        }
      }
      ipc.once(reply, onReleased);
    } catch (error) {
      if (!video.failureNotified) recordVideoFailure(importStage, error, frame);
      owned?.release();
      if (imported) imported.release(releaseSlot);
      // 重复槽位仍属于先前的消费者，不得归还它正在使用的纹理。
      else if (!video.imported.has(frame.slotIndex)) {
        void releaseNativeVideoSlot(state, video.sessionId, frame.slotIndex).catch(() => {});
      }
      notifyNativeVideoError(video, importStage === 'sendTexture' ? 'sharedTextureTransferFailed' : 'sharedTextureImportFailed');
    }
  }

  return { receiveFrame: handleNativeSharedTextureFrame, releaseHost: releaseHelperProcessBridge, waitForRelease };
}

module.exports = { createNativeVideoTextures };
