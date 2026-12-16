import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import { computed, effectScope, nextTick, reactive, ref, watch } from 'vue';
import { expect, it, vi } from 'vitest';

it('连续录制只更新当前录像的大小，换源和结束才重读列表', async () => {
  const script = parse(readFileSync(new URL('./RecordingLibrary.vue', import.meta.url), 'utf8')).descriptor.scriptSetup!.content;
  const source = ts.createSourceFile('library.ts', script, ts.ScriptTarget.Latest, true);
  const compiled = ts.transpile(source.statements.filter(statement => !ts.isImportDeclaration(statement))
    .map(statement => statement.getText(source)).join('\n'), { target: ts.ScriptTarget.ES2022 });
  const props = reactive({ status: { recordingId: 'one', phase: 'recording', bytes: 0 } });
  const load = vi.fn();
  const scope = effectScope();
  try {
    const context = { ref, computed, watch, nextTick, defineEmits: vi.fn(), inject: vi.fn(), RECORDING_SHARE: {},
      defineProps: () => ({ get status() { return props.status; }, clipExport: { task: ref(), lastSavedId: ref() } }),
      useRecordingLibrary: () => ({ load, entries: ref([]), kind: ref('all') }), useListEnd: vi.fn(),
      onMounted: vi.fn(), onScopeDispose: vi.fn(), useBackdropDismiss: vi.fn() };
    const fileSize = scope.run(() => runInNewContext(compiled + '\nfileSize', context));
    for (let i = 1; i <= 5; i++) {
      props.status = { ...props.status, bytes: i * 1024 ** 2 };
      await nextTick();
    }
    expect(load).not.toHaveBeenCalled();
    const entry = { id: 'one', state: 'recording', bytes: 1024 ** 2 };
    expect(fileSize(entry)).toBe(' · 5.0 MiB');
    props.status = { ...props.status, recordingId: 'two' };
    await nextTick();
    expect(fileSize(entry)).toBe(' · 1.0 MiB');
    props.status = { ...props.status, phase: 'saved' };
    await nextTick();
    expect(load).toHaveBeenCalledTimes(2);
  } finally { scope.stop(); }
});
