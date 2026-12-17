import { onScopeDispose, ref, shallowRef, watch } from 'vue';
import { DisconnectReason, Track, type Participant, type Room } from 'livekit-client';
import type { DirectVoice, VoiceChange } from '../rtc/directVoice';
import { audioCounters, readAudioQuality } from './audioQuality';
import { connectVoiceDiagnostics, type RoomVoice } from './voiceExchange';
import { createMediaDiagnosticsSampler, type MediaDiagnosticsSnapshot } from './mediaDiagnostics';
import packageInfo from '../../package.json';
import { SCREEN_SHARE_QUALITIES, screenShareQuality, type CustomScreenShareQuality } from '../rtc/screenShareQuality';
import { serializeDiagnosticReport } from './serializeDiagnosticReport';
import { authenticatedFetch, readApiError } from '../auth/authApi';
import { useAutomaticDiagnosticUpload } from './useAutomaticDiagnosticUpload';
import { accountIdentity } from '../rtc/participantIdentity';

const SAMPLE_INTERVAL_MS = 2_000;
const CHECKPOINT_INTERVAL_MS = 15_000;
const MAX_SAMPLES = 900;
const MAX_DURATION_MS = 30 * 60_000;
const MAX_SAMPLE_BYTES = 6 * 1024 * 1024;
const AUTOMATIC_DIAGNOSTICS_KEY = 'lycansync.automatic-diagnostics';
type DiagnosticSettings = { quality: string; customQuality?: CustomScreenShareQuality;
  inputGain: number; outputVolume: number; screenShareVolume: number;
  voiceVolumeBalance: boolean;
  lowLatency: boolean;
  noiseSuppression: boolean; autoGainControl: boolean; voiceEnhancement: boolean; echoCancellation: boolean;
  viewerCount: number };
type ReportSettings = DiagnosticSettings & { bitrateMode: 'recommended' | 'manual' | null;
  preset: { width: number; height: number; maxFrameRate: number; maxBitrate: number } | null };

function numeric(value: unknown) { return typeof value === 'number' && Number.isFinite(value) ? value : null; }
function label(value: unknown) {
  return typeof value === 'string' && /^[\w .()+-]{1,120}$/.test(value) ? value : null;
}
function errorCode(value: unknown) {
  return typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9]{0,79}$/.test(value) ? value : null;
}

type DiagnosticSample = Omit<ReturnType<typeof diagnosticReportSample>, 'streams'> & { requestedSettings: ReportSettings;
  roomVoice?: RoomVoice[];
  elapsedMs: number; actualIntervalMs: number | null;
  streams: (ReturnType<typeof diagnosticReportSample>['streams'][number] & { segmentId: string; segmentReason: string })[] };

function median(values: number[], decimals = 0) {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  return Math.round(value * 10 ** decimals) / 10 ** decimals;
}

function reportLayerKey(layer: DiagnosticSample['streams'][number]['layers'][number]) {
  // 空间层按实际 RID 匹配；没有 RID 的统计保留原来的数字序号。
  return layer.rid ?? layer.layer;
}

