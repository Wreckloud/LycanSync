const { readFileSync } = require('node:fs');
const { parseArgs } = require('node:util');

const missing = '缺失';
const number = value => typeof value === 'number' && Number.isFinite(value);
const count = value => number(value) && value >= 0 ? value : missing;
const percent = value => number(value) && value >= 0 ? `${value.toFixed(1)}%` : missing;
const instant = value => typeof value === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN;
const readJson = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
const chinaTime = at => new Date(at + 8 * 3600_000).toISOString().slice(0, -1).replace('T', ' ');

const segmentReasons = new Map([
  ['retained-window', '保留窗口起点'],
  ['initial', '首样本'], ['sampling-gap', '采样缺口'], ['source-change', '换源或换轨'],
  ['latency-mode-change', '低延迟设置变化'], ['viewing-change', '观看需求变化'],
  ['quality-change', '画质变化'], ['dimensions-change', '尺寸变化'],
  ['render-configuration-change', '渲染配置变化'], ['counter-reset', '计数器重置'],
]);
const qualityNames = new Map([['high', '高'], ['medium', '中'], ['low', '低']]);

function videoRows(sample, previous, source, at) {
  const rows = [];
  for (const stream of sample.streams ?? []) {
    const sending = stream.direction === '发送';
    if (!sending && stream.direction !== '接收') continue;
    const ref = typeof stream.shareReference === 'string' && /^[0-9a-f]{24}$/.test(stream.shareReference)
      ? stream.shareReference : '共享引用缺失';
    const segment = typeof stream.segmentId === 'string' && /^segment-\d+$/.test(stream.segmentId) ? stream.segmentId : null;
    const base = { at, source, video: true, subject: `视频${stream.direction} · ${ref} · ${segment ?? '分段缺失'}` };
    const reason = segmentReasons.get(stream.segmentReason);
    const details = [];
    const timing = (name, ms) => {
      if (!reason && number(ms) && ms >= 0) details.push(`${name} ${ms} ms`);
    };
    if (reason) details.push(`${reason}，建立基线`);
    if (sample.pageVisible === false) details.push('主页面在后台');
    if (sample.failures?.length) details.push('本次采样有统计缺失');
    if (stream.subscription?.muted === true) details.push('轨道暂停');
    const rate = (name, fps, ms) => details.push(`${name} ${!reason && number(ms) && ms > 0 && number(fps) && fps >= 0
      ? `${fps} fps（${ms} ms）` : missing}`);
    if (sending) {
      // 原生统计属于整台客户端，仅在报告确认与这次共享匹配时关联。
      const native = sample.nativeVideoSessionMatched === true ? sample.nativeInterval : null;
      if (sample.nativeVideoSessionMatched === true && sample.native?.captureSuspended === true) details.push('采集暂停');
      rate('采集', native?.receivedFps, native?.elapsedMs);
      rate('纹理交付', native?.processedFps, native?.elapsedMs);
      rate('提交', stream.nativeInputInterval?.submittedFps, stream.nativeInputInterval?.elapsedMs);
      rate('轨道输入', stream.sourceFps, stream.sourceIntervalMs);
      timing('平均待写', stream.nativeInputInterval?.averagePendingMs);
      timing('平均写入', stream.nativeInputInterval?.averageWriteMs);
      if (!reason && number(stream.nativeInputInterval?.backpressureDroppedFrames)) {
        details.push(`写入积压丢帧 ${count(stream.nativeInputInterval.backpressureDroppedFrames)}`);
      }
    } else {
      if (stream.subscription?.subscribed === false) details.push('未订阅');
      if (stream.subscription?.enabled === false) details.push('已暂停接收');
      const view = stream.viewing;
      if (view) {
        details.push(`可见 ${count(view.visibleViews)}，窗口隐藏 ${count(view.hiddenWindowViews)}，屏外 ${count(view.offscreenViews)}`);
        if (number(view.networkPausedViews) && view.networkPausedViews > 0) details.push(`弱网暂停 ${view.networkPausedViews} 处预览`);
        if (qualityNames.has(view.networkQualityLimit)) details.push(`弱网限层 ${qualityNames.get(view.networkQualityLimit)}`);
        if (qualityNames.has(view.requestedQuality)) details.push(`请求层 ${qualityNames.get(view.requestedQuality)}`);
      } else details.push('可见性缺失');
      rate('呈现', stream.playbackFps, stream.playbackIntervalMs);
      const frame = stream.frameTiming;
      if (number(frame?.received) && frame.received > 0) timing(`接收到预计显示（${frame.received} 帧均值）`, frame.receiveToDisplayMs);
      if (number(frame?.captured) && frame.captured > 0) timing(`估算采集到显示（${frame.captured} 帧均值）`, frame.estimatedCaptureToDisplayMs);
      if (number(view?.recoveryRefreshes)) details.push(`累计请求刷新 ${count(view.recoveryRefreshes)} 次`);
    }
    if (!stream.layers?.length) details.push('分层统计缺失');
    rows.push({ ...base, detail: details.join('；') });

    // 分段编号只在报告内有效。各层按 RID 匹配，旧报告没有 RID 时沿用报告层号。
    const prior = segment && stream.segmentReason === 'continuation' && previous?.streams?.find(item =>
      item.segmentId === segment && item.direction === stream.direction && item.shareReference === stream.shareReference);
    for (const layer of stream.layers ?? []) {
      const rid = ['q', 'h', 'f'].includes(layer.rid) ? layer.rid : null;
      const index = Number.isSafeInteger(layer.layer) && layer.layer > 0 ? layer.layer : null;
      const last = prior && prior.layers?.find(item => rid ? item.rid === rid
        : index && layer.rid == null && item.rid == null && item.layer === index);
      const span = !reason && number(layer.intervalMs) && layer.intervalMs > 0 ? layer.intervalMs : null;
      const progress = (key, unit = '帧') => span && last && number(last[key]) && last[key] >= 0 && number(layer[key]) && layer[key] >= last[key]
        ? `${layer[key] - last[key]} ${unit}` : missing;
      const size = typeof layer.size === 'string' && /^\d+×\d+$/.test(layer.size) ? layer.size : missing;
      const metrics = [sending ? `编码 ${progress('frameCount')}`
        : `收齐 ${progress('framesReceived')}，解码 ${progress('frameCount')}`];
      if (span) metrics.push(`${count(layer.fps)} fps，${count(layer.bitrateKbps)} kbps`);
      if (span && [layer.keyFrames, layer.pliCount, layer.nackCount].some(number)) {
        metrics.push(`关键帧 ${progress('keyFrames')}，请求刷新（PLI）${progress('pliCount', '次')}，重传请求（NACK）${progress('nackCount', '次')}`);
      }
      if (span && sending) {
        metrics.push(`平均编码 ${count(layer.averageEncodeMs)} ms，平均发包等待 ${count(layer.packetSendDelayMs)} ms`);
      } else if (span) {
        metrics.push(`平均缓冲 ${count(layer.jitterBufferMs)} ms，平均解码 ${count(layer.averageDecodeMs)} ms`,
          `新增冻结 ${progress('freezeCount', '次')}，${progress('totalFreezeDurationMs', 'ms')}`);
      }
      if (layer.active === false) metrics.push('该层停用');
      if (['cpu', 'bandwidth', 'other'].includes(layer.limitation)) metrics.push(`编码受限 ${layer.limitation}`);
      rows.push({ ...base, subject: `${base.subject} · 层 ${rid ?? index ?? missing} · ${size}`, span,
        route: ['udp', 'tcp'].includes(layer.iceProtocol) ? layer.iceProtocol.toUpperCase() : missing,
        detail: metrics.join('；') });
    }
  }
  return rows;
}

