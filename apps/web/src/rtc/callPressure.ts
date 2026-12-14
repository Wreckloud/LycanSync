import { audioCounters, readAudioQuality, readMicrophoneUplink } from '../diagnostics/audioQuality';

const ELEVATED_RTT_MS = 15;
const HIGH_RTT_MS = 45;

// 沿用房间主连接两秒一次的统计。别人的延迟广播不能决定本机文件速度。
export function createCallPressureSampler() {
  let route: string | null = null;
  let baseline = Infinity;
  let elevated = 0;
  let previous = new Map<string, ReturnType<typeof audioCounters>>();

  return (report: RTCStatsReport, pairId: string | null, rtt: number | null) => {
    if (pairId !== route) {
      route = pairId;
      baseline = Infinity;
      elevated = 0;
      previous.clear();
    }
    const current = new Map<string, ReturnType<typeof audioCounters>>();
    let impaired = false;
    for (const stat of report.values()) {
      if (stat.isRemote || (stat.type !== 'inbound-rtp' && stat.type !== 'outbound-rtp')) continue;
      const counters = audioCounters(stat);
      const last = previous.get(stat.id);
      current.set(stat.id, counters);
      if (stat.type === 'outbound-rtp') {
        const feedback = readMicrophoneUplink(report, stat, last);
        if ((feedback.sentPackets ?? 0) >= 10 && (feedback.feedbackAgeMs ?? Infinity) < (feedback.intervalMs ?? 0)
            && (feedback.receiverReportedLossPercent ?? 0) >= 2) impaired = true;
        continue;
      }
      const quality = readAudioQuality(counters, last);
      // 极短的静音窗口可能只有几个包，不凭单个丢包触发最低速。
      if (((quality.lostPackets ?? 0) >= 2 && (quality.lossPercent ?? 0) >= 2)
          || ((quality.concealmentPercent ?? 0) >= 2 && (quality.concealedSamples ?? 0) >= 480)) impaired = true;
    }
    previous = current;
    if (impaired) return 'poor';
    if (rtt === null) return 'hold';
    baseline = Math.min(baseline, rtt);
    const increase = rtt - baseline;
    elevated = increase >= ELEVATED_RTT_MS ? elevated + 1 : 0;
    if (increase >= HIGH_RTT_MS) return 'poor';
    if (elevated >= 2) return 'busy';
    return elevated ? 'hold' : 'good';
  };
}