function summarizeSegments(samples: DiagnosticSample[], clientVersion: string, desktop: boolean) {
  const grouped = new Map<string, { sample: DiagnosticSample; stream: DiagnosticSample['streams'][number] }[]>();
  for (const sample of samples) for (const stream of sample.streams) {
    const entries = grouped.get(stream.segmentId) ?? [];
    entries.push({ sample, stream }); grouped.set(stream.segmentId, entries);
  }
  return [...grouped].map(([segmentId, entries]) => {
    const first = entries[0]; const last = entries[entries.length - 1];
    const paused = entries.map(({ sample, stream }) => stream.subscription.subscribed === false
      || stream.subscription.enabled === false || stream.subscription.muted === true
      || stream.viewing?.visibleViews === 0
      || (stream.direction === '发送' && sample.nativeVideoSessionMatched && sample.native?.captureSuspended === true));
    // 恢复后的首区间仍跨越暂停边界；仅排除明确暂停，不掩盖正常运行时的零帧。
    const comparableEntries = entries.filter((_, index) => !paused[index] && !paused[index - 1]);
    const sourceFps = comparableEntries.map(({ stream }) => stream.sourceFps).filter((value): value is number => value !== null);
    const submittedFps = comparableEntries.map(({ stream }) => stream.nativeInputInterval?.submittedFps)
      .filter((value): value is number => typeof value === 'number');
    const receivedFps = comparableEntries.map(({ stream }) => stream.nativeInputInterval?.receivedFps)
      .filter((value): value is number => typeof value === 'number');
    const playbackFps = comparableEntries.map(({ stream }) => stream.playbackFps).filter((value): value is number => value !== null);
    const nativeCaptureFps = comparableEntries.filter(({ stream, sample }) =>
      stream.direction === '发送' && sample.nativeVideoSessionMatched)
      .map(({ sample }) => sample.nativeInterval?.receivedFps)
      .filter((value): value is number => typeof value === 'number');
    const nativeProcessedFps = comparableEntries.filter(({ stream, sample }) =>
      stream.direction === '发送' && sample.nativeVideoSessionMatched)
      .map(({ sample }) => sample.nativeInterval?.processedFps)
      .filter((value): value is number => typeof value === 'number');
    const renderEntries = comparableEntries.filter(({ stream, sample }) =>
      stream.direction === '发送' && sample.nativeVideoSessionMatched);
    const typicalMs = (values: (number | null | undefined)[]) =>
      median(values.filter((value): value is number => typeof value === 'number'), 1);
    const obsRenderFps = renderEntries.map(({ sample }) => sample.obsRenderInterval?.renderedFps)
      .filter((value): value is number => typeof value === 'number');
    const renderMs = renderEntries.map(({ sample }) => sample.native?.obsRender?.averageRenderMs)
      .filter((value): value is number => typeof value === 'number');
    const renderTotal = renderEntries.reduce((sum, { sample }) => sum + (sample.obsRenderInterval?.totalFrames ?? 0), 0);
    const renderLagged = renderEntries.reduce((sum, { sample }) => sum + (sample.obsRenderInterval?.laggedFrames ?? 0), 0);
    const layerIds = new Set(entries.flatMap(({ stream }) => stream.layers.map(reportLayerKey)));
    const layers = Array.from(layerIds, (key) => {
      const matching = entries.flatMap(({ stream }) => stream.layers.filter((item) => reportLayerKey(item) === key));
      const active = matching.at(-1)!.active;
      const measured = comparableEntries.flatMap(({ stream }) => stream.layers.filter((item) => reportLayerKey(item) === key && item.active !== false));
      const values = measured.map((item) => item.fps).filter((value): value is number => value !== null);
      const numbers = (field: 'bitrateKbps' | 'averageEncodeMs' | 'averageDecodeMs' | 'roundTripMs' | 'transportRoundTripMs' | 'receiverReportedLossPercent' | 'receiveLossPercent' | 'jitterBufferMs') =>
        measured.map((item) => item[field]).filter((value): value is number => value !== null);
      return { layer: matching[0].layer, rid: matching[0].rid, active, size: matching.find((item) => item.size !== '未知')?.size ?? null,
        typicalFps: median(values), validSamples: values.length,
        typicalBitrateKbps: median(numbers('bitrateKbps')), typicalEncodeMs: median(numbers('averageEncodeMs'), 1),
        typicalDecodeMs: median(numbers('averageDecodeMs'), 1),
        decoderImplementations: [...new Set(matching.map(item => item.decoder).filter(value => value !== null))],
        powerEfficientDecoderValues: [...new Set(matching.map(item => item.powerEfficientDecoder).filter(value => value !== null))],
        encoderImplementations: [...new Set(matching.map((item) => item.encoder).filter((value) => value !== null))],
        powerEfficientEncoderValues: [...new Set(matching.map((item) => item.powerEfficientEncoder).filter((value) => value !== null))],
        network: { typicalRoundTripMs: median(numbers('roundTripMs')),
          ...(first.stream.direction === '发送'
            ? { typicalPacketSendDelayMs: typicalMs(measured.map(item => item.packetSendDelayMs)) }
            : { typicalJitterBufferMinimumMs: typicalMs(measured.map(item => item.jitterBufferMinimumMs)),
              typicalJitterBufferTargetMs: typicalMs(measured.map(item => item.jitterBufferTargetMs)) }),
          typicalTransportRoundTripMs: median(numbers('transportRoundTripMs')),
          typicalReceiverReportedLossPercent: median(numbers('receiverReportedLossPercent'), 2),
          typicalReceiveLossPercent: median(numbers('receiveLossPercent'), 2), typicalJitterBufferMs: median(numbers('jitterBufferMs'), 1),
          validSamples: { roundTrip: numbers('roundTripMs').length, transportRoundTrip: numbers('transportRoundTripMs').length,
            receiverReport: numbers('receiverReportedLossPercent').length,
            receiveLoss: numbers('receiveLossPercent').length, jitterBuffer: numbers('jitterBufferMs').length } } };
    });
    const totalReceived = comparableEntries.reduce((sum, { stream }) => sum + (stream.nativeInputInterval?.receivedFrames ?? 0), 0);
    const totalBackpressureDrops = comparableEntries.reduce((sum, { stream }) =>
      sum + (stream.nativeInputInterval?.backpressureDroppedFrames ?? 0), 0);
    const warnings = new Set<string>();
    for (const [index, { sample, stream }] of entries.entries()) {
      if (!sample.pageVisible) warnings.add('页面在后台，采样定时器可能被系统节流。');
      if (sample.actualIntervalMs !== null && sample.actualIntervalMs > SAMPLE_INTERVAL_MS * 1.5) {
        warnings.add(`存在较长采样区间（约 ${Math.round(sample.actualIntervalMs / 1000)} 秒），区间 FPS 是该时段平均值。`);
      }
      if (sample.failures.length) warnings.add('部分统计读取失败或缺失。');
      if (stream.nativeInput?.frameRateAdjustmentFailed) warnings.add('采集帧率自动调整失败，保留最后确认的运行目标；不代表已恢复用户帧率。');
      if (stream.subscription.subscribed === false) warnings.add('接收端未订阅此路视频。');
      if (stream.viewing?.visibleViews === 0) warnings.add('本机没有可见观看位置，主动暂停接收，不作为卡顿。');
      if (stream.viewing?.hiddenWindowViews) warnings.add('存在隐藏窗口中的观看位置。');
      if (stream.viewing?.offscreenViews) warnings.add('存在滚出可视区域的观看位置。');
      if (stream.segmentReason === 'viewing-change') warnings.add('观看需求变化后重新建立统计基线。');
      if (paused[index]) {
        warnings.add('记录期间存在暂停或静音状态。');
        warnings.add('明确暂停及恢复边界区间不计入摘要帧率和页面背压比例；原始样本仍保留。');
      }
      if (stream.layers.some((layer) => layer.active === false)) warnings.add('部分编码层处于停用状态。');
      if (stream.segmentReason === 'counter-reset') warnings.add('计数器重置后已另起分段。');
    }
    if ((first.stream.direction === '发送' && sourceFps.length === 0)
        || (first.stream.direction === '接收' && playbackFps.length === 0)
        || (first.stream.direction === '发送' && submittedFps.length === 0)) {
      warnings.add('至少一个阶段没有可比较样本；等待统计或缺失值不按 0 处理。');
    }
    const firstNativeInput = entries.find(({ stream }) => typeof stream.nativeInput?.firstFrameMs === 'number')?.stream.nativeInput;
    const matchedNativeSamples = entries.filter(({ sample }) => sample.nativeVideoSessionMatched)
      .map(({ sample }) => sample.native).filter((value) => value !== null);
    const native = matchedNativeSamples[0];
    const latestNative = matchedNativeSamples[matchedNativeSamples.length - 1];
    const obsBridgeDroppedFrames = native?.captureBackend === 'obsLibobs'
      && typeof native.obsBridgeDroppedFrames === 'number'
      && typeof latestNative?.obsBridgeDroppedFrames === 'number'
      && latestNative.obsBridgeDroppedFrames >= native.obsBridgeDroppedFrames
      ? latestNative.obsBridgeDroppedFrames - native.obsBridgeDroppedFrames : null;
    if (native?.captureBackend === 'obsLibobs') {
      warnings.add('OBS 帧计数截至宿主事件发出，不代表 Electron 已成功导入纹理或 LiveKit 已编码。');
      warnings.add('OBS 渲染 FPS 不代表不同来源画面；渲染耗时是内部约一秒滚动均值，不是编码或端到端延迟。');
    }
    const nativeResolution = first.stream.direction === '发送' && native?.frameWidth && native.frameHeight
      ? `${native.frameWidth}×${native.frameHeight}` : null;
    const encodedDimensions = [...new Set(entries.flatMap(({ stream }) => stream.layers)
      .map((layer) => layer.size).filter((size) => size !== '未知'))];
    const targetResolution = entries.map(({ stream }) => stream.target?.resolution).find(Boolean) ?? null;
    const typicalReceivedFps = median(receivedFps);
    const typicalSubmittedFps = median(submittedFps);
    const observations = [
      typicalReceivedFps !== null ? `页面收到约 ${typicalReceivedFps} FPS。` : null,
      typicalSubmittedFps !== null ? `页面提交约 ${typicalSubmittedFps} FPS。` : null,
      layers.some((layer) => layer.typicalFps !== null)
        ? `${first.stream.direction === '发送' ? '编码' : '解码'}层 FPS 分别记录为 ${layers.map((layer) => `${layer.rid ?? `第 ${layer.layer}`} 层 ${layer.typicalFps ?? '等待统计'}`).join('、')}，不跨层相加。` : null,
      median(playbackFps) !== null ? `本机显示约 ${median(playbackFps)} FPS。` : null,
      median(nativeCaptureFps) !== null ? `${native?.captureBackend === 'obsLibobs' ? 'OBS 渲染回调' : '原生采集收到'}约 ${median(nativeCaptureFps)} FPS。` : null,
      median(nativeProcessedFps) !== null ? `${native?.captureBackend === 'obsLibobs' ? 'OBS 宿主发出共享纹理帧' : '原生采集处理'}约 ${median(nativeProcessedFps)} FPS。` : null,
      obsBridgeDroppedFrames !== null ? `记录期间 OBS 纹理桥累计丢帧 ${obsBridgeDroppedFrames}（槽位忙或 GPU 等待跳过）。` : null,
      median(obsRenderFps) !== null ? `OBS 渲染循环约 ${median(obsRenderFps)} FPS。` : null,
      median(renderMs, 2) !== null ? `OBS 平均渲染耗时典型值 ${median(renderMs, 2)} ms。` : null,
      renderTotal > 0 ? `OBS 可比较区间延误 ${renderLagged} / ${renderTotal} 个渲染时隙。` : null,
      totalBackpressureDrops > 0 ? `页面背压期间累计丢弃 ${totalBackpressureDrops} 帧（占收到真实帧 ${totalReceived > 0
        ? `${Math.round(totalBackpressureDrops / totalReceived * 10_000) / 100}%` : '比例待统计'}）。` : null,
    ].filter((value): value is string => value !== null);
    const evidence = [
      { stage: '来源供帧', available: nativeProcessedFps.length > 0 || sourceFps.length > 0 },
      { stage: '页面交付', available: submittedFps.length > 0 },
      { stage: first.stream.direction === '发送' ? '编码' : '解码', available: layers.some((layer) => layer.validSamples > 0) },
      { stage: '网络反馈', available: layers.some((layer) => layer.network.validSamples.receiverReport > 0
        || layer.network.validSamples.roundTrip > 0 || layer.network.validSamples.transportRoundTrip > 0
        || layer.network.validSamples.receiveLoss > 0) },
      { stage: '本机播放', available: playbackFps.length > 0 },
      { stage: 'OBS 渲染', available: obsRenderFps.length > 0 },
    ];
    if (first.stream.direction === '发送' && !evidence[3].available) warnings.add('没有有效的新接收报告，不能据此判断发送网络正常或异常。');
    return {
      segmentId, member: first.stream.member, direction: first.stream.direction,
      ...(first.stream.direction === '接收' && { lowLatency: first.sample.requestedSettings.lowLatency }),
      clientVersion, captureMode: first.stream.direction === '发送'
        ? native?.captureBackend ?? (desktop ? '桌面采集方式未取得' : '浏览器屏幕采集') : null,
      quality: first.stream.direction === '发送' ? first.sample.requestedSettings.quality : null,
      preset: first.stream.direction === '发送' ? first.sample.requestedSettings.preset : null,
      bitrateMode: first.stream.direction === '发送' ? first.sample.requestedSettings.bitrateMode : null,
      actualDimensions: { source: nativeResolution, encoded: encodedDimensions }, targetDimensions: targetResolution,
      durationMs: Math.max(0, last.sample.elapsedMs - first.sample.elapsedMs), sampleCount: entries.length,
      validSampleCounts: { nativeCaptureFps: nativeCaptureFps.length, nativeProcessedFps: nativeProcessedFps.length,
        sourceFps: sourceFps.length, pageReceivedFps: receivedFps.length, pageSubmittedFps: submittedFps.length,
        playbackFps: playbackFps.length },
      typicalFps: { nativeCapture: median(nativeCaptureFps), nativeProcessed: median(nativeProcessedFps),
        source: median(sourceFps), pageReceived: median(receivedFps), pageSubmitted: median(submittedFps),
        encodingLayers: layers, playback: median(playbackFps) },
      pageBackpressureDropRate: totalReceived > 0 ? Math.round(totalBackpressureDrops / totalReceived * 10_000) / 100 : null,
      pageBackpressureDroppedFrames: totalBackpressureDrops, pageReceivedFrames: totalReceived,
      localFirstFrameMs: firstNativeInput?.firstFrameMs ?? null,
      typicalFrameTimingMs: first.stream.direction === '发送' ? {
        gpuCopy: typicalMs(renderEntries.map(({ sample }) => sample.nativeInterval?.averageGpuCopyMs)),
        textureTransfer: typicalMs(renderEntries.map(({ sample }) => sample.nativeInterval?.averageTextureTransferMs)),
        pending: typicalMs(comparableEntries.map(({ stream }) => stream.nativeInputInterval?.averagePendingMs)),
        write: typicalMs(comparableEntries.map(({ stream }) => stream.nativeInputInterval?.averageWriteMs)),
      } : {
        receiveToDisplay: typicalMs(comparableEntries.map(({ stream }) => stream.frameTiming?.receiveToDisplayMs)),
        estimatedCaptureToDisplay: typicalMs(comparableEntries.map(({ stream }) => stream.frameTiming?.estimatedCaptureToDisplayMs)),
      },
      obsRender: { typicalFps: median(obsRenderFps), typicalRenderMs: median(renderMs, 2),
        validSamples: obsRenderFps.length, averageValidSamples: renderMs.length,
        totalFrames: obsRenderFps.length ? renderTotal : null, laggedFrames: obsRenderFps.length ? renderLagged : null,
        laggedPercent: renderTotal > 0 ? Math.round(renderLagged / renderTotal * 10_000) / 100 : null },
      evidence, observations, warnings: [...warnings],
    };
  });
}

/** 导出只挑选统计字段，不能序列化原始SDK报告、来源对象、昵称或会话标识。 */
function aliasFor(aliases: Map<string, string>, identity: string) {
  if (!aliases.has(identity)) {
    const assigned = new Set(aliases.values());
    let number = aliases.size + 1;
    while (assigned.has(`member-${number}`)) number++;
    aliases.set(identity, `member-${number}`);
  }
  return aliases.get(identity)!;
}

type VoiceStatus = Partial<ReturnType<DirectVoice['diagnostics']>> & { state: string };
type VoiceEvent = Omit<VoiceChange, 'identity'> & { member: string; time: string };
const MAX_VOICE_EVENTS = 512;

// 直连在回退期间仍探测恢复情况。两条路分开计数，不能把探测包当作正在播放的音频。
function voiceSample(member: string, status: VoiceStatus, receiving: boolean,
  previous: Map<string, ReturnType<typeof audioCounters>>) {
  const inbound = status.inbound;
  const now = Date.now();
  const fresh = inbound && Math.abs(now - inbound.timestamp) < 1500 ? inbound : undefined;
  const counters = fresh && audioCounters(fresh);
  const interval = counters && readAudioQuality(counters, previous.get(member));
  if (counters) previous.set(member, counters);
  else previous.delete(member);
  return { member, state: status.state, reason: status.reason ?? null,
    route: status.state === 'direct' ? 'p2p' : receiving ? 'livekit' : 'inactive',
    p2p: fresh ? { time: new Date(fresh.timestamp).toISOString(), received: numeric(fresh.packetsReceived),
      lost: numeric(fresh.packetsLost), packetAgeMs: numeric(status.packetAgeMs),
      jitterMs: fresh.jitter == null ? null : numeric(Math.round(fresh.jitter * 1000)),
      interval: interval?.intervalMs ? { ms: Math.round(interval.intervalMs), received: interval.receivedPackets,
        lost: interval.lostPackets, lossPercent: interval.lossPercent, concealedMs: interval.concealedSamples === null
          ? null : Math.round(interval.concealedSamples / 48), discarded: interval.discardedPackets } : null } : null };
}

