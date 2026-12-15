import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parse } from '@vue/compiler-sfc';
import { Track } from 'livekit-client';
import ts from 'typescript';
import { computed, effectScope, nextTick, reactive, ref, watch, type Ref } from 'vue';
import { expect, it, vi } from 'vitest';
import { screenShareQuality, type ScreenShareQualityId } from '../../rtc/screenShareQuality';

const script = parse(readFileSync(new URL('./ScreenShareSettings.vue', import.meta.url), 'utf8')).descriptor.scriptSetup!.content;
const sourceFile = ts.createSourceFile('ScreenShareSettings.ts', script, ts.ScriptTarget.Latest, true);
const compiled = ts.transpile(sourceFile.statements.filter(statement => !ts.isImportDeclaration(statement))
  .map(statement => statement.getText(sourceFile)).join('\n'), { target: ts.ScriptTarget.ES2022 });

it('重选当前画质只在采集会话需要恢复时提交', async () => {
  const scope = effectScope();
  const changeQuality = vi.fn(async () => true);
  const props = { active: false, desktop: true, quality: 'standard', customQuality: { resolution: 1080, fps: 60 },
    rtc: { screenShareActive: true, screenShareNeedsFrameRateRecovery: false, busySources: [], notice: '' }, changeQuality };
  const selectQuality = scope.run(() => runInNewContext(`${compiled}\nselectQuality`, {
    ref, computed, watch, Track, defineProps: () => props, screenShareQuality,
  })) as (quality: ScreenShareQualityId) => Promise<void>;
  try {
    await selectQuality('standard');
    expect(changeQuality).not.toHaveBeenCalled();

    props.rtc.screenShareNeedsFrameRateRecovery = true;
    await selectQuality('standard');
    expect(changeQuality).toHaveBeenCalledExactlyOnceWith('standard', props.customQuality);

    props.rtc.screenShareNeedsFrameRateRecovery = false;
    await selectQuality('standard');
    expect(changeQuality).toHaveBeenCalledOnce();
  } finally { scope.stop(); }
});

function setupCaptureAccess() {
  const scope = effectScope();
  const props = reactive({ active: true, desktop: true, rtc: { screenShareActive: false, busySources: [] } });
  type CaptureAccess = { enabled: boolean; available: boolean };
  const reads: Array<{ resolve: (status: CaptureAccess) => void; reject: (error: Error) => void }> = [];
  const getCaptureAccess = vi.fn(() => new Promise<CaptureAccess>((resolve, reject) => reads.push({ resolve, reject })));
  const setCaptureAccess = vi.fn(async (enabled: boolean) => ({ enabled, available: true }));
  const controls = scope.run(() => runInNewContext(`${compiled}\n({ captureAccess, captureAccessAvailable, captureAccessError, toggleCaptureAccess })`, {
    ref, computed, watch, Track, defineProps: () => props, screenShareQuality,
    readScreenSharePreferences: () => ({ hideCursor: false }), window: { lycanDesktop: { getCaptureAccess, setCaptureAccess } },
  })) as { captureAccess: Ref<boolean>; captureAccessAvailable: Ref<boolean | undefined>; captureAccessError: Ref<string>;
    toggleCaptureAccess(event: Event): Promise<void> };
  return { scope, props, reads, controls, setCaptureAccess };
}

it.each(['旧查询成功', '旧查询失败'])('重新进入后只显示最新授权状态（%s）', async outcome => {
  const { scope, props, reads, controls } = setupCaptureAccess();
  try {
    props.active = false; await nextTick();
    props.active = true; await nextTick();
    expect(reads).toHaveLength(2);
    reads[1].resolve({ enabled: true, available: true });
    await vi.waitFor(() => expect(controls.captureAccess.value).toBe(true));

    if (outcome === '旧查询成功') reads[0].resolve({ enabled: false, available: false });
    else reads[0].reject(new Error('old status query'));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(controls.captureAccess.value).toBe(true);
    expect(controls.captureAccessAvailable.value).toBe(true);
    expect(controls.captureAccessError.value).toBe('');
  } finally { scope.stop(); }
});

it('首次授权未知，切回慢读或刷新失败时保留已确认的开关', async () => {
  const { scope, props, reads, controls } = setupCaptureAccess();
  try {
    expect(controls.captureAccessAvailable.value).toBeUndefined();
    reads[0].resolve({ enabled: true, available: true });
    await vi.waitFor(() => expect(controls.captureAccessAvailable.value).toBe(true));
    props.active = false; await nextTick();
    props.active = true; await nextTick();
    expect(controls.captureAccess.value).toBe(true);
    reads[1].reject(new Error('refresh failed'));
    await vi.waitFor(() => expect(controls.captureAccessError.value).toContain('当前显示上次结果'));
    expect(controls.captureAccess.value).toBe(true);
  } finally { scope.stop(); }
});

it('更改授权成功后，先前发出的查询不能恢复旧开关状态', async () => {
  const { scope, props, reads, controls, setCaptureAccess } = setupCaptureAccess();
  try {
    reads[0].resolve({ enabled: false, available: true });
    await nextTick();
    props.active = false; await nextTick();
    props.active = true; await nextTick();
    await controls.toggleCaptureAccess({ target: { checked: true } } as unknown as Event);
    expect(setCaptureAccess).toHaveBeenCalledWith(true);
    reads[1].resolve({ enabled: false, available: true });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(controls.captureAccess.value).toBe(true);
  } finally { scope.stop(); }
});