function clientRows(report, label, video) {
  if (!Array.isArray(report.samples)) throw new Error(`报告 ${label} 缺少 samples`);
  const rows = [];
  let previous;
  for (const sample of [...report.samples].sort((a, b) => instant(a.time) - instant(b.time))) {
    const at = instant(sample.time);
    if (!number(at)) continue;
    if (sample.roomState === 'connected' && previous?.roomState === 'connected'
        && number(sample.remoteParticipantCount) && number(previous.remoteParticipantCount)
        && sample.remoteParticipantCount !== previous.remoteParticipantCount) {
      rows.push({ at, source: label, subject: '远端成员数', span: at - instant(previous.time),
        detail: `${previous.remoteParticipantCount} → ${sample.remoteParticipantCount}（两次采样间）` });
    }
    if (video) rows.push(...videoRows(sample, previous, label, at));
    previous = sample;
    for (const track of sample.audio ?? []) {
      const direction = track.direction === '发送' ? '上行 客户端→SFU'
        : track.direction === '接收' ? '下行 SFU→客户端（按收到的轨道）' : '方向未知';
      const ref = /^[0-9a-f]{24}$/.test(track.microphoneReference) ? track.microphoneReference : null;
      const statsAt = instant(track.statsSampledAt);
      const row = { at: number(statsAt) ? statsAt : at, source: label, subject: `${direction} · ${track.source ?? '音频'} · ${ref
        ?? `${track.member ?? '未知轨道'}（报告内）`}`,
      route: ['udp', 'tcp'].includes(track.iceProtocol) ? track.iceProtocol.toUpperCase() : missing };
      if (track.direction === '接收') {
        const q = track.quality;
        row.span = q?.intervalMs;
        if (number(row.span) && row.span > 0) {
          row.rtp = `收 ${count(q.receivedPackets)} / 丢 ${count(q.lostPackets)}（${percent(q.lossPercent)}）`;
          row.audio = `${count(q.concealedSamples)} 样本（${percent(q.concealmentPercent)}）`;
        }
      } else if (track.direction === '发送') {
        const q = track.uplink;
        row.span = q?.intervalMs;
        if (number(row.span) && row.span > 0) row.rtp = `发 ${count(q.sentPackets)}`;
        if (number(q?.feedbackAgeMs) && number(q?.receiverReportedLossPercent)) {
          row.detail = `SFU RTCP 回报 ${percent(q.receiverReportedLossPercent)}，年龄 ${q.feedbackAgeMs} ms（非本窗增量）`;
        }
      }
      if (!number(statsAt)) {
        row.detail = [row.detail, '采样请求时间（轨道统计时间缺失）'].filter(Boolean).join('；');
      }
      rows.push(row);
    }
  }
  return rows;
}