export function diagnosticReportSample(snapshot: MediaDiagnosticsSnapshot, aliases: Map<string, string>,
  voice?: ReturnType<typeof voiceSample>[]) {
  const alias = (identity: string) => aliasFor(aliases, identity);
  const native = snapshot.native;
  const stall = native?.microphoneDelivery?.mainStallContext;
  const recordingPhase = native?.recording && ['idle', 'starting', 'recording', 'stopping', 'saved', 'failed'].includes(native.recording.phase)
    ? native.recording.phase : null;
  return {
    time: snapshot.time, pageVisible: snapshot.pageVisible, participantCount: snapshot.participantCount,
    ...(voice && { voice }),
    remoteParticipantCount: numeric(snapshot.remoteParticipantCount), roomState: label(snapshot.roomState),
    dynacast: snapshot.dynacast,
    activity: { localCapture: native && ['idle', 'starting', 'running', 'stopping'].includes(native.state) ? native.state : null,
      publishedVideo: snapshot.streams.some(stream => stream.direction === '发送'),
      subscribedVideo: snapshot.streams.some(stream => stream.direction === '接收' && stream.subscription.subscribed === true
        && stream.subscription.enabled !== false && stream.subscription.muted !== true),
      microphoneTrack: snapshot.audio.some(track => track.source === 'microphone' && track.direction === '发送'),
      localRecording: recordingPhase },
    nativeVideoSessionMatched: Boolean(snapshot.native?.sessionId && snapshot.streams.some((stream) =>
      stream.direction === '发送' && stream.nativeInput?.sessionId === snapshot.native?.sessionId)),
    nativeInterval: snapshot.nativeInterval && {
      elapsedMs: numeric(snapshot.nativeInterval.elapsedMs),
      framesReceived: numeric(snapshot.nativeInterval.framesReceived),
      framesProcessed: numeric(snapshot.nativeInterval.framesProcessed),
      receivedFps: numeric(snapshot.nativeInterval.receivedFps),
      processedFps: numeric(snapshot.nativeInterval.processedFps),
      averageGpuCopyMs: numeric(snapshot.nativeInterval.averageGpuCopyMs),
      averageTextureTransferMs: numeric(snapshot.nativeInterval.averageTextureTransferMs),
    },
    obsRenderInterval: snapshot.obsRenderInterval && {
      elapsedMs: numeric(snapshot.obsRenderInterval.elapsedMs), totalFrames: numeric(snapshot.obsRenderInterval.totalFrames),
      laggedFrames: numeric(snapshot.obsRenderInterval.laggedFrames), renderedFps: numeric(snapshot.obsRenderInterval.renderedFps),
      laggedPercent: numeric(snapshot.obsRenderInterval.laggedPercent),
    },
    omittedParticipants: snapshot.omittedParticipants, process: snapshot.process && {
      cpuPercent: numeric(snapshot.process.cpuPercent), memoryMb: numeric(snapshot.process.memoryMb),
      clientCpuCorePercent: numeric(snapshot.process.clientCpuCorePercent),
      clientCpuMachinePercent: numeric(snapshot.process.clientCpuMachinePercent), logicalProcessors: numeric(snapshot.process.logicalProcessors),
      entries: snapshot.process.entries.map((entry) => ({
        role: ['electron-Browser', 'electron-Tab', 'electron-GPU', 'electron-Utility', 'electron-other', 'obs', 'obs-audio', 'media', 'activity']
          .includes(entry.role) ? entry.role : 'unknown',
        state: ['running', 'stopped', 'unavailable'].includes(entry.state) ? entry.state : 'unavailable',
        workingSetMiB: numeric(entry.workingSetMiB), privateCommitMiB: numeric(entry.privateCommitMiB),
        cpuCorePercent: numeric(entry.cpuCorePercent), intervalMs: numeric(entry.intervalMs),
        ioReadBytesPerSecond: numeric(entry.ioReadBytesPerSecond), ioWriteBytesPerSecond: numeric(entry.ioWriteBytesPerSecond),
      })),
    }, failures: snapshot.failures.map(errorCode).filter(Boolean),
    streams: snapshot.streams.map((stream) => ({ member: alias(stream.identity), direction: stream.direction,
      ...(stream.shareReference && /^[0-9a-f]{24}$/.test(stream.shareReference) ? { shareReference: stream.shareReference } : {}),
      target: stream.target && { resolution: stream.target.resolution, frameRate: numeric(stream.target.frameRate),
        displaySurface: label(stream.target.displaySurface) },
      sourceFrames: numeric(stream.sourceFrames), sourceFps: numeric(stream.sourceFps), sourceIntervalMs: numeric(stream.sourceIntervalMs),
      playbackFrames: numeric(stream.playbackFrames), playbackFps: numeric(stream.playbackFps),
      playbackIntervalMs: numeric(stream.playbackIntervalMs),
      playbackDrops: numeric(stream.playbackDrops),
      ...(stream.direction === '接收' && { playoutPreference: stream.playoutPreference === 'auto' ? 'auto' : numeric(stream.playoutPreference) }),
      frameTiming: stream.direction === '接收' && stream.frameTiming ? {
        received: numeric(stream.frameTiming.received), captured: numeric(stream.frameTiming.captured),
        receiveToDisplayMs: numeric(stream.frameTiming.receiveToDisplayMs),
        estimatedCaptureToDisplayMs: numeric(stream.frameTiming.estimatedCaptureToDisplayMs),
      } : null,
      subscription: { subscribed: stream.subscription.subscribed, enabled: stream.subscription.enabled,
        muted: stream.subscription.muted },
      viewing: stream.viewing && {
        registeredViews: numeric(stream.viewing.registeredViews), visibleViews: numeric(stream.viewing.visibleViews),
        inactiveViews: numeric(stream.viewing.inactiveViews), hiddenWindowViews: numeric(stream.viewing.hiddenWindowViews),
        offscreenViews: numeric(stream.viewing.offscreenViews),
        requestedQuality: ['high', 'medium', 'low'].includes(stream.viewing.requestedQuality ?? '') ? stream.viewing.requestedQuality : null,
        ...(stream.viewing.recoveryRefreshes !== undefined ? { recoveryRefreshes: numeric(stream.viewing.recoveryRefreshes) } : {}),
        ...(stream.viewing.networkPausedViews !== undefined ? { networkPausedViews: numeric(stream.viewing.networkPausedViews) } : {}),
        ...(stream.viewing.networkQualityLimit ? { networkQualityLimit: stream.viewing.networkQualityLimit } : {}),
      },
      nativeInput: stream.nativeInput && {
        receivedFrames: numeric(stream.nativeInput.receivedFrames), submittedFrames: numeric(stream.nativeInput.submittedFrames),
        backpressureDroppedFrames: numeric(stream.nativeInput.backpressureDroppedFrames),
        suspendedDroppedFrames: numeric(stream.nativeInput.suspendedDroppedFrames),
        completedWrites: numeric(stream.nativeInput.completedWrites), writeFailures: numeric(stream.nativeInput.writeFailures),
        pendingWrite: stream.nativeInput.pendingWrite,
        firstFrameMs: numeric(stream.nativeInput.firstFrameMs),
        requestedFrameRate: numeric(stream.nativeInput.requestedFrameRate),
        captureFrameRate: numeric(stream.nativeInput.captureFrameRate),
        deliveryFrameRate: numeric(stream.nativeInput.deliveryFrameRate),
        frameRateAdjustmentFailed: stream.nativeInput.frameRateAdjustmentFailed === true,
      },
      nativeInputInterval: stream.nativeInputInterval && {
        elapsedMs: numeric(stream.nativeInputInterval.elapsedMs),
        receivedFrames: numeric(stream.nativeInputInterval.receivedFrames),
        submittedFrames: numeric(stream.nativeInputInterval.submittedFrames),
        backpressureDroppedFrames: numeric(stream.nativeInputInterval.backpressureDroppedFrames),
        receivedFps: numeric(stream.nativeInputInterval.receivedFps),
        submittedFps: numeric(stream.nativeInputInterval.submittedFps),
        backpressureDropRate: numeric(stream.nativeInputInterval.backpressureDropRate),
        averagePendingMs: numeric(stream.nativeInputInterval.averagePendingMs),
        averageWriteMs: numeric(stream.nativeInputInterval.averageWriteMs),
      },
      layers: stream.layers.map((layer, index) => ({ layer: index + 1, rid: layer.rid ?? null, size: layer.size, codec: label(layer.codec),
        ...(layer.codec === 'H264' && layer.h264ProfileLevelId && /^[0-9a-f]{6}$/.test(layer.h264ProfileLevelId)
          && { h264ProfileLevelId: layer.h264ProfileLevelId }),
        active: layer.active,
        frameCount: numeric(layer.frameCount), fps: numeric(layer.fps), intervalMs: numeric(layer.intervalMs),
        keyFrames: numeric(layer.keyFrames), nackCount: numeric(layer.nackCount), pliCount: numeric(layer.pliCount),
        ...(stream.direction === '接收' && { framesReceived: numeric(layer.framesReceived),
          jitterBufferMinimumMs: numeric(layer.jitterBufferMinimumMs), jitterBufferTargetMs: numeric(layer.jitterBufferTargetMs),
          jitterBufferEmittedCount: numeric(layer.jitterBufferEmittedCount),
          retransmittedPacketsReceived: numeric(layer.retransmittedPacketsReceived) }),
        bitrateKbps: numeric(layer.bitrateKbps), encoder: label(layer.encoder),
        decoder: label(layer.decoder), averageDecodeMs: numeric(layer.averageDecodeMs),
        powerEfficientDecoder: typeof layer.powerEfficientDecoder === 'boolean' ? layer.powerEfficientDecoder : null,
        freezeCount: numeric(layer.freezeCount), totalFreezeDurationMs: numeric(layer.totalFreezeDurationMs),
        powerEfficientEncoder: typeof layer.powerEfficientEncoder === 'boolean' ? layer.powerEfficientEncoder : null,
        roundTripMs: numeric(layer.roundTripMs), transportRoundTripMs: numeric(layer.transportRoundTripMs),
        ...((layer.iceProtocol === 'udp' || layer.iceProtocol === 'tcp') && { iceProtocol: layer.iceProtocol }),
        receiverReportedLossPercent: numeric(layer.receiverReportedLossPercent),
        ...(stream.direction === '发送' && {
          receiverReportedLostPackets: numeric(layer.receiverReportedLostPackets),
          packetSendDelayMs: numeric(layer.packetSendDelayMs),
          ...(numeric(layer.averageEncodeQp) !== null && { averageEncodeQp: layer.averageEncodeQp }),
          ...(numeric(layer.targetEncodeKbps) !== null && { targetEncodeKbps: layer.targetEncodeKbps }),
        }),
        feedbackAgeMs: numeric(layer.feedbackAgeMs), receiveLossPercent: numeric(layer.receiveLossPercent),
        jitterBufferMs: numeric(layer.jitterBufferMs),
        limitation: label(layer.limitation), averageEncodeMs: numeric(layer.averageEncodeMs),
        droppedFrames: numeric(layer.droppedFrames), lostPackets: numeric(layer.lostPackets) })),
    })),
    audio: snapshot.audio.map((audio) => ({ member: alias(audio.identity), source: audio.source, direction: audio.direction,
      ...(audio.source === 'microphone' && audio.microphoneReference && /^[0-9a-f]{24}$/.test(audio.microphoneReference)
        ? { microphoneReference: audio.microphoneReference } : {}),
      ...(audio.statsSampledAt ? { statsSampledAt: audio.statsSampledAt } : {}),
      ...(audio.direction === '接收' && { playoutPreference: audio.playoutPreference === 'auto' ? 'auto' : numeric(audio.playoutPreference) }),
      sampleRate: numeric(audio.sampleRate), channels: numeric(audio.channels), packetsLost: numeric(audio.packetsLost),
      iceProtocol: audio.iceProtocol === 'udp' || audio.iceProtocol === 'tcp' ? audio.iceProtocol : null,
      uplink: audio.uplink && { intervalMs: numeric(audio.uplink.intervalMs), sentPackets: numeric(audio.uplink.sentPackets),
        packetSendDelayMs: numeric(audio.uplink.packetSendDelayMs),
        receiverReportedLossPercent: numeric(audio.uplink.receiverReportedLossPercent),
        receiverReportedLostPackets: numeric(audio.uplink.receiverReportedLostPackets), feedbackAgeMs: numeric(audio.uplink.feedbackAgeMs) },
      jitterMs: numeric(audio.jitterMs), quality: audio.quality ? {
        intervalMs: numeric(audio.quality.intervalMs), receivedPackets: numeric(audio.quality.receivedPackets),
        lostPackets: numeric(audio.quality.lostPackets), lossPercent: numeric(audio.quality.lossPercent),
        discardedPackets: numeric(audio.quality.discardedPackets),
        concealedSamples: numeric(audio.quality.concealedSamples), silentConcealedSamples: numeric(audio.quality.silentConcealedSamples),
        concealmentEvents: numeric(audio.quality.concealmentEvents), concealmentPercent: numeric(audio.quality.concealmentPercent),
        jitterBufferMs: numeric(audio.quality.jitterBufferMs),
        jitterBufferMinimumMs: numeric(audio.quality.jitterBufferMinimumMs),
        jitterBufferTargetMs: numeric(audio.quality.jitterBufferTargetMs),
      } : null })),
    native: native && {
      helperVersion: label(native.helperVersion), captureBackend: label(native.captureBackend),
      state: native.state, available: native.available, sourceKind: native.sourceKind,
      frameWidth: numeric(native.frameWidth), frameHeight: numeric(native.frameHeight),
      framesReceived: numeric(native.framesReceived), framesProcessed: numeric(native.framesProcessed),
      obsBridgeDroppedFrames: numeric(native.obsBridgeDroppedFrames),
      obsRender: native.obsRender ? { configuration: numeric(native.obsRender.configuration),
        elapsedMs: numeric(native.obsRender.elapsedMs), totalFrames: numeric(native.obsRender.totalFrames),
        laggedFrames: numeric(native.obsRender.laggedFrames), activeFps: numeric(native.obsRender.activeFps),
        averageRenderMs: numeric(native.obsRender.averageRenderMs) } : null,
      recording: native.recording ? {
        phase: recordingPhase,
        holdingResources: typeof native.recording.holdingResources === 'boolean' ? native.recording.holdingResources : null,
        applicationAudio: typeof native.recording.applicationAudio === 'boolean' ? native.recording.applicationAudio : null,
        microphone: typeof native.recording.microphone === 'boolean' ? native.recording.microphone : null,
        friends: typeof native.recording.friends === 'boolean' ? native.recording.friends : null,
      } : null,
      captureSuspended: native.captureSuspended,
      microphoneCaptureDroppedChunks: numeric(native.microphoneCaptureDroppedChunks),
      microphoneDelivery: native.microphoneDelivery ? {
        pipeReadPackets: numeric(native.microphoneDelivery.pipeReadPackets),
        lastPipeReadAgeMs: numeric(native.microphoneDelivery.lastPipeReadAgeMs),
        maxPipeReadGapMs: numeric(native.microphoneDelivery.maxPipeReadGapMs),
        lastMainStallMs: numeric(native.microphoneDelivery.lastMainStallMs),
        lastMainStallAgeMs: numeric(native.microphoneDelivery.lastMainStallAgeMs),
        mainStallWindowMs: numeric(native.microphoneDelivery.mainStallWindowMs),
        mainStallThreadCpuMs: numeric(native.microphoneDelivery.mainStallThreadCpuMs),
        mainStallContext: stall ? {
          windowChangeAgeMs: numeric(stall.windowChangeAgeMs), captureStartAgeMs: numeric(stall.captureStartAgeMs),
          suspensionChangeAgeMs: numeric(stall.suspensionChangeAgeMs),
          suspended: typeof stall.suspended === 'boolean' ? stall.suspended : null,
          textureSyncStage: stall.textureSyncStage && ['import', 'submit', 'release'].includes(stall.textureSyncStage)
            ? stall.textureSyncStage : null,
          textureSyncMs: numeric(stall.textureSyncMs), textureSyncAgeMs: numeric(stall.textureSyncAgeMs),
          textureAckMs: numeric(stall.textureAckMs), textureAckAgeMs: numeric(stall.textureAckAgeMs),
        } : null,
        hostDroppedChunks: numeric(native.microphoneDelivery.hostDroppedChunks),
        hostDropSampleAgeMs: numeric(native.microphoneDelivery.hostDropSampleAgeMs),
        lastDropAgeMs: numeric(native.microphoneDelivery.lastDropAgeMs),
        lastDropPipeGapMs: numeric(native.microphoneDelivery.lastDropPipeGapMs),
        lastDropBatchChunks: numeric(native.microphoneDelivery.lastDropBatchChunks),
        lastDropAckWaitMs: numeric(native.microphoneDelivery.lastDropAckWaitMs),
        acknowledgedChunks: numeric(native.microphoneDelivery.acknowledgedChunks),
        maxAckMs: numeric(native.microphoneDelivery.maxAckMs),
        deliveryDroppedChunks: numeric(native.microphoneDelivery.deliveryDroppedChunks),
        rendererDroppedChunks: numeric(native.microphoneDelivery.rendererDroppedChunks),
        workletDroppedChunks: numeric(native.microphoneDelivery.workletDroppedChunks),
        queuedChunks: numeric(native.microphoneDelivery.queuedChunks),
        recoveredAudioMs: numeric(native.microphoneDelivery.recoveredAudioMs),
        workletUnderrunEvents: numeric(native.microphoneDelivery.workletUnderrunEvents),
        workletUnderrunMs: numeric(native.microphoneDelivery.workletUnderrunMs),
        maxWorkletUnderrunMs: numeric(native.microphoneDelivery.maxWorkletUnderrunMs),
      } : null,
      microphoneCapture: native.microphoneCapture ? {
        sourceState: [0, 1, 2].includes(native.microphoneCapture.sourceState) ? native.microphoneCapture.sourceState : null,
        sourceFrames: numeric(native.microphoneCapture.sourceFrames),
        framesReceived: numeric(native.microphoneCapture.framesReceived),
        pushToTalk: typeof native.microphoneCapture.pushToTalk === 'boolean' ? native.microphoneCapture.pushToTalk : null,
        transmissionAllowed: typeof native.microphoneCapture.transmissionAllowed === 'boolean' ? native.microphoneCapture.transmissionAllowed : null,
        processingMetrics: native.microphoneCapture.processingMetrics ? {
          samples: numeric(native.microphoneCapture.processingMetrics.samples),
          limitedSamples: numeric(native.microphoneCapture.processingMetrics.limitedSamples),
          fullScaleSamples: numeric(native.microphoneCapture.processingMetrics.fullScaleSamples),
          inputRms: numeric(native.microphoneCapture.processingMetrics.inputRms),
          outputRms: numeric(native.microphoneCapture.processingMetrics.outputRms),
          inputPeak: numeric(native.microphoneCapture.processingMetrics.inputPeak),
          outputPeak: numeric(native.microphoneCapture.processingMetrics.outputPeak),
        } : null,
      } : null,
      screenShareAudio: native.screenShareAudio && { state: native.screenShareAudio.state,
        sampleRate: numeric(native.screenShareAudio.sampleRate), channels: numeric(native.screenShareAudio.channels),
        packetsReceived: numeric(native.screenShareAudio.packetsReceived), framesReceived: numeric(native.screenShareAudio.framesReceived),
        silentPackets: numeric(native.screenShareAudio.silentPackets), droppedAudioChunks: numeric(native.screenShareAudio.droppedAudioChunks),
        lastError: errorCode(native.screenShareAudio.lastError) },
    },
  };
}

