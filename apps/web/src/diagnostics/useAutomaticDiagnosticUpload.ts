import { onScopeDispose, ref, watch } from 'vue';
import { authenticatedFetch, readApiError } from '../auth/authApi';
import { appendShareOutcome, isFailureId, restoreShareFailure, type ScreenShareOutcome, type ShareFailure } from './screenShareFailure';

interface DiagnosticDigest {
  capturedAt: string;
  clientVersion: string;
  sampleCount: number;
  peakLossPercent: number | null;
  peakJitterMs: number | null;
  disconnectReason: string | null;
}

const day = 24 * 60 * 60_000;
const retryDelay = 15 * 60_000;
const startupDelay = 5_000;
const leaveDelay = 10_000;
const closeUploadBudget = 600;

export function useAutomaticDiagnosticUpload(options: {
  userId: string;
  ready: () => boolean;
  busy: () => boolean;
  recordFailures: () => boolean;
  digest: () => DiagnosticDigest | null;
}) {
  const desktop = window.lycanDesktop;
  const enabled = ref(false);
  const available = ref(false);
  const error = ref('');
  const sentAt = ref(0);
  let key = '';
  let pending: DiagnosticDigest | null = null;
  let failure: ShareFailure | null = null;
  let previousFailureId: string | undefined;
  let afterRestart = false;
  let failureRetryAt = 0;
  let failureAttempts = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let upload: AbortController | undefined;
  let running: Promise<void> | undefined;
  let nextAttempt = 0;
  let stopped = false;
  let closing = false;
  let roomEnded = false;
  let startupDigest: DiagnosticDigest | null = null;

  function persist(nextEnabled: boolean, digest: DiagnosticDigest | null, lastSent: number) {
    try {
      localStorage.setItem(key, JSON.stringify({ enabled: nextEnabled, pending: digest, sentAt: lastSent,
        failure, failureRetryAt, failureAttempts, previousFailureId }));
    } catch { error.value = '无法保存自动发送设置，请检查本机存储。'; return false; }
    return true;
  }

  function clearFailure() {
    if (!failure && !previousFailureId) return;
    upload?.abort();
    previousFailureId = undefined;
    failure = null;
    afterRestart = false;
    failureAttempts = 0;
    persist(enabled.value, pending, sentAt.value);
  }

  function expireFailure() {
    if (failure && Date.now() - Date.parse(failure.events[0].time) >= day) clearFailure();
    if (previousFailureId && Date.now() >= failureRetryAt) clearFailure();
  }

  function recordShareOutcome(outcome: ScreenShareOutcome) {
    if (!enabled.value || stopped || closing || !options.recordFailures()) return;
    expireFailure();
    let next: ShareFailure | null;
    try { next = appendShareOutcome(failure, outcome, afterRestart, previousFailureId); }
    catch {
      // 诊断失败不能中断共享的发布或清理。
      error.value = '未能生成共享故障摘要。';
      return;
    }
    if (next === failure) return;
    previousFailureId = undefined;
    failure = next;
    persist(true, pending, sentAt.value);
    schedule();
  }

  function retain() {
    if (!enabled.value) return;
    const digest = options.digest();
    const capturedAt = digest ? Date.parse(digest.capturedAt) : 0;
    if (digest && capturedAt > sentAt.value && capturedAt > Date.parse(pending?.capturedAt ?? '1970-01-01')) {
      if (persist(true, digest, sentAt.value)) pending = digest;
    }
  }

  function schedule() {
    clearTimeout(timer);
    if (!stopped && !closing && enabled.value && options.ready() && !upload) {
      expireFailure();
      const cooldown = Math.max(sentAt.value + day, nextAttempt) - Date.now();
      const afterLeave = cooldown <= 0 && roomEnded && !options.busy();
      const startup = !afterLeave && cooldown <= 0 && !options.busy() ? startupDigest : null;
      const dailyDelay = afterLeave ? leaveDelay : startup ? startupDelay : Math.max(60_000, cooldown);
      // 只复用已有的唤醒，通话或传输结束后由 busy 的变化重新安排。
      const failureDelay = failure && !options.busy()
        ? Math.max(afterRestart ? startupDelay : leaveDelay, failureRetryAt - Date.now()) : Infinity;
      timer = setTimeout(() => {
        if (failureDelay <= dailyDelay) {
          running = attempt(null, 'failure');
          return;
        }
        startupDigest = null;
        if (afterLeave) roomEnded = false;
        running = attempt(startup, afterLeave ? 'left' : 'idle');
      }, Math.min(dailyDelay, failureDelay));
    }
  }

  async function attempt(startup: DiagnosticDigest | null, trigger: 'idle' | 'left' | 'close' | 'failure') {
    if (!desktop || stopped || !enabled.value || !options.ready() || upload) return;
    expireFailure();
    const report = (trigger === 'failure' || trigger === 'close') && Date.now() >= failureRetryAt ? failure : null;
    if (options.busy() || (!report && (trigger === 'failure' || Date.now() < Math.max(sentAt.value + day, nextAttempt)))) {
      schedule();
      return;
    }
    const controller = upload = new AbortController();
    try {
      if (report) {
        await sendSummary('share-failure', { shareFailure: report }, controller);
        if (!controller.signal.aborted) {
          failureRetryAt = Date.now() + retryDelay;
          error.value = '';
          if (failure === report) {
            // 退出已送达时只留下编号，限频期内重新共享可关联这次结果，不重发原报告。
            previousFailureId = report.events.at(-1)?.stage === 'published' ? undefined : report.id;
            failure = null;
            afterRestart = false;
            failureAttempts = 0;
          }
          persist(enabled.value, pending, sentAt.value);
        }
        return;
      }
      if (!startup && trigger === 'idle') {
        const idle = await desktop.getSystemIdleState();
        if (controller.signal.aborted || options.busy() || !['idle', 'locked'].includes(idle.state) || idle.idleSeconds < 300) return;
        retain();
      }
      const digest = startup ?? pending;
      if (!digest) return;
      const capturedAt = Date.parse(digest.capturedAt);
      if (!Number.isFinite(capturedAt) || Date.now() - capturedAt > day) {
        if (pending === digest && persist(true, null, sentAt.value)) pending = null;
        return;
      }
      await sendSummary('automatic', {
        automaticSummary: {
          capturedAt: digest.capturedAt, clientVersion: digest.clientVersion, sampleCount: digest.sampleCount,
          peakLossPercent: digest.peakLossPercent, peakJitterMs: digest.peakJitterMs, disconnectReason: digest.disconnectReason,
        },
      }, controller);
      if (!controller.signal.aborted) {
        sentAt.value = Date.now();
        if (pending === digest || Date.parse(pending?.capturedAt ?? '') <= Date.parse(digest.capturedAt)) pending = null;
        error.value = '';
        persist(true, pending, sentAt.value);
      }
    } catch {
      if (!controller.signal.aborted) {
        if (report) {
          failureAttempts++;
          failureRetryAt = Date.now() + retryDelay * Math.min(32, 2 ** (failureAttempts - 1));
          persist(enabled.value, pending, sentAt.value);
        } else nextAttempt = Date.now() + retryDelay;
        error.value = '自动发送暂未完成，将等下一次空闲时重试。';
      }
    } finally {
      upload = undefined;
      schedule();
    }
  }

  async function sendSummary(path: 'share-failure' | 'automatic', fields: object, controller: AbortController) {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
    const json = JSON.stringify({ kind: 'lycansync-diagnostics', schemaVersion: 15, samples: [], ...fields });
    const body = await new Response(new Blob([json]).stream().pipeThrough(new CompressionStream('gzip'))).blob();
    if (!options.ready() || options.busy()) controller.abort();
    signal.throwIfAborted();
    if (body.size > (path === 'share-failure' ? 16 : 512) * 1024) throw new Error('自动诊断摘要超过大小上限。');
    const response = await authenticatedFetch('/api/diagnostics/reports/' + path, {
      method: 'POST', headers: { 'Content-Type': 'application/gzip' }, body, signal,
    });
    if (!response.ok || (path === 'share-failure' && response.status !== 204)) throw await readApiError(response);
  }

  function afterLeave() {
    retain();
    roomEnded = pending !== null;
    schedule();
  }

  function beginClose() {
    closing = true;
    clearTimeout(timer);
    retain();
  }

  async function flushOnClose() {
    retain();
    const attemptToFinish = upload ? running : attempt(null, 'close');
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([attemptToFinish, new Promise<void>(resolve => {
        deadline = setTimeout(resolve, closeUploadBudget);
      })]);
    } finally {
      clearTimeout(deadline);
      stop();
    }
  }

  function setEnabled(value: boolean) {
    if (!available.value || stopped || enabled.value === value) return;
    if (!value) {
      enabled.value = false;
      upload?.abort();
      pending = null;
      failure = null;
      previousFailureId = undefined;
      afterRestart = false;
      failureAttempts = 0;
      startupDigest = null;
      roomEnded = false;
      schedule();
    }
    error.value = '';
    if (!persist(value, pending, sentAt.value)) {
      if (!value) {
        try { localStorage.removeItem(key); }
        catch { error.value = '本次已停止发送，但无法保存关闭设置。'; }
      }
      return;
    }
    enabled.value = value;
    schedule();
  }

  function stop() {
    if (stopped) return;
    if (!closing) retain();
    stopped = true;
    clearTimeout(timer);
    upload?.abort();
  }

  if (desktop) void desktop.getServerSettings().then(({ apiUrl }) => {
    if (stopped) return;
    key = 'lycansync.automatic-diagnostic-upload:' + JSON.stringify([apiUrl, options.userId]);
    const stored = localStorage.getItem(key);
    const saved = stored ? JSON.parse(stored) : null;
    // 测试版默认发送摘要；用户明确关闭后继续沿用该选择。
    enabled.value = saved === null || saved.enabled === true;
    if (Number.isSafeInteger(saved?.sentAt)) sentAt.value = saved.sentAt;
    if (enabled.value) {
      if (saved?.pending && typeof saved.pending.capturedAt === 'string') pending = saved.pending;
      startupDigest = pending;
      failure = restoreShareFailure(saved?.failure);
      if (!failure && isFailureId(saved?.previousFailureId)) previousFailureId = saved.previousFailureId;
      afterRestart = failure !== null || !!previousFailureId;
      if (Number.isSafeInteger(saved?.failureRetryAt)) failureRetryAt = Math.min(saved.failureRetryAt, Date.now() + day);
      if (failure && Number.isSafeInteger(saved.failureAttempts)) failureAttempts = saved.failureAttempts;
    }
    available.value = true;
    if (!options.recordFailures()) clearFailure();
    schedule();
  }).catch(() => { if (!stopped) error.value = '无法读取自动发送设置。'; });
  watch(options.busy, busy => {
    if (busy) upload?.abort();
    if (roomEnded || failure) schedule();
  }, { flush: 'sync' });
  watch(options.ready, ready => {
    if (ready) schedule();
    else {
      clearTimeout(timer);
      upload?.abort();
    }
  }, { flush: 'sync' });
  onScopeDispose(stop);
  return { available, enabled, error, sentAt, setEnabled, retain, afterLeave, beginClose, flushOnClose, recordShareOutcome, clearFailure };
}