function serverRows(samples) {
  const rows = [];
  let previous;
  for (const sample of [...samples].sort((a, b) => a.at - b.at)) {
    if (!number(sample.at)) throw new Error('服务器采样时间 at 必须为 Unix 毫秒');
    const span = previous ? sample.at - previous.at : null;
    const delta = (group, id, key) => {
      if (!(span > 0) || !sample[id] || sample[id] !== previous[id]) return null;
      const after = sample[group]?.[key];
      const before = previous[group]?.[key];
      return number(after) && number(before) && after >= before ? after - before : null;
    };
    const host = key => delta('host', 'hostCounterId', key);
    const udp = key => delta('udp', 'namespaceCounterId', key);
    const rate = key => number(host(key)) ? (host(key) * 8 / span / 1000).toFixed(3) : missing;
    rows.push({ at: sample.at, span, source: '服务器', subject: '主机网卡 / LiveKit 网络命名空间',
      host: `入/出 ${rate('rx_bytes')}/${rate('tx_bytes')} Mb/s；丢弃 ${count(host('rx_dropped'))}/${count(host('tx_dropped'))}；错误 ${count(host('rx_errors'))}/${count(host('tx_errors'))}`,
      udp: `InErrors ${count(udp('InErrors'))}；接收/发送缓冲 ${count(udp('RcvbufErrors'))}/${count(udp('SndbufErrors'))}；NoPorts ${count(udp('NoPorts'))}`,
      detail: previous ? undefined : '累计计数基线' });
    previous = sample;
  }
  return rows;
}

