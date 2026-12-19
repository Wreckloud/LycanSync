import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import { computed, ref } from 'vue';
import { expect, it, vi } from 'vitest';
import { createVolumeWheel } from './volumeWheel';
import { AUDIO_VOLUME_MAX, AUDIO_VOLUME_STEP, PARTICIPANT_SHARE_VOLUME_STEP, SHARE_VOLUME_MAX, normalizeAudioVolume } from '../rtc/audioPreferences';

function mountHandlers(file: string, props: object, handlers: string, emit: ReturnType<typeof vi.fn>) {
  const script = parse(readFileSync(new URL(file, import.meta.url), 'utf8')).descriptor.scriptSetup!.content;
  const source = ts.createSourceFile(file, script, ts.ScriptTarget.Latest, true);
  const compiled = ts.transpile(source.statements.filter(statement => !ts.isImportDeclaration(statement))
    .map(statement => statement.getText(source)).join('\n'), { target: ts.ScriptTarget.ES2022 });
  return runInNewContext(`${compiled}\n(${handlers})`, {
    computed, ref, createVolumeWheel, watch: vi.fn(), useOutsidePress: vi.fn(), onBeforeUnmount: vi.fn(), defineProps: () => props, defineEmits: () => emit,
    withDefaults: (settings: object, defaults: object) => ({ ...defaults, ...settings }),
    AUDIO_VOLUME_MAX, AUDIO_VOLUME_STEP, PARTICIPANT_SHARE_VOLUME_STEP, SHARE_VOLUME_MAX, normalizeAudioVolume,
  });
}

function wheelEvent() {
  return { preventDefault: vi.fn(), stopPropagation: vi.fn(), deltaY: 24, deltaX: 0, deltaMode: 0 };
}

it('媒体按钮的滚轮、方向键和滑块沿用该路的 2.5 个百分点步长', () => {
  const emit = vi.fn();
  const control = mountHandlers('./MemberVolumeButton.vue', { volume: 0.5, max: SHARE_VOLUME_MAX,
    step: PARTICIPANT_SHARE_VOLUME_STEP }, '{ wheel, stepVolume, change }', emit);
  control.wheel(wheelEvent());
  expect(emit).toHaveBeenLastCalledWith('change', 0.475);
  control.stepVolume(1);
  expect(emit).toHaveBeenLastCalledWith('change', 0.525);
  control.change(0.525);
  expect(emit).toHaveBeenLastCalledWith('change', 0.525);
});

it.each(['music', 'share'])('%s 滑块按各路步长响应滚轮，语音仍以 5 个百分点调整', kind => {
  const emit = vi.fn();
  const control = mountHandlers('./MemberAudioControls.vue', {}, '{ wheel }', emit);
  control.wheel(kind, 0.5, { ...wheelEvent(), deltaY: 1 });
  expect(emit).not.toHaveBeenCalled();
  control.wheel(kind, 0.5, { ...wheelEvent(), deltaY: 23 });
  expect(emit).toHaveBeenLastCalledWith('changeMedia', 0.475, kind);
  control.wheel('voice', 1, wheelEvent());
  expect(emit).toHaveBeenLastCalledWith('changeVoice', 0.95);
});
