interface RecordingSettings {
  directory: string;
  autoRecord: boolean;
  applicationAudio: boolean;
  microphone: boolean;
  friends: boolean;
  videoHeight: 720 | 1080 | 1440;
  videoFps: 30 | 60 | 120;
}
interface DesktopRecordingStatus {
  holdingResources: boolean;
  phase: 'idle' | 'starting' | 'recording' | 'stopping' | 'saved' | 'failed';
  recordingId: string | null;
  startedAt: number | null;
  bytes: number;
  error: string | null;
  saved: boolean;
  continuing: boolean;
  applicationAudio: boolean;
  mediaId?: string | null;
  mediaVoices?: boolean;
}
interface RecordingLibraryEntry {
  kind?: 'recording' | 'replay' | 'clip';
  applicationName?: string;
  fileName?: string;
  id: string;
  sessionId: string;
  createdAt: number;
  durationMs: number | null;
  width: number | null;
  height: number | null;
  bytes: number | null;
  state: 'recording' | 'saved' | 'interrupted';
  availability: 'available' | 'missing' | 'changed' | 'unavailable';
}

interface DesktopProcessMetrics {
  cpuPercent: number;
  memoryMb: number;
  clientCpuCorePercent?: number | null;
  clientCpuMachinePercent?: number | null;
  logicalProcessors?: number;
  entries: { role: 'electron-Browser' | 'electron-Tab' | 'electron-GPU' | 'electron-Utility' | 'electron-other'
    | 'obs' | 'obs-audio' | 'media' | 'activity'; state: 'running' | 'stopped' | 'unavailable';
    workingSetMiB: number | null; privateCommitMiB: number | null;
    cpuCorePercent?: number | null; intervalMs?: number | null;
    ioReadBytesPerSecond?: number | null; ioWriteBytesPerSecond?: number | null }[];
}

interface DetectedActivity {
  selectedExecutable?: string;
  type: 'GAME' | 'MUSIC';
  name: string;
  startedAt: string;
  windowIds?: string[];
}

interface ActivityMapping {
  executable: string;
  name: string;
}

interface ActivityWindow {
  executable: string;
  title: string;
}

interface NativeVideoSource {
  minimized?: boolean;
  sourceId: string;
  kind: 'monitor' | 'window';
  title: string;
  width: number;
  height: number;
  primary: boolean;
  windowId?: string;
  monitorOrigin?: { x: number; y: number };
}

interface ObsRenderDiagnostics {
  configuration: number;
  elapsedMs: number;
  totalFrames: number;
  laggedFrames: number;
  activeFps: number | null;
  averageRenderMs: number | null;
  totalGpuCopyUs?: number;
}

interface NativeCaptureDiagnostics {
  helperVersion: string | null;
  captureBackend: 'obsLibobs' | null;
  state: 'idle' | 'starting' | 'running' | 'stopping';
  sessionId: string | null;
  available: boolean | null;
  sourceKind: 'monitor' | 'window' | null;
  frameWidth: number | null;
  frameHeight: number | null;
  framesReceived: number | null;
  framesProcessed: number | null;
  textureTransfers?: number;
  totalTextureTransferMs?: number;
  obsBridgeDroppedFrames: number | null;
  obsRender: ObsRenderDiagnostics | null;
  recording?: Pick<DesktopRecordingStatus, 'phase' | 'holdingResources'> & { applicationAudio: boolean; microphone: boolean; friends: boolean; };
  captureSuspended: boolean | null;
  microphoneCaptureDroppedChunks: number | null;
  microphoneDelivery?: {
    pipeReadPackets: number; lastPipeReadAgeMs: number | null; maxPipeReadGapMs: number | null;
    lastMainStallMs: number | null; lastMainStallAgeMs: number | null;
    mainStallWindowMs: number | null; mainStallThreadCpuMs: number | null;
    mainStallContext: {
      windowChangeAgeMs: number | null; captureStartAgeMs: number | null;
      suspensionChangeAgeMs: number | null; suspended: boolean | null;
      textureSyncStage: 'import' | 'submit' | 'release' | null; textureSyncMs: number | null; textureSyncAgeMs: number | null;
      textureAckMs: number | null; textureAckAgeMs: number | null;
    } | null;
    hostDroppedChunks: number | null; hostDropSampleAgeMs: number | null;
    lastDropAgeMs: number | null; lastDropPipeGapMs: number | null; lastDropBatchChunks: number | null;
    lastDropAckWaitMs: number | null; acknowledgedChunks: number; maxAckMs: number | null;
    deliveryDroppedChunks: number; rendererDroppedChunks: number; workletDroppedChunks: number; queuedChunks: number;
    recoveredAudioMs: number;
    workletUnderrunEvents: number | null; workletUnderrunMs: number | null; maxWorkletUnderrunMs: number | null;
  };
  microphoneCapture?: { sourceState: number; sourceFrames: number; framesReceived: number;
    pushToTalk?: boolean; transmissionAllowed?: boolean;
    echoMetrics?: { enabled: boolean; active: boolean; referenceFrames: number; resets: number; delayMs: number } | null;
    processingMetrics?: { samples: number; limitedSamples: number; fullScaleSamples: number;
      inputRms: number; outputRms: number; inputPeak: number; outputPeak: number } | null } | null;
  screenShareAudio: {
    state: 'idle' | 'starting' | 'running' | 'stopping' | 'failed';
    sessionId: string | null;
    sourceKind: 'monitor' | 'window' | null;
    sampleRate: number | null;
    channels: number | null;
    packetsReceived: number | null;
    framesReceived: number | null;
    silentPackets: number | null;
    droppedAudioChunks: number | null;
    lastError: string | null;
  };
}