function resetLayerInterval(layer: DiagnosticSample['streams'][number]['layers'][number]) {
  return { ...layer, fps: null, intervalMs: null, bitrateKbps: null, averageEncodeMs: null, averageEncodeQp: undefined,
    averageDecodeMs: null, receiveLossPercent: null, jitterBufferMs: null,
    ...('packetSendDelayMs' in layer ? { packetSendDelayMs: null } : { jitterBufferMinimumMs: null, jitterBufferTargetMs: null }) };
}

export function useDiagnosticReport(options: {
  voice?: (identity: string) => VoiceStatus;
  voiceGroup?: () => string | null;
  administrator?: () => boolean;
  room: () => Room | null;
  participants: () => Participant[];
  settings: () => DiagnosticSettings;
  automaticDefault?: boolean;
  backgroundUpload?: { userId: string; ready: () => boolean; busy: () => boolean };
}) {
  const latest = shallowRef<MediaDiagnosticsSnapshot | null>(null);
  const recording = ref(false);
  const sampleCount = ref(0);
  const reason = ref('');
  const error = ref('');
  const saving = ref(false);
  const exportStatus = ref('');
  const notes = ref('');
  const problemMarkers = ref<{ time: string; category: string; recording: boolean }[]>([]);
  const automaticEnabled = ref(false);
  const discardedSamples = ref(0);
  const savedSizeBytes = ref<number | null>(null);
  const savedReport = shallowRef<Awaited<ReturnType<NonNullable<Window['lycanDesktop']>['getSavedDiagnosticReport']>>>(null);
  const persistenceError = ref('');
  let viewing = false;
  let disposed = false;
  let generation = 0;
  let polling = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let sampler = createMediaDiagnosticsSampler();
  let startedAt: string | null = null;
  let endedAt: string | null = null;
  let lastRoomDisconnect: { time: string; reason: string } | null = null;
  let samples: DiagnosticSample[] = [];
  const automaticUpload = options.backgroundUpload && useAutomaticDiagnosticUpload({
    userId: options.backgroundUpload.userId,
    recordFailures: () => automaticEnabled.value,
    ready: options.backgroundUpload.ready,
    busy: () => saving.value || options.backgroundUpload!.busy(),
    digest: () => {
      const mediaSamples = samples.filter(sample => sample.audio.length || sample.streams.length);
      const last = mediaSamples.at(-1);
      if (!last) return null;
      let peakLossPercent: number | null = null;
      let peakJitterMs: number | null = null;
      for (const sample of mediaSamples.slice(-30)) {
        for (const audio of sample.audio) {
          const loss = audio.quality?.lossPercent;
          if (loss != null) peakLossPercent = Math.max(peakLossPercent ?? 0, loss);
          if (audio.jitterMs != null) peakJitterMs = Math.max(peakJitterMs ?? 0, audio.jitterMs);
        }
      }
      return {
        capturedAt: last.time, clientVersion: packageInfo.version, sampleCount: mediaSamples.length,
        peakLossPercent, peakJitterMs,
        disconnectReason: lastRoomDisconnect && lastRoomDisconnect.time >= samples[0].time ? lastRoomDisconnect.reason : null,
      };
    },
  });
  let sampleBytes = 0;
  let sampleSizes: number[] = [];
  let sampleSequence = 0;
  let automaticRecording = false;
  let startSettings: ReportSettings | null = null;
  let endSettings: ReportSettings | null = null;
  let startedMonotonicAt = 0;
  let lastSampleMonotonicAt: number | null = null;
  let nextSegmentNumber = 1;
  let lastCheckpointAt = -Infinity;
  let checkpointPromise: Promise<void> | null = null;
  let checkpointRequested = false;
  let clearingSaved = false;
  let savedReportRefreshedAfterCheckpoint = false;
  let closing = false;
  let savedReportGeneration = 0;
  const streamSegments = new Map<string, { sessionKey: string | null; quality: string; dimensions: string; renderConfiguration: number | null;
    viewingRevision: number | null; segmentId: string; lastSampleIndex: number }>();
  const aliases = new Map<string, string>();
  const voiceEvents: VoiceEvent[] = [];
  const roomVoice: RoomVoice[] = [];
  const voiceExchangeUnavailable = ref(false);
  let exchange: ReturnType<typeof connectVoiceDiagnostics> | undefined;
  let droppedRoomVoice = 0;
  watch([options.room, () => options.voiceGroup?.(), () => options.administrator?.(), recording],
    ([room, groupId, administrator, enabled], _, onCleanup) => {
      voiceExchangeUnavailable.value = false;
      if (!room || !groupId || !enabled) return;
      exchange = connectVoiceDiagnostics(room, groupId, administrator === true, id => aliasFor(aliases, id), entry => {
        if (roomVoice.length >= 64) { roomVoice.shift(); droppedRoomVoice++; }
        roomVoice.push(entry);
      }, value => { voiceExchangeUnavailable.value = value; });
      onCleanup(() => { exchange?.stop(); exchange = undefined; });
    }, { flush: 'sync' });
  const previousVoice = new Map<string, ReturnType<typeof audioCounters>>();
  let discardedVoiceEvents = 0;

  function recordVoiceChange(change: VoiceChange) {
    if (disposed || !recording.value) return;
    const member = aliasFor(aliases, change.identity);
    if (change.reason !== 'disabled' && change.reason !== 'session-ended') exchange?.change(change);
    if (change.reason === 'media-ready') previousVoice.delete(member);
    if (voiceEvents.length >= MAX_VOICE_EVENTS) { voiceEvents.shift(); discardedVoiceEvents++; }
    voiceEvents.push({ time: new Date().toISOString(), member, from: change.from, to: change.to,
      reason: change.reason, received: numeric(change.received), lost: numeric(change.lost),
      packetAgeMs: numeric(change.packetAgeMs) });
  }

  function sampleVoice(room: Room, participants: Participant[]) {
    const entries = [];
    for (const participant of participants.slice(0, 32)) {
      if (participant === room.localParticipant) continue;
      const mic = participant.getTrackPublication(Track.Source.Microphone);
      if (!mic) continue;
      const receiving = mic.isSubscribed && !mic.isMuted && (!('isEnabled' in mic) || mic.isEnabled === true);
      entries.push(voiceSample(aliasFor(aliases, participant.identity), options.voice!(participant.identity),
        receiving, previousVoice));
    }
    const active = new Set(entries.map(item => item.member));
    for (const member of previousVoice.keys()) if (!active.has(member)) previousVoice.delete(member);
    return entries;
  }

  function resetVoice() {
    previousVoice.clear();
    voiceEvents.length = 0;
    roomVoice.length = 0;
    droppedRoomVoice = 0;
    discardedVoiceEvents = 0;
  }
  const membersByAlias = new Map<string, { userId: string; nickname: string | null }>();

  // 采样仍只用别名。只关联有音视频记录的账号，不保留多设备连接代次或整个房间名单。
  function rememberMembers(participants: Participant[]) {
    for (const participant of participants) {
      const alias = aliases.get(participant.identity);
      if (!alias) continue;
      const account = accountIdentity(participant.identity);
      if (!/^user-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(account)) continue;
      const nickname = participant.name?.trim();
      const previous = membersByAlias.get(alias);
      const name = nickname && nickname !== participant.identity ? nickname : previous?.nickname ?? null;
      if (previous?.nickname !== name) membersByAlias.set(alias, { userId: account.slice(5), nickname: name });
    }
  }

  function memberDetails() {
    return {
      ...(options.backgroundUpload && { recordedBy: options.backgroundUpload.userId }),
      ...(membersByAlias.size && { members: Object.fromEntries(membersByAlias) }),
    };
  }

  function readSettings(): ReportSettings {
    const { customQuality, ...settings } = options.settings();
    const selected = SCREEN_SHARE_QUALITIES.find((item) => item.id === settings.quality);
    const preset = selected ? screenShareQuality(selected.id, customQuality) : null;
    const bitrateMode = !preset ? null
      : selected?.id === 'custom' && customQuality?.bitrateMbps !== undefined ? 'manual' : 'recommended';
    return { ...settings, bitrateMode,
      preset: preset ? { width: preset.width, height: preset.height,
        maxFrameRate: preset.fps, maxBitrate: preset.bitrate } : null };
  }

  function updateTimer() {
    if (!timer && (viewing || recording.value)) timer = setInterval(() => void poll(), SAMPLE_INTERVAL_MS);
    if (timer && !viewing && !recording.value) { clearInterval(timer); timer = undefined; }
  }

  function trimAutomaticSamples(elapsedMs: number) {
    while (samples.length && (samples.length > MAX_SAMPLES || sampleBytes > MAX_SAMPLE_BYTES
        || elapsedMs - samples[0].elapsedMs > MAX_DURATION_MS)) {
      samples.shift(); sampleBytes -= sampleSizes.shift()!; discardedSamples.value++;
    }
    if (!discardedSamples.value) return;
    const members = new Set<string>();
    const retain = (entry: RoomVoice) => {
      members.add(entry.listener);
      if (entry.change) members.add(entry.change.source);
      for (const path of entry.paths ?? []) members.add(path.source);
    };
    roomVoice.forEach(retain);
    while (voiceEvents.length && samples.length && voiceEvents[0].time < samples[0].time) {
      voiceEvents.shift(); discardedVoiceEvents++;
    }
    for (const event of voiceEvents) members.add(event.member);
    const streamKeys = new Set<string>();
    for (const sample of samples) {
      for (const stream of sample.streams) {
        members.add(stream.member);
        streamKeys.add(`${stream.member}:${stream.direction}`);
      }
      for (const audio of sample.audio) members.add(audio.member);
      for (const entry of sample.voice ?? []) members.add(entry.member);
      sample.roomVoice?.forEach(retain);
    }
    for (const [identity, member] of aliases) {
      if (members.has(member)) continue;
      aliases.delete(identity);
      membersByAlias.delete(member);
    }
    for (const key of streamSegments.keys()) if (!streamKeys.has(key)) streamSegments.delete(key);
  }
  function stop(stopReason = 'user') {
    if (!recording.value) return;
    generation++;
    recording.value = false;
    endedAt = new Date().toISOString();
    endSettings = readSettings();
    reason.value = stopReason;
    updateTimer();
    return checkpoint(true);
  }
  async function poll() {
    if (disposed) return;
    if (recording.value && !automaticRecording && performance.now() - startedMonotonicAt >= MAX_DURATION_MS) stop('limit');
    const room = options.room();
    if (polling || (!room && !(recording.value && automaticRecording && window.lycanDesktop))
        || (!recording.value && (!viewing || document.hidden))) return;
    polling = true;
    const attempt = generation;
    const requestedSettings = readSettings();
    try {
      const participants = room ? options.participants() : [];
      const currentExchange = exchange;
      const voice = room && recording.value && options.voice ? sampleVoice(room, participants) : undefined;
      const snapshot = await sampler.collect(room, participants);
      if (disposed || attempt !== generation || room !== options.room()) return;
      latest.value = snapshot;
      if (recording.value) {
        const monotonicNow = performance.now();
        const currentSampleIndex = sampleSequence++;
        const exported = diagnosticReportSample(snapshot, aliases, voice);
        if (voice && currentExchange && currentExchange === exchange && !options.administrator?.()) {
          const sources = new Map(participants.map(p => [aliases.get(p.identity), p.sid]));
          currentExchange.sample(voice.flatMap(item => {
            const source = sources.get(item.member);
            if (!source) return [];
            const relay = exported.audio.find(a => a.member === item.member && a.source === 'microphone'
              && a.direction === '接收')?.quality;
            return [{ source, state: item.state, route: item.route, received: item.p2p?.interval?.received ?? null,
              lost: item.p2p?.interval?.lost ?? null, packetAgeMs: item.p2p?.packetAgeMs ?? null,
              jitterMs: item.p2p?.jitterMs ?? null, concealedMs: item.p2p?.interval?.concealedMs ?? null,
              relayReceived: relay?.receivedPackets ?? null, relayLost: relay?.lostPackets ?? null }];
          }));
        }
        // 在采样期间切换时，该区间跨越两种播放策略，下一轮重新建立接收基线。
        const latencyChanged = requestedSettings.lowLatency !== options.settings().lowLatency
          || (samples.length > 0 && samples.at(-1)?.requestedSettings.lowLatency !== requestedSettings.lowLatency);
        if (latencyChanged) {
          for (const audio of exported.audio) if (audio.direction === '接收') audio.quality = null;
        }
        const reportStreams = exported.streams.map((stream, index) => {
          const observed = snapshot.streams[index];
          const streamKey = `${stream.member}:${stream.direction}`;
          // 同为自定义模式时，尺寸、帧率或码率变化也必须划分统计区间。
          const quality = stream.direction === '发送'
            ? `${requestedSettings.quality}:${requestedSettings.bitrateMode}:${JSON.stringify(requestedSettings.preset)}` : '';
          const sourceDimensions = stream.direction === '发送' && exported.nativeVideoSessionMatched
            && snapshot.native?.frameWidth && snapshot.native.frameHeight
            ? `${snapshot.native.frameWidth}×${snapshot.native.frameHeight}` : '';
          const encodedDimensions = stream.layers.map(layer => `${reportLayerKey(layer)}:${layer.size}`).sort().join(',');
          const dimensions = [observed.target?.resolution ?? '', sourceDimensions, encodedDimensions].join('|');
          const previousSegment = streamSegments.get(streamKey);
          const renderConfiguration = stream.direction === '发送' && exported.nativeVideoSessionMatched
            ? snapshot.native?.obsRender?.configuration ?? null : null;
          const previousStream = samples.at(-1)?.streams.find((item) =>
            item.member === stream.member && item.direction === stream.direction);
          const countersReset = previousStream !== undefined && [
            [stream.sourceFrames, previousStream.sourceFrames], [stream.playbackFrames, previousStream.playbackFrames],
            [stream.playbackDrops, previousStream.playbackDrops],
            [stream.nativeInput?.receivedFrames ?? null, previousStream.nativeInput?.receivedFrames ?? null],
            [stream.nativeInput?.submittedFrames ?? null, previousStream.nativeInput?.submittedFrames ?? null],
            [stream.nativeInput?.backpressureDroppedFrames ?? null,
              previousStream.nativeInput?.backpressureDroppedFrames ?? null],
            ...(stream.direction === '发送' && exported.nativeVideoSessionMatched ? [
              [exported.native?.framesReceived ?? null, samples.at(-1)?.native?.framesReceived ?? null],
              [exported.native?.framesProcessed ?? null, samples.at(-1)?.native?.framesProcessed ?? null],
            ] : []),
            ...stream.layers.flatMap((layer) => {
              const prior = previousStream.layers.find((item) => reportLayerKey(item) === reportLayerKey(layer));
              return [[layer.frameCount, prior?.frameCount], [layer.framesReceived, prior?.framesReceived],
                [layer.jitterBufferEmittedCount, prior?.jitterBufferEmittedCount], [layer.keyFrames, prior?.keyFrames],
                [layer.nackCount, prior?.nackCount], [layer.pliCount, prior?.pliCount],
                [layer.retransmittedPacketsReceived, prior?.retransmittedPacketsReceived]];
            }),
          ].some(([current, prior]) => typeof current === 'number' && typeof prior === 'number' && current < prior);
          let segmentReason = previousSegment ? 'continuation' : 'initial';
          if (previousSegment) {
            if (currentSampleIndex - previousSegment.lastSampleIndex > 1) segmentReason = 'sampling-gap';
            else if (previousSegment.sessionKey !== observed.sessionKey) segmentReason = 'source-change';
            else if (stream.direction === '接收' && latencyChanged) segmentReason = 'latency-mode-change';
            else if (previousSegment.viewingRevision !== (observed.viewing?.revision ?? null)) segmentReason = 'viewing-change';
            else if (previousSegment.quality !== quality) segmentReason = 'quality-change';
            else if (previousSegment.dimensions !== dimensions) segmentReason = 'dimensions-change';
            else if (previousSegment.renderConfiguration !== null && renderConfiguration !== null
                && previousSegment.renderConfiguration !== renderConfiguration) segmentReason = 'render-configuration-change';
            else if (countersReset) segmentReason = 'counter-reset';
          }
          const startsNewSegment = !previousSegment || segmentReason !== 'continuation';
          const segment = startsNewSegment
            ? { sessionKey: observed.sessionKey, quality, dimensions, renderConfiguration, viewingRevision: observed.viewing?.revision ?? null,
              segmentId: `segment-${nextSegmentNumber++}`, lastSampleIndex: currentSampleIndex }
            : previousSegment;
          // 初次缺失的配置可在后续补齐；短暂未知不能抹掉已确认的分段基线。
          segment.renderConfiguration = renderConfiguration ?? segment.renderConfiguration;
          segment.lastSampleIndex = currentSampleIndex;
          streamSegments.set(streamKey, segment);
          if (startsNewSegment) {
            // 首样本建立本段基线；跨边界的差分不能归给新来源或新画质。
            stream.sourceFps = null; stream.sourceIntervalMs = null;
            stream.playbackFps = null; stream.playbackIntervalMs = null;
            stream.nativeInputInterval = null;
            stream.frameTiming = null;
            stream.layers = stream.layers.map(resetLayerInterval);
            if (stream.direction === '发送') { exported.nativeInterval = null; exported.obsRenderInterval = null; }
          }
          return { ...stream, segmentId: segment.segmentId, segmentReason };
        });
        const sample: DiagnosticSample = { ...exported, streams: reportStreams, requestedSettings,
          ...(roomVoice.length > 0 && { roomVoice: roomVoice.slice() }),
          elapsedMs: Math.round(monotonicNow - startedMonotonicAt),
          actualIntervalMs: lastSampleMonotonicAt === null ? null : Math.round(monotonicNow - lastSampleMonotonicAt) };
        lastSampleMonotonicAt = monotonicNow;
        const size = new TextEncoder().encode(JSON.stringify(sample)).byteLength;
        if (size > MAX_SAMPLE_BYTES && automaticRecording) {
          error.value = '本次统计过大，已略过；此前记录仍可导出。';
          return;
        }
        if (!automaticRecording && sampleBytes + size > MAX_SAMPLE_BYTES) { stop('limit'); return; }
        sampleBytes += size;
        samples.push(sample); sampleSizes.push(size);
        roomVoice.length = 0;
        rememberMembers(participants);
        if (automaticRecording) trimAutomaticSamples(sample.elapsedMs);
        sampleCount.value = samples.length;
        if (!automaticRecording && samples.length >= MAX_SAMPLES) stop('limit');
        void checkpoint(hasScreenActivity(samples.at(-2)) && !hasScreenActivity(sample));
      }
    } catch { if (!disposed && attempt === generation) error.value = '媒体统计暂时无法读取，记录中可能存在缺口。'; }
    finally { polling = false; }
  }
  function setViewing(enabled: boolean) {
    viewing = enabled;
    updateTimer();
    if (enabled) void poll();
  }
  function start(automatic = false) {
    if (disposed || recording.value || saving.value) return;
    if (!automatic && !options.room()) { error.value = '请先加入语音，再开始记录。'; return; }
    if (!automatic && polling) { error.value = '统计仍在读取，请稍后再开始。'; return; }
    generation++;
    sampler = createMediaDiagnosticsSampler();
    // 自动开关恢复时保留此前记录；手动开始仍明确替换上次记录。
    previousVoice.clear();
    if (!automatic || !startedAt) {
      resetVoice();
      lastRoomDisconnect = null;
      problemMarkers.value = [];
      aliases.clear(); membersByAlias.clear(); samples = []; sampleCount.value = 0; nextSegmentNumber = 1;
      sampleBytes = 0; sampleSizes = []; sampleSequence = 0; discardedSamples.value = 0;
      savedSizeBytes.value = null;
      startSettings = readSettings(); startedAt = new Date().toISOString(); startedMonotonicAt = performance.now();
      lastCheckpointAt = -Infinity;
    }
    automaticRecording = automatic;
    streamSegments.clear(); endSettings = null; endedAt = null; lastSampleMonotonicAt = null;
    reason.value = ''; error.value = ''; recording.value = true;
    updateTimer();
    void poll();
  }

  function setAutomatic(enabled: boolean) {
    if (disposed || saving.value) return;
    automaticEnabled.value = enabled;
    if (enabled) {
      if (recording.value) automaticRecording = true;
      else start(true);
    } else {
      automaticUpload?.clearFailure();
      stop('automaticDisabled');
    }
    try { localStorage.setItem(AUTOMATIC_DIAGNOSTICS_KEY, String(enabled)); }
    catch { error.value = '本次自动诊断选择已生效，但无法保存；下次启动请检查开关。'; }
  }

  function markProblem(category: string) {
    if (disposed || !recording.value || !['no-audio', 'audio-breakup', 'video-stutter', 'other'].includes(category)) return;
    const time = new Date().toISOString();
    problemMarkers.value = [...problemMarkers.value.filter(marker => Date.parse(time) - Date.parse(marker.time) <= MAX_DURATION_MS),
      { time, category, recording: true }].slice(-100);
    void checkpoint(true);
  }

  function recordRoomDisconnect(reason?: DisconnectReason) {
    if (!recording.value || disposed) return;
    lastRoomDisconnect = { time: new Date().toISOString(), reason: reason === undefined ? 'UNKNOWN_REASON'
      : DisconnectReason[reason] ?? 'UNKNOWN_REASON' };
  }

  function createReport(notes: string) {
    const exportedSamples = samples.slice();
    if (discardedSamples.value && exportedSamples.length) {
      // 保留窗口外的基线不可冒充窗口内区间；导出副本不影响继续采样。
      const first = exportedSamples[0];
      exportedSamples[0] = { ...first, actualIntervalMs: null, nativeInterval: null, obsRenderInterval: null,
        voice: first.voice?.map(item => ({ ...item, p2p: item.p2p && { ...item.p2p, interval: null } })),
        audio: first.audio.map(audio => ({ ...audio, quality: null,
          uplink: audio.uplink && { ...audio.uplink, intervalMs: null, sentPackets: null, packetSendDelayMs: null } })),
        streams: first.streams.map((stream) => ({ ...stream, segmentReason: 'retained-window',
          sourceFps: null, sourceIntervalMs: null, playbackFps: null, playbackIntervalMs: null, nativeInputInterval: null,
          frameTiming: null, layers: stream.layers.map(resetLayerInterval) })) };
      for (let index = 0; index < exportedSamples.length; index++) {
        exportedSamples[index] = { ...exportedSamples[index], elapsedMs: exportedSamples[index].elapsedMs - first.elapsedMs };
      }
    }
    const reportStart = discardedSamples.value && exportedSamples.length ? exportedSamples[0].time : startedAt ?? new Date().toISOString();
    const reportEnd = endedAt ?? new Date().toISOString();
    const report = { kind: 'lycansync-diagnostics', schemaVersion: 15,
      ...(options.voice && { voiceEvents: voiceEvents.slice(), discardedVoiceEvents,
        ...(options.administrator?.() && { pendingRoomVoice: roomVoice.slice(), droppedRoomVoice }),
        voiceScope: 'local receive only; sample.voice.route = selected route; sample.audio = LiveKit; p2p counters include recovery probes; packetAgeMs = time since last observed packet count increase, not audible gap; same-route events are connection state changes; null = unknown' }),
      startedAt: reportStart, endedAt: reportEnd,
      lastRoomDisconnect: lastRoomDisconnect && lastRoomDisconnect.time >= reportStart
        && Date.parse(reportEnd) - Date.parse(lastRoomDisconnect.time) <= MAX_DURATION_MS ? lastRoomDisconnect : null,
      stopReason: recording.value ? (automaticRecording ? 'automaticSnapshot' : 'manualSnapshot') : reason.value || 'automaticEvents',
      recordingMode: automaticRecording ? 'automatic' : 'manual',
      retention: { maxSamples: MAX_SAMPLES, maxDurationMs: MAX_DURATION_MS, maxSampleBytes: MAX_SAMPLE_BYTES,
        discardedSamples: discardedSamples.value },
      sampleIntervalMs: SAMPLE_INTERVAL_MS, notes: notes.slice(0, 2000),
      problemMarkers: problemMarkers.value.filter(marker => !discardedSamples.value || !exportedSamples.length
        || Date.parse(marker.time) >= Date.parse(exportedSamples[0].time)),
      startSettings: discardedSamples.value && exportedSamples.length ? exportedSamples[0].requestedSettings : startSettings,
      endSettings: recording.value ? readSettings() : endSettings, samples: exportedSamples,
      summary: { segments: summarizeSegments(exportedSamples, packageInfo.version, Boolean(window.lycanDesktop)), limitations: [
        '各阶段统计窗口来源不同，不能直接相减计算全链路丢帧率。FPS 仅描述视频链路，不代表游戏 FPS 或每帧画面内容均不同。',
        '摘要按单个轨道和画质分段计算；首样本仅建立基线，缺失值和等待统计不计为零。',
        '明确暂停及恢复边界区间不计入摘要帧率和页面背压比例；正常运行时的零帧仍计入，原始样本保留暂停区间。',
      ] },
      runtime: { clientVersion: packageInfo.version, desktop: Boolean(window.lycanDesktop),
        microphonePipeline: window.lycanDesktop ? 'OBS WASAPI + Sonora' : 'Chromium + browser processor' },
      measurements: {
        audio: { receiveScope: 'local-receiver-from-SFU', firstOrResetInterval: null,
          uplink: 'microphone-to-SFU; sentPackets over intervalMs; latest RTCP loss percent and age in ms; missing fields are unknown',
          uplinkReportedLostPackets: 'cumulative RTCP count for the current outbound stream; late arrivals may reduce it',
          concealment: 'synthesized-samples-not-a-perceptual-quality-score', jitterBuffer: 'interval-delay-per-emitted-sample-not-end-to-end',
          microphone: 'native-48k-mono-blocks-since-last-query; RMS-and-peak-linear; limitedSamples-final-limiter-attenuation; fullScaleSamples-input-at-or-above-one-not-proof-of-hardware-clipping',
          workletUnderrun: 'per-session-count-total-ms-and-longest-ms-through-last-ack; empty-queue-silence-after-first-block-while-gate-open',
          includesAudioContent: false },
        fps: 'counter-delta-divided-by-monotonic-elapsed-time; first-or-reset-sample-is-null',
        process: { scope: 'electron-and-owned-native-processes', memoryUnit: 'MiB',
          memoryMb: 'electron-only-sum-working-set', nativeMemory: 'GetProcessMemoryInfo; private-commit-not-resident',
          sharedPagesMayBeCountedMoreThanOnce: true, includesGpuMemory: false, includesNativeCpu: true,
          cpuPercent: 'legacy-electron-only', clientCpuCorePercent: 'sum-cumulative-cpu-seconds-delta; one-logical-core=100%',
          clientCpuMachinePercent: 'clientCpuCorePercent/logicalProcessors; null-if-any-active-process-unavailable',
          io: 'owned-native-process-transfer-bytes; includes-files-network-and-pipes; not-physical-disk-throughput',
          excludesOtherClientsAndServer: true },
        native: { scope: 'current-or-last-capture-snapshot', stateDeterminesWhetherCaptureIsRunning: true },
        nativeInterval: { scope: 'running-helper-samples', counters: ['framesReceived', 'framesProcessed'],
          averageGpuCopyMs: 'successful-bridge-frames-copy-through-gpu-fence',
          averageTextureTransferMs: 'electron-import-through-transfer-acknowledgement' },
        obsRender: { scope: 'running-configuration-only', warmupMs: 2000,
          intervalFps: '(delta-totalFrames-minus-delta-laggedFrames)/native-monotonic-seconds',
          averages: 'OBS approximately-one-second-rolling-render-loop; not-source-or-encoder-latency' },
        nativeInput: { scope: 'current-track-session', firstFrameMs: 'start-request-to-first-real-frame-submitted',
          completedWrites: 'real-frame-writes-resolved-not-network-delivered',
          averagePendingMs: 'pending-time-per-submitted-frame-including-immediate-frames',
          averageWriteMs: 'generator-write-time-per-completed-write' },
        frameTiming: { receiveToDisplayMs: 'last-packet-to-expected-display-per-received-frame-callback',
          estimatedCaptureToDisplayMs: 'browser-estimated-capture-to-expected-display-per-callback-with-capture-time' },
        layerActive: 'outbound-rtp-active-or-matching-sender-encoding',
        layerRid: 'browser-reported-outbound-simulcast-rid; layer-number-is-display-order',
        encoderCompression: { averageEncodeQp: 'delta-qpSum/delta-framesEncoded-for-the-same-outbound-layer-and-codec',
          targetEncodeKbps: 'outbound-encoder-target-bitrate-not-measured-throughput' },
        videoRecovery: 'per-layer cumulative counters; keyFrames encoded for outbound, decoded for inbound; NACK/PLI sent by receiver or received by sender; retransmittedPacketsReceived inbound only',
        shareReference: '96-bit-hash-of-ephemeral-screen-video-publication; matches-sender-and-receivers-of-that-publication',
        microphoneReference: '96-bit-hash-of-ephemeral-microphone-publication; matches-sender-and-receivers-of-that-publication',
        remoteParticipantCount: 'room-members-not-viewers',
        network: { roundTripMs: 'new-rtcp-receiver-report-client-to-sfu-not-end-to-end',
          playoutPreference: 'receiver-readback-ms-or-auto; null-if-unavailable; zero-is-a-request-not-measured-delay',
          transportRoundTripMs: 'selected-ice-candidate-pair-currentRoundTripTime-new-responsesReceived-client-to-sfu-not-end-to-end',
          iceProtocol: 'selected-ice-pair-remote-candidate-protocol',
          receiverReportedLossPercent: 'new-rtcp-report-fractionLost-not-local-sample-interval',
          receiverReportedLostPackets: 'signed-cumulative-lost-packets-from-new-sfu-rtcp-receiver-report',
          discardedPackets: 'browser audio jitter-buffer counter delta; can rise with RED during clean playback',
          receiveLossPercent: 'interval-lost-divided-by-received-plus-lost; reset-or-late-recovery-is-null',
          jitterBufferMs: 'interval-buffer-delay-per-emitted-video-frame-or-audio-sample-not-end-to-end',
          jitterBufferMinimumMs: 'network-minimum-per-emitted-video-frame-or-audio-sample',
          jitterBufferTargetMs: 'browser-target-per-emitted-video-frame-or-audio-sample',
          packetSendDelayMs: 'packetizer-to-local-socket-per-sent-packet',
          feedbackAgeMs: 'local-stats-timestamp-minus-last-receiver-report-timestamp' },
        powerEfficientEncoder: 'browser-reported-hint-not-proof-of-hardware-encoding',
      },
      limitations: ['null表示未取得；轨道目标不等于实测；统计不包含真实屏幕到屏幕延迟或GPU利用率',
        '帧时序使用浏览器估计的采集和预计显示时间，可能受转发和时钟映射影响；接收至显示与缓冲、解码等阶段重叠，不能相加',
        'audio 记录本机与 SFU 的一段，voice 单独记录直连接收和回退探测。切换时刻不代表扬声器恢复时间。RTT 不能除以二冒充端到端延迟。',
        '节能编码标志是浏览器提供的线索，不单独证明硬件编码；旧接收报告保留年龄，不重复计为新反馈',
        '仅记录本客户端及其原生子进程，不含其他客户端、压测端和服务器；clientCpuMachinePercent是按逻辑处理器数归一的合计，缺少任一运行进程数据时为null。旧cpuPercent与memoryMb仍仅含Electron。工作集可能重复计算共享页，私有提交不等于驻留RAM；不含显存',
        '原生I/O计数包含文件、网络和管道，不等于磁盘写入量；录制与回放事件耗时不等于文件内容时长，文件完整性和实际帧率仍需单独验证',
        '后台采样可能被系统节流；各采样窗口不同，不能直接相减计算丢帧率；自动记录滚动保留最近30分钟且不超过900份/6MiB，手动记录达到上限停止；最多32名成员',
        '远端人数不等于观看人数；编码层启用不等于实际发送，无观看者且无有效码率时不能只凭bandwidth标签判断网络故障',
        'helper版本与采集后端以各样本为准；停止后原生统计可保留最后快照，以state判断是否仍在采集',
        '页面背压与原生限帧丢弃分别计数，写入完成不代表远端收到',
        window.lycanDesktop
          ? '详细采样按约15秒间隔保存在安装目录；画面结束后固定保留最近画面使用报告，后续空闲不覆盖；正常关闭补存，异常退出可能丢失最后一个保存间隔'
          : '记录仅保留在当前登录页面内存；退出或关闭应用前请主动导出'] };
    return report;
  }

  function hasScreenActivity(sample: DiagnosticSample | undefined) {
    return sample !== undefined && (sample.native?.state === 'running' || sample.streams.some(stream =>
      stream.direction !== '接收' || stream.subscription.enabled !== false || stream.viewing?.visibleViews !== 0));
  }
  function hasUsage(sample: DiagnosticSample) {
    return sample.native?.state === 'running' || sample.roomState !== null && sample.roomState !== 'disconnected'
      || sample.streams.length > 0 || sample.audio.length > 0 || sample.failures.length > 0;
  }

  async function refreshSavedReport() {
    const bridge = window.lycanDesktop;
    if (closing || !bridge?.getSavedDiagnosticReport) return;
    const attempt = savedReportGeneration;
    try {
      const value = await bridge.getSavedDiagnosticReport();
      if (!disposed && attempt === savedReportGeneration) savedReport.value = value;
    } catch {
      if (!disposed && attempt === savedReportGeneration) persistenceError.value = '无法读取已保存报告，可关闭自动记录后清除详细报告再重试。';
    }
  }

  function hasCheckpointContent(force: boolean) {
    const latestSample = samples.at(-1);
    return startedAt !== null && (problemMarkers.value.length > 0
      || (force ? samples.some(hasUsage) : latestSample !== undefined && hasUsage(latestSample)));
  }

  async function writeCheckpoint(bridge: NonNullable<typeof window.lycanDesktop>, force: boolean) {
    lastCheckpointAt = performance.now();
    try {
      const bytes = await bridge.saveDiagnosticSnapshot(await serializeDiagnosticReport({ ...createReport(''), ...memberDetails() }));
      if (disposed || bytes === null) return;
      savedSizeBytes.value = bytes;
      persistenceError.value = '';
      if (force || !savedReportRefreshedAfterCheckpoint) {
        await refreshSavedReport(); savedReportRefreshedAfterCheckpoint = true;
      }
    } catch { if (!disposed) persistenceError.value = '详细报告自动保存失败，当前内存记录仍可导出；请检查安装目录空间和写入权限。'; }
  }

  async function checkpoint(force = false): Promise<void> {
    const bridge = window.lycanDesktop;
    if (clearingSaved || !bridge?.saveDiagnosticSnapshot || !hasCheckpointContent(force)) return;
    if (checkpointPromise) {
      if (!force) return;
      checkpointRequested = true;
      return checkpointPromise;
    }
    if (!force && performance.now() - lastCheckpointAt < CHECKPOINT_INTERVAL_MS) return;
    checkpointPromise = (async () => {
      try {
        do {
          // 本次写入取走已有请求，期间的新标记再触发下一份快照。
          checkpointRequested = false;
          await writeCheckpoint(bridge, force);
          force = true;
        } while (checkpointRequested && hasCheckpointContent(true));
      } finally { checkpointPromise = null; }
    })();
    return checkpointPromise;
  }

  // 退出仍要写完诊断快照，此时主进程已停止提供报告列表。
  function beginClose() {
    automaticUpload?.beginClose();
    closing = true;
    savedReportGeneration++;
  }
  async function flush() {
    await Promise.all([
      recording.value ? stop('closed') : checkpoint(true),
      automaticUpload?.flushOnClose(),
    ]);
  }

  async function clearSaved() {
    const bridge = window.lycanDesktop;
    if (!bridge || disposed || saving.value || recording.value) return;
    clearingSaved = true; saving.value = true; error.value = '';
    generation++;
    savedReportGeneration++;
    try {
      await checkpointPromise;
      if (disposed) return;
      await bridge.clearSavedDiagnosticReports();
      if (disposed) return;
      automaticUpload?.clearFailure();
      resetVoice();
      aliases.clear(); membersByAlias.clear(); streamSegments.clear(); samples = []; sampleSizes = []; sampleBytes = 0;
      lastRoomDisconnect = null;
      problemMarkers.value = [];
      sampleSequence = 0; nextSegmentNumber = 1; sampleCount.value = 0; discardedSamples.value = 0;
      startedAt = null; endedAt = null; startSettings = null; endSettings = null; lastSampleMonotonicAt = null;
      savedReport.value = null; persistenceError.value = ''; reason.value = ''; notes.value = '';
      savedSizeBytes.value = null;
      latest.value = null;
      savedReportRefreshedAfterCheckpoint = false;
      lastCheckpointAt = -Infinity;
      sampler = createMediaDiagnosticsSampler();
    } catch { if (!disposed) error.value = '无法清除详细报告，请检查安装目录写入权限后重试。'; }
    finally { clearingSaved = false; saving.value = false; }
  }

  const uploadLifetime = new AbortController();
  async function sendCompressedReport(body: Blob, signal: AbortSignal) {
    if (body.size > 8 * 1024 * 1024) throw new Error('日志压缩后超过 8 MiB，无法上传。');
    const response = await authenticatedFetch('/api/diagnostics/reports', { method: 'POST', headers: { 'Content-Type': 'application/gzip' },
      body, signal: AbortSignal.any([signal, AbortSignal.timeout(30 * 60_000)]) });
    if (!response.ok) throw await readApiError(response);
  }

  async function deliver(notes: string, destination: 'export' | 'owner') {
    if (disposed || saving.value || (!startedAt && !window.lycanDesktop)) return;
    saving.value = true; error.value = '';
    exportStatus.value = '';
    try {
      const report = createReport(notes);
      const ownerReport = destination === 'owner' ? { ...report, ...memberDetails() } : report;
      const text = await serializeDiagnosticReport(window.lycanDesktop ? ownerReport : report);
      if (disposed) return;
      if (!window.lycanDesktop) {
        const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
        const link = document.createElement('a'); link.href = url; link.download = 'LycanSync-diagnostics.json';
        link.click();
        exportStatus.value = '报告已交给浏览器下载。';
        setTimeout(() => URL.revokeObjectURL(url), 0);
      }
      if (destination === 'owner') {
        let body: Blob;
        if (window.lycanDesktop) {
          const result = await window.lycanDesktop.prepareDiagnosticUpload(text);
          if (disposed) return;
          if (!('gzip' in result)) throw new Error('无法读取本机诊断报告。');
          body = new Blob([result.gzip], { type: 'application/gzip' });
          exportStatus.value = result.filePath ? `本机副本：${result.filePath}` : '本机副本未能保存，请检查日志目录和磁盘空间。';
        } else {
          const upload = await serializeDiagnosticReport(ownerReport);
          body = await new Response(new Blob([upload]).stream().pipeThrough(new CompressionStream('gzip'))).blob();
        }
        if (disposed) return;
        await sendCompressedReport(body, uploadLifetime.signal);
        if (!disposed) exportStatus.value = `日志已上传给服主。 ${exportStatus.value}`;
      } else if (window.lycanDesktop) {
        const result = await window.lycanDesktop.exportDiagnosticReport(text);
        if (result.saved && !disposed) {
          const skipped = result.unavailableCount ? `（${result.unavailableCount} 份历史报告无法读取）` : '';
          exportStatus.value = `已导出至 ${result.filePath}${skipped}`;
        }
      }
    } catch (cause) {
      if (!disposed) error.value = destination === 'export' ? '无法导出诊断报告，请检查保存位置后重试。'
        : cause instanceof Error && cause.name !== 'TypeError' ? cause.message : '无法上传日志，请检查连接后重试。';
    }
    finally { saving.value = false; }
  }
  watch(options.room, (_room, previousRoom) => {
    previousVoice.clear();
    if (previousRoom && !_room) automaticUpload?.afterLeave();
    else if (previousRoom) automaticUpload?.retain();
    if (!automaticEnabled.value) stop('roomChanged');
    else void checkpoint(true);
    generation++; latest.value = null; sampler = createMediaDiagnosticsSampler(); streamSegments.clear();
    if (automaticEnabled.value) void poll();
  }, { flush: 'sync' });
  try {
    const stored = localStorage.getItem(AUTOMATIC_DIAGNOSTICS_KEY);
    if (stored !== null && stored !== 'true' && stored !== 'false') throw new Error('invalidAutomaticDiagnosticsPreference');
    automaticEnabled.value = stored === null ? options.automaticDefault ?? Boolean(window.lycanDesktop) : stored === 'true';
  } catch { error.value = '无法读取自动诊断设置，已暂停自动记录；可手动开启。'; }
  const save = (notes: string) => deliver(notes, 'export');
  const upload = (description = '') => deliver(description, 'owner');
  onScopeDispose(() => uploadLifetime.abort());
  if (automaticEnabled.value) start(true);
  void refreshSavedReport();
  onScopeDispose(() => { stop('closed'); disposed = true; generation++; if (timer) clearInterval(timer); });
  return { latest, recording, automaticEnabled, automaticUpload, discardedSamples, sampleCount, reason, error, saving, notes, problemMarkers, markProblem, recordRoomDisconnect, recordVoiceChange, voiceExchangeUnavailable,
    savedReport, savedSizeBytes, persistenceError, setViewing, setAutomatic, start, stop, save, upload, exportStatus, clearSaved, beginClose, flush };
}
