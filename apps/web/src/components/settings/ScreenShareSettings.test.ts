import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parse } from '@vue/compiler-sfc';
import { Track } from 'livekit-client';
import ts from 'typescript';
import { computed, effectScope, ref, watch } from 'vue';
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