interface NativeScreenAudioChunk {
  sessionId: string;
  sequence: number;
  frames: number;
  sampleRate: number;
  channels: 2;
  pcm: Uint8Array;
}

interface StartupUpdateState {
  intent?: 'startup' | 'manual';
  phase: 'idle' | 'checking' | 'downloading' | 'preparing' | 'installing' | 'ready';
  version: string;
  supported: boolean;
  autoUpdate: boolean;
  message: string;
  nextVersion?: string;
  releaseNotes?: string;
  percent?: number;
  error?: boolean;
}

interface Window {
  lycanAudioShortcuts?: {
    begin(): Promise<string>;
    configure(owner: string, bindings: import('./settings/useAudioShortcuts').AudioShortcutBindings, pushToTalk: boolean): Promise<void>;
    readHold(owner: string, roomId: string, sequence: number): Promise<boolean>;
    onHold(callback: (event: { owner: string; roomId: string; sequence: number; held: boolean }) => void): () => void;
    activate(owner: string, roomId: string | null): Promise<void>;
    capture(owner: string, enabled: boolean): Promise<void>;
    end(owner: string): Promise<void>;
    onAction(callback: (event: { owner: string; roomId: string | null; action: Exclude<import('./settings/useAudioShortcuts').AudioShortcutAction, 'pushToTalk'> }) => void): () => void;
    onError(callback: (event: { owner: string; message: string }) => void): () => void;
  };
  lycanViewerWindow?: {
    ready(): Promise<import('./viewing/viewerPage').ViewerWindowState>;
    setPinned(enabled: boolean): Promise<import('./viewing/viewerPage').ViewerWindowState>;
    setEnhancedPin(enabled: boolean): Promise<{ requested: boolean; pinned: boolean }>;
    setOpacity(percent: number): Promise<void>;
    layout(mode: 'single' | 'regular' | 'cards' | 'toggle', aspect?: number): Promise<void>;
    minimize(): Promise<void>;
    move(offsetX: number, offsetY: number): Promise<void>;
    toggleMaximize(): Promise<void>;
    toggleFullscreen(): Promise<void>;
    exitFullscreen(): Promise<void>;
    onState(callback: (state: import('./viewing/viewerPage').ViewerWindowState) => void): () => void;
    onDisarm(callback: () => void): () => void;
  };
  lycanVoiceOverlay?: import('./overlay/types').VoiceOverlayBridge;
  lycanOverlayView?: {
    ready(): Promise<void>;
    onView(callback: (view: import('./overlay/types').VoiceOverlayView) => void): () => void;
  };
  lycanAnnotationView?: {
    ready(): Promise<void>;
    onPaths(callback: (paths: (import('./rtc/screenAnnotations').AnnotationOverlayPath | string)[]) => void): void;
  };
  lycanDesktop?: {
    subscribeChat?(groupId: string, progress: import('./chat/chatApi').ChatProgress,
      receive: (page: import('./chat/chatApi').ChatMessagePage | null) => void): () => void;
    onMonitorAnnotationVisibility(callback: (sessionId: string, visible: boolean) => void): () => void;
    updateScreenAnnotationOverlay(sessionId: string, paths: import('./rtc/screenAnnotations').AnnotationOverlayPath[]): void;
    copyText(text: string): Promise<void>;
    copyChatImage(png: ArrayBuffer, stickerId?: string): Promise<void>;
    runStartupUpdate(): Promise<StartupUpdateState>;
    getUpdateState(): Promise<StartupUpdateState>;
    setAutoUpdate(enabled: boolean): Promise<StartupUpdateState>;
    checkUpdates(): Promise<StartupUpdateState>;
    restartForUpdate(): Promise<void>;
    skipStartupUpdate(): Promise<void>;
    reportStartupTiming(stage: 'loginDataReady' | 'loginReady', durationMs: number): void;
    reportStartupTiming(stage: 'loginOptions' | 'loginSession', durationMs: number, details: {
      trigger: 'startup' | 'retry' | 'manual';
      outcome: 'success' | 'noSession' | 'timeout' | 'networkError' | 'httpError' | 'failed';
      httpStatus?: number;
    }): void;
    reportMicrophoneTiming?(timing: { durationMs: number } & ({ microphoneEnabled: false }
      | { microphoneEnabled: true; captureMs: number; publishMs: number })): void;
    reportVoiceJoinTiming(timing: { durationMs: number; preflightMs: number; tokenMs: number; connectMs: number; roomReadyMs: number;
      microphoneMs: number; listeningMs: number; microphoneEnabled: boolean }): void;
    reportCapturePickerTiming(stage: 'screenPickerSourcesReady' | 'screenPickerPreviewReady' | 'screenPickerVisibleReady' | 'screenPickerSelectionReady' | 'screenPickerClosed', durationMs: number,
      details?: { pickerId: number; sourceCount: number; readyCount: number; confirmed?: boolean }): void;
    onUpdateState(callback: (state: StartupUpdateState) => void): () => void;
    clearSession(): Promise<{ cleanupFailed: boolean }>;
    returnToAccountEntry(): Promise<void>;
    getAutoLogin(accountId: string): Promise<{ enabled: boolean; manualEntryRequired: boolean }>;
    setAutoLogin(accountId: string, enabled: boolean, manualEntryRequired: boolean): Promise<boolean>;
    getAccessLink(): Promise<import('./auth/accountAccess').EntryOffer | null>;
    openQqLogin(url: string): Promise<void>;
    onQqLogin(callback: (request: string) => void): () => void;
    parseAccessLink(value: string): Promise<import('./auth/accountAccess').EntryOffer>;
    prepareAccessLink(offer: import('./auth/accountAccess').EntryOffer): Promise<void>;
    onAccessLink(callback: (offer: import('./auth/accountAccess').EntryOffer) => void): () => void;
    getServerSettings(): Promise<{ apiUrl: string; editable: boolean }>;
    setServerAddress(value: string): Promise<void>;
    minimize(): void;
    getWindowVisibility(): Promise<boolean>;
    focusViewerWindow(id: string): Promise<void>;
    onWindowVisibility(callback: (visible: boolean) => void): () => void;
    onViewerClosed(callback: (closed: { id: string; failed: boolean }) => void): () => void;
    isMaximized(): Promise<boolean>;
    prepareCapture(graphics?: boolean): Promise<void>;
    getRecordingSettings(): Promise<RecordingSettings>;
    configureRecording(settings: Omit<RecordingSettings, 'directory'>): Promise<RecordingSettings>;
    saveDirectory(kind: 'recording' | 'diagnostics', action: 'read' | 'choose' | 'reset' | 'open'): Promise<{
      path: string; defaultPath: string; isDefault: boolean; restored?: boolean;
    }>;
    failRecordingVoice(id: string): Promise<DesktopRecordingStatus>;
    sendRecordingVoice(id: string, position: number, pcm: Uint8Array): Promise<boolean>;
    startRecording(previousId?: string): Promise<DesktopRecordingStatus>;
    stopRecording(id: string | null): Promise<DesktopRecordingStatus>;
    getRecordingStatus(): Promise<DesktopRecordingStatus>;
    getRecordingFrameRate(id: string): Promise<number>;
    exportRecordingClip(requestId: string, id: string, startMs: number, endMs: number): Promise<RecordingLibraryEntry>;
    cancelRecordingClip(requestId: string): Promise<void>;
    onRecordingClipProgress(callback: (progress: { requestId: string; percent: number; registering?: true }) => void): () => void;
    updateRecordingDuration(id: string, durationMs: number): Promise<void>;
    hasAvailableRecording(): Promise<boolean>;
    getRecordingLibrary(offset?: number, kind?: 'all' | 'recording' | 'replay' | 'clip'): Promise<{ items: RecordingLibraryEntry[]; hasMore: boolean; cleanupFailed?: boolean }>;
    recordingFile(id: string, action: 'play' | 'reveal' | 'delete' | 'removeRecord' | 'relink' | 'clearUnavailable'): Promise<boolean>;
    onRecordingState(callback: (state: DesktopRecordingStatus) => void): () => void;
    getProcessMetrics(): Promise<DesktopProcessMetrics>;
    exportDiagnosticReport(report: string): Promise<{ saved: false } | { saved: true; filePath: string; unavailableCount: number }>;
    prepareDiagnosticUpload(report: string): Promise<{ gzip: Uint8Array<ArrayBuffer>; filePath: string | null } | { saved: false }>;
    openDiagnosticInbox(): Promise<{ receivedCount: number; capacityReached: boolean }>;
    saveDiagnosticSnapshot(report: string): Promise<number | null>;
    downloadChatFile(id: string, path: string, name: string, size: number, onProgress: (loaded: number) => void): Promise<'saved' | 'cancelled' | 'expired' | { error: string }>;
    copyChatVideo?: (id: string, path: string, name: string, size: number) => Promise<'saved' | 'cancelled' | 'expired' | { error: string }>;
    updateFileTraffic(state: import('../electron/chat-pacing.mjs').FileTrafficState): void;
    cancelChatDownload(id: string): void;
    getSavedDiagnosticReport(): Promise<{ kind?: 'screen-media' | 'previous-run'; startedAt: string; endedAt: string; clientVersion: string | null; savedAt: string; bytes: number } | null>;
    clearSavedDiagnosticReports(): Promise<void>;
    getSystemIdleState(): Promise<{ state: 'active' | 'idle' | 'locked' | 'unknown'; idleSeconds: number }>;
    getAutoStart(): Promise<{ supported: boolean; enabled: boolean }>;
    getCaptureAccess(): Promise<{ enabled: boolean; available: boolean }>;
    onCaptureAccessPrompt(callback: (requestId: string, open: boolean) => void): () => void;
    answerCaptureAccessPrompt(requestId: string, allowed: boolean): void;
    setCaptureAccess(enabled: boolean): Promise<{ enabled: boolean; available: boolean }>;
    setAutoStart(enabled: boolean): Promise<{ supported: boolean; enabled: boolean }>;
    getTraySettings(): Promise<{ supported: boolean; enabled: boolean; error: string }>;
    setCloseToTray(enabled: boolean): Promise<{ supported: boolean; enabled: boolean; error: string }>;
    getCurrentActivity(): Promise<DetectedActivity | null>;
    listActivityWindows(): Promise<ActivityWindow[]>;
    configureActivityMappings(mappings: ActivityMapping[], selectedExecutable?: string | null): Promise<void>;
    getNativeMediaCapabilities(): Promise<Record<string, { available: boolean; reason: string }>>;
    listNativeVideoSources(): Promise<{ revision: number; discoveryId: string; sources: NativeVideoSource[] }>;
    prepareNativeVideoSource(sourceId: string | null): Promise<{ prepared: boolean; followGame?: 'league' }>;
    getNativeVideoSourceThumbnails(sources: NativeVideoSource[], pickerId?: string): Promise<{ sourceId: string; thumbnail: string }[]>;
    cancelNativeVideoSourceThumbnails(pickerId: string): void;
    getScreenShareSupport(): Promise<{ hideCursor: boolean; hideBorder: boolean }>;
    startNativeVideo(sourceId: string, maxFps: number, settings: { hideCursor: boolean; hideBorder: boolean;
      windowMethod?: 'auto' | 'game' | 'window' }, resolution: { width: number; height: number }, discoveryId?: string): Promise<{ sessionId: string; changed: boolean; gameFollowId?: string }>;
    findNativeGameSource(id: string): Promise<{ sourceId: string | null }>;
    switchNativeGameVideo(id: string, sourceId: string, maxFps: number, settings: import('./settings/screenSharePreferences').ScreenSharePreferences,
      resolution: { width: number; height: number }): Promise<{ sessionId: string; changed: boolean; gameFollowId?: string; suspended?: boolean }>;
    endNativeGameFollow(id: string): Promise<void>;
    stopNativeVideo(sessionId: string): Promise<{ changed: boolean }>;
    configureNativeVideo(sessionId: string, maxFps: number, resolution?: { width: number; height: number }, deliveryOnly?: boolean): Promise<{ changed: boolean }>;
    authorizeNativeRemoteControl(sessionId: string, controlSessionId: string, controllerIdentity: string): Promise<{ changed: boolean }>;
    sendNativeRemoteInput(sessionId: string, controlSessionId: string, controllerIdentity: string, sequence: number,
      input: import('./rtc/remoteControl').RemoteControlInput): Promise<{ changed: boolean; dropped?: boolean }>;
    revokeNativeRemoteControl(sessionId: string, controlSessionId: string): Promise<{ changed: boolean }>;
    setRemoteControlRequestNotice(requestId: string | null): void;
    showChatNotice(groupId: string, groupName: string, count: number, preview: string | undefined, hideOnMonitor: boolean, priorityMessageId?: string): void;
    dismissChatNotice(groupId: string | null): void;
    onOpenChatNotice(callback: (groupId: string, messageId?: string) => void): () => void;
    onNativeRemoteControlStopped(callback: (target: { captureSessionId: string; controlSessionId: string }) => void): () => void;
    onNativeVideoError(callback: (failure: { sessionId: string; code: string }) => void): () => void;
    onNativeVideoSuspended(callback: (status: { sessionId: string; suspended: boolean }) => void): () => void;
    recordScreenShareStartupTiming(sessionId: string,
      stage: 'screenVideoFirstFrame' | 'screenVideoStartupFailed' | 'screenVideoRuntimeFailed' | 'screenAudioStartup' | 'screenVideoPublished', durationMs: number | undefined,
      audioTiming?: { outcome: 'published' | 'failed'; phase: 'capture' | 'graph' | 'publish';
        pluginLoadMs?: number; captureReadyMs?: number; graphReadyMs?: number; publishMs?: number } | { code: string }): void;
    listApplicationAudioSources(): Promise<import('./rtc/applicationAudio').ApplicationAudioSource[]>;
    startApplicationAudio(sourceId: string, publicationId: string): ReturnType<import('./rtc/nativeScreenAudio').NativeScreenAudioDesktopBridge['startNativeScreenAudio']>;
    startNativeScreenAudio: import('./rtc/nativeScreenAudio').NativeScreenAudioDesktopBridge['startNativeScreenAudio'];
    stopNativeScreenAudio(publicationId: string): Promise<{ changed: boolean }>;
    onNativeScreenAudioChunk(callback: (chunk: NativeScreenAudioChunk) => void): () => void;
    acknowledgeNativeScreenAudioChunk(sessionId: string, sequence: number, droppedChunks: number): void;
    onNativeScreenAudioError(callback: (failure: { sessionId: string; code: string }) => void): () => void;
    setMicrophoneEchoOutput(selector: string): Promise<{ changed: boolean }>;
    listMicrophoneDevices(): Promise<{ id: string; label: string }[]>;
    startNativeMicrophone(sessionId: string, settings: import('./rtc/nativeMicrophoneAudio').NativeMicrophoneSettings, deviceId: string, pushToTalk: boolean): Promise<{
      sampleRate: 48000; channels: 1; bitsPerSample: 32; nominalChunkMs: 10;
    }>;
    configureNativeMicrophone(sessionId: string, settings: import('./rtc/nativeMicrophoneAudio').NativeMicrophoneSettings): Promise<{ changed: boolean }>;
    stopNativeMicrophone(sessionId: string, source: import('./rtc/nativeMicrophoneAudio').MicrophoneStopSource): Promise<{ changed: boolean }>;
    setNativeMicrophoneTransmission(sessionId: string, pushToTalk: boolean, held: boolean, epoch: number): void;
    onNativeMicrophoneError(callback: (failure: { sessionId: string; code: string }) => void): () => void;
    getNativeMediaDiagnostics(): Promise<NativeCaptureDiagnostics>;
    onActivityChange(callback: (activity: DetectedActivity | null) => void): () => void;
    toggleMaximize(): void;
    onMaximizedChange(callback: (maximized: boolean) => void): () => void;
    close(): void;
    finishClose(): void;
    openExternal(url: string): Promise<void>;
    onClose(callback: () => void): () => void;
  };
}
