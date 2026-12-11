const { readFileSync } = require('node:fs');
const { parseArgs } = require('node:util');

const missing = '缺失';
const number = value => typeof value === 'number' && Number.isFinite(value);
const count = value => number(value) && value >= 0 ? value : missing;
const percent = value => number(value) && value >= 0 ? `${value.toFixed(1)}%` : missing;
const instant = value => typeof value === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN;
const readJson = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
const chinaTime = at => new Date(at + 8 * 3600_000).toISOString().slice(0, -1).replace('T', ' ');

function clientRows(report, label) {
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

function buildTimeline({ reports, samples, events, from, to }) {
  const rows = [...reports.flatMap(({ report, label }) => clientRows(report, label)),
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
  return `# RTC 时间线\n\n音频窗口结束取各轨道的统计时刻，缺少时标注采样请求时间。各端保留各自时钟，跨设备对照时应核对时钟偏差。客户端沿用报告中的区间增量。RTP 丢包可能已在上游发生。ICE 为窗口末次观测。跨报告只按脱敏轨道引用匹配。服务器每对相邻样本相减，标明实际窗口；缺失、重置和未采集不记为零。UDP InErrors 包含部分缓冲错误，不能相加。\n\n${table.join('\n')}\n`;
}

function main() {
  const { values } = parseArgs({ options: {
    report: { type: 'string', multiple: true, default: [] },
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
  const rows = buildTimeline({ reports, samples, events, from, to });
  if (!rows.length) throw new Error('所选时间范围内没有样本或事件');
  console.log(render(rows));
}

module.exports = { buildTimeline, render };
if (require.main === module) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
