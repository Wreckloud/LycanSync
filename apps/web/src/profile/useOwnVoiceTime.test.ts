import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { effectScope, nextTick, ref, watch } from 'vue';
import { expect, it, vi } from 'vitest';

it('重开资料时更新失败会标记旧累计时长，再次成功后去掉标记', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const source = ts.createSourceFile('useOwnVoiceTime.ts', readFileSync(new URL('./useOwnVoiceTime.ts', import.meta.url), 'utf8'),
    ts.ScriptTarget.ES2022, true);
  const declaration = source.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === 'createOwnVoiceTime')!;
  const authenticatedFetch = vi.fn().mockResolvedValueOnce(Response.json({ seconds: 3600 }))
    .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(Response.json({ seconds: 3720 }));
  const scope = effectScope();
  const state = scope.run(() => runInNewContext(ts.transpile(`${declaration.getText(source)}\ncreateOwnVoiceTime()`), {
    ref, watch, Date, AbortController, AbortSignal, authenticatedFetch,
  })) as { seconds: { value: number | null }; error: { value: string }; viewers: { value: number } };
  try {
    state.viewers.value = 1;
    await vi.waitFor(() => expect(state.seconds.value).toBe(3600));
    state.viewers.value = 0;
    await nextTick();
    vi.setSystemTime(Date.now() + 61_000);
    state.viewers.value = 1;
    await vi.waitFor(() => expect(state.error.value).toBe('暂未更新，显示上次记录'));
    expect(state.seconds.value).toBe(3600);
    state.viewers.value = 0;
    await nextTick();
    state.viewers.value = 1;
    await vi.waitFor(() => expect(state.seconds.value).toBe(3720));
    expect(state.error.value).toBe('');
  } finally { scope.stop(); vi.useRealTimers(); }
});
