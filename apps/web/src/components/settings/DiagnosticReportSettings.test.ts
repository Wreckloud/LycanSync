import { createSSRApp, ref } from 'vue';
import { renderToString } from '@vue/server-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import DiagnosticReportSettings from './DiagnosticReportSettings.vue';
import type { useDiagnosticReport } from '../../diagnostics/useDiagnosticReport';

afterEach(() => vi.unstubAllGlobals());

it.each([true, false])('自动记录为 %s 时开关、导出和手动操作保持一致', async (automatic) => {
  vi.stubGlobal('window', { lycanDesktop: {} });
  const report = { recording: ref(true), automaticEnabled: ref(automatic), discardedSamples: ref(2),
    sampleCount: ref(10), reason: ref(''), error: ref(''), saving: ref(false), notes: ref(''), exportStatus: ref(''),
    savedReport: ref(automatic ? { endedAt: '2026-10-25T00:01:00Z', clientVersion: '0.1.18', bytes: 1024 * 1024 } : null),
    savedSizeBytes: ref(automatic ? 1536 : null), persistenceError: ref(''),
    setAutomatic: vi.fn(), start: vi.fn(), stop: vi.fn(), save: vi.fn(), setViewing: vi.fn(),
    automaticUpload: { available: ref(true), enabled: ref(true), error: ref('') } } as unknown as ReturnType<typeof useDiagnosticReport>;
  const html = await renderToString(createSSRApp(DiagnosticReportSettings, { report, room: null, active: true }));
  expect(html).toContain('aria-label="自动记录诊断"');
  expect(html).toContain('服主导出时会包含同房成员分享的语音诊断');
  expect(html).toMatch(automatic ? /aria-label="自动记录诊断" checked/ : /aria-label="自动记录诊断"(?! checked)/);
  const exportButton = html.match(/<button[^>]*>导出全部报告<\/button>/)?.[0];
  expect(exportButton).toBeDefined();
  expect(exportButton!.includes('disabled')).toBe(false);
  expect(html.includes('结束记录</button>')).toBe(!automatic);
  expect(html).toContain('包括通话成员的昵称和账号 ID。本机保存的副本会移除这些信息。');
  expect(html).toContain('不含画面、声音、窗口标题或其他成员信息。');
  expect(html).toContain('共享出错时另发故障和重试结果，每 15 分钟最多一份');
  expect(html).toContain('问题说明会原样保留，分享前请检查。');
  expect(html).toContain('每 24 小时最多一份');
  expect(html).not.toContain('测试版默认开启');
  expect(html).not.toContain('导出时选择');
  expect(html).toContain('清除详细报告');
  expect(html).toContain(automatic ? '文件大小 1.5 KiB' : '尚未保存');
  if (automatic) expect(html).toContain('1.0 MiB');
  expect(html).not.toMatch(/份统计|旧统计|滚动|900 份|两份/);
});

it('历史画面报告沿用同一个导出入口', async () => {
  vi.stubGlobal('window', { lycanDesktop: {} });
  const report = { recording: ref(true), automaticEnabled: ref(true), reason: ref(''), error: ref(''),
    saving: ref(false), notes: ref(''), exportStatus: ref(''), savedSizeBytes: ref(2048), persistenceError: ref(''), setViewing: vi.fn(),
    savedReport: ref({ kind: 'screen-media', endedAt: '2026-10-29T00:01:00Z', bytes: 4096, clientVersion: '0.2.8' }),
  } as unknown as ReturnType<typeof useDiagnosticReport>;
  const html = await renderToString(createSSRApp(DiagnosticReportSettings, { report, room: null, active: true }));
  expect(html).toContain('最近共享与观看报告');
  expect(html.match(/>导出全部报告<\/button>/g)).toHaveLength(1);
  expect(html).not.toContain('导出上次使用');
  expect(html).not.toMatch(/份统计|旧统计|滚动|900 份|两份/);
});
