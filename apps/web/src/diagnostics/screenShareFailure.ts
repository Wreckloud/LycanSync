import type { NativeScreenVideoSession } from '../rtc/nativeScreenVideo';
import packageInfo from '../../package.json';

export interface ScreenShareOutcome {
  source: 'window' | 'monitor' | 'unknown';
  stage: 'selection' | 'capture' | 'publish' | 'running' | 'stop' | 'published';
  code: string;
  frames?: ReturnType<NativeScreenVideoSession['readDiagnostics']>;
}

// 只取受控错误码，禁止把异常正文、来源名称、会话标识或任意 SDK 消息带进自动报告。
const knownCodes = new Set([
  'published', 'unknown', 'NotAllowedError', 'NotFoundError', 'NotReadableError',
  'nativeVideoFirstFrameTimeout', 'nativeVideoFrameAdjustmentFailed', 'nativeVideoTrackWriteFailed',
  'nativeVideoPauseFrameFailed', 'nativeVideoConfigurationRollbackFailed', 'nativeVideoFailed',
  'nativeVideoStartRejected', 'nativeVideoStopNotConfirmed', 'nativeVideoUnavailable', 'nativeVideoBridgeUnavailable',
  'nativeGameFollowFailed', 'nativeGameFollowUnavailable', 'videoSourceExpired', 'videoCaptureAlreadyRunning',
  'obsCaptureStopUnconfirmed', 'obsCaptureHostUnavailable', 'obsCapturePrepareTimeout', 'obsCaptureStartTimeout',
  'obsCaptureHostFailed', 'obsCaptureHostClosed', 'obsCaptureHostClosedUnexpectedly', 'obsCaptureHostClosedBeforeStart',
  'obsCaptureAlreadyRunning', 'obsCaptureStopping', 'obsCaptureFrameInvalid', 'obsCaptureFrameDeliveryFailed',
  'obsCaptureModuleLoadFailed', 'obsCaptureGameDetectionFailed', 'obsGameTargetMismatch', 'obsGameBindingUnavailable',
  'obsWindowBindingUnavailable', 'obsWindowTargetMismatch', 'obsWindowRuntimeUnavailable', 'obsWindowCaptureStartFailed',
  'obsWindowCaptureStopped', 'obsWindowSourceUnavailable', 'obsDisplaySourceUnavailable', 'obsGameSourceUnavailable',
  'obsVideoInitFailed', 'obsStartupFailed', 'dxgiMonitorUnavailable', 'dxgiAdapterMismatch', 'dxgiCaptureUnsupported',
  'sharedTextureUnavailable', 'sharedTextureDeviceUnavailable', 'sharedTextureAcquireFailed', 'sharedTextureGpuWaitFailed',
  'sharedTextureGpuStalled', // 升级后仍需恢复旧版未提交的共享故障。
  'sharedTextureReleaseFailed', 'sharedTextureTransferTimedOut', 'sharedTextureTransferFailed',
  'sharedTextureImportFailed', 'sharedTextureReceiverFailed', 'sharedTextureReleaseTimedOut',
  'captureSettingsUnsupported', 'captureBorderUnsupported', 'captureBorderAccessDenied', 'captureAccessUnavailable',
  'captureAccessCaptureFailed',
]);

function shareEvent(outcome: ScreenShareOutcome, afterRestart: boolean) {
  const frames = outcome.frames;
  return {
    time: new Date().toISOString(), source: outcome.source, stage: outcome.stage, afterRestart,
    code: outcome.stage === 'published' ? 'published'
      : outcome.code !== 'published' && knownCodes.has(outcome.code) ? outcome.code : 'unknown',
    firstFrameMs: frames?.firstFrameMs == null ? null : Math.round(frames.firstFrameMs),
    receivedFrames: frames?.receivedFrames ?? null, submittedFrames: frames?.submittedFrames ?? null,
    writeFailures: frames?.writeFailures ?? null,
  };
}

export interface ShareFailure {
  id: string;
  previousId?: string;
  clientVersion: string;
  events: ReturnType<typeof shareEvent>[];
}

export function appendShareOutcome(previous: ShareFailure | null, outcome: ScreenShareOutcome, afterRestart: boolean,
  previousId?: string) {
  if (outcome.stage === 'published' && ((!previous && !previousId) || previous?.events.at(-1)?.stage === 'published')) return previous;
  const events = previous?.events.slice() ?? [];
  // 连续重试保留首次原因及最近七次结果，新内容使用新编号，迟到的回执只确认原快照。
  if (events.length >= 8) events.splice(1, 1);
  events.push(shareEvent(outcome, afterRestart));
  return { id: crypto.randomUUID(), previousId: previous?.previousId ?? previousId,
    clientVersion: previous?.clientVersion ?? packageInfo.version, events };
}

export function isFailureId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
}

export function restoreShareFailure(value: ShareFailure | undefined): ShareFailure | null {
  if (!value || !Array.isArray(value.events) || !value.events.length || value.events.length > 8
    || !isFailureId(value.id) || (value.previousId !== undefined && !isFailureId(value.previousId))
    || typeof value.clientVersion !== 'string' || !/^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(value.clientVersion)) return null;
  const events = [];
  for (const entry of value.events) {
    if (!entry || !knownCodes.has(entry.code) || !['window', 'monitor', 'unknown'].includes(entry.source)
      || !['selection', 'capture', 'publish', 'running', 'stop', 'published'].includes(entry.stage)
      || (entry.stage === 'published') !== (entry.code === 'published')
      || typeof entry.afterRestart !== 'boolean' || typeof entry.time !== 'string' || !Number.isFinite(Date.parse(entry.time))
      || [entry.firstFrameMs, entry.receivedFrames, entry.submittedFrames, entry.writeFailures]
        .some(n => n !== null && (!Number.isInteger(n) || n < 0 || n > 2147483647))) return null;
    events.push({ time: new Date(entry.time).toISOString(), source: entry.source, stage: entry.stage,
      code: entry.code, afterRestart: entry.afterRestart, firstFrameMs: entry.firstFrameMs,
      receivedFrames: entry.receivedFrames, submittedFrames: entry.submittedFrames, writeFailures: entry.writeFailures });
  }
  if (!value.previousId && events[0].stage === 'published') return null;
  return { id: value.id, previousId: value.previousId, clientVersion: value.clientVersion, events };
}