function buildTimeline({ reports, samples, events, from, to, video = false }) {
  const rows = [...reports.flatMap(({ report, label }) => clientRows(report, label, video)),
    ...serverRows(samples), ...events.map(event => ({ ...event, at: instant(event.time) }))];
  if (rows.some(row => !number(row.at))) throw new Error('事件时间必须包含 Z 或时区偏移');
  return rows.filter(row => row.at >= from && row.at <= to).sort((a, b) => a.at - b.at);
}

function render(rows) {
  const cell = value => String(value ?? missing).replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
  const table = [
    '| 时间（北京时间） | 观测端 | 方向 / 轨道 / 事件 | 窗口 | ICE | RTP 包 | 音频补偿 | 主机网卡（入/出） | LiveKit 网络 IPv4 UDP | 说明 |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...rows.map(row => [row.precision === 'second' ? chinaTime(row.at).slice(0, -4) : chinaTime(row.at), row.source, row.subject,
      row.window ?? (number(row.span) && row.span > 0 ? `${row.span / 1000}s` : missing),
      row.route, row.rtp, row.audio, row.host, row.udp, row.detail].map(cell).join(' | '))
      .map(row => `| ${row} |`),
  ];
  const videoNote = rows.some(row => row.video)
    ? '视频按采样请求时间排列。只用相同的脱敏共享引用对照两端，分段和层号仅在本报告内有效。编解码、收齐帧数和冻结取同段相邻样本增量，各阶段统计窗口不同，不能直接相减。预计显示时间来自浏览器，未测量屏幕发光或输入延迟。请求刷新后仍需检查可见窗口的呈现是否持续更新，暂停、隐藏或静止时的零帧不代表卡顿。\n\n' : '';
  return `# RTC 时间线\n\n音频窗口结束取各轨道的统计时刻，缺少时标注采样请求时间。各端保留各自时钟，跨设备对照时应核对时钟偏差。客户端沿用报告中的区间增量。RTP 丢包可能已在上游发生。ICE 为窗口末次观测。跨报告只按脱敏轨道引用匹配。服务器每对相邻样本相减，标明实际窗口；缺失、重置和未采集不记为零。UDP InErrors 包含部分缓冲错误，不能相加。\n\n${videoNote}${table.join('\n')}\n`;
}

function main() {
  const { values } = parseArgs({ options: {
    report: { type: 'string', multiple: true, default: [] },
    video: { type: 'boolean' },
    server: { type: 'string' },
    events: { type: 'string' },
    from: { type: 'string' }, to: { type: 'string' },
  } });
  const from = values.from === undefined ? -Infinity : instant(values.from);
  const to = values.to === undefined ? Infinity : instant(values.to);
  if (!(from <= to)) throw new Error('请提供带时区的 --from / --to，起点不能晚于终点');
  const reports = values.report.map(arg => {
    const separator = arg.indexOf('=');
    if (separator <= 0) throw new Error('--report 需要 标签=文件');
    return { label: arg.slice(0, separator), report: readJson(arg.slice(separator + 1)) };
  });
  const samples = values.server ? readFileSync(values.server, 'utf8').replace(/^\uFEFF/, '')
    .split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line)) : [];
  const events = values.events ? readJson(values.events) : [];
  const rows = buildTimeline({ reports, samples, events, from, to, video: values.video });
  if (!rows.length) throw new Error('所选时间范围内没有样本或事件');
  console.log(render(rows));
}

module.exports = { buildTimeline, render };
if (require.main === module) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
