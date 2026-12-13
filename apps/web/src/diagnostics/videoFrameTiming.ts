// 复用观看组件已有的帧回调，只累计耗时，不保留帧、时间戳或轨道标识。
const totals = new WeakMap<HTMLVideoElement, {
  received: number; receiveToDisplayMs: number; captured: number; captureToDisplayMs: number;
}>();

export function observeFrameTiming(video: HTMLVideoElement) {
  const total = { received: 0, receiveToDisplayMs: 0, captured: 0, captureToDisplayMs: 0 };
  totals.set(video, total);
  return {
    record({ receiveTime, captureTime, expectedDisplayTime }: VideoFrameCallbackMetadata) {
      if (receiveTime === undefined || !Number.isFinite(receiveTime) || !Number.isFinite(expectedDisplayTime)
          || receiveTime > expectedDisplayTime) return;
      total.received++;
      total.receiveToDisplayMs += expectedDisplayTime - receiveTime;
      // 浏览器通过时钟映射估算远端采集时刻。缺失或次序异常时仍保留接收端样本。
      if (captureTime === undefined || !Number.isFinite(captureTime) || captureTime > receiveTime) return;
      total.captured++;
      total.captureToDisplayMs += expectedDisplayTime - captureTime;
    },
    stop() { if (totals.get(video) === total) totals.delete(video); },
  };
}

export function readFrameTiming(video: HTMLVideoElement) {
  const total = totals.get(video);
  return total && { source: total, ...total };
}

type FrameTiming = ReturnType<typeof readFrameTiming>;

export function frameTimingInterval(current: FrameTiming, last: FrameTiming) {
  if (!current || !last || current.source !== last.source) return null;
  const received = current.received - last.received;
  const captured = current.captured - last.captured;
  if (!received) return null;
  return { received, captured,
    receiveToDisplayMs: Math.round((current.receiveToDisplayMs - last.receiveToDisplayMs) * 10 / received) / 10,
    estimatedCaptureToDisplayMs: captured ? Math.round((current.captureToDisplayMs - last.captureToDisplayMs) * 10 / captured) / 10 : null };
}
