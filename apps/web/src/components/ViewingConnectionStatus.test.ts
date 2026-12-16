import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import { computed, effectScope, nextTick, onScopeDispose, ref, watch } from 'vue';
import { Track } from 'livekit-client';
import { expect, it, vi } from 'vitest';
import { readTrackStats, readVideoLayers } from '../rtc/mediaStats';

const script = parse(readFileSync(new URL('./ViewingConnectionStatus.vue', import.meta.url), 'utf8')).descriptor.scriptSetup!.content;
const source = ts.createSourceFile('status.ts', script, ts.ScriptTarget.Latest, true);
const compiled = ts.transpile(source.statements.filter(statement => !ts.isImportDeclaration(statement))
  .map(statement => statement.getText(source)).join('\n'), { target: ts.ScriptTarget.ES2022 });

it.each([true, false])('观看指标与常规采样复用同一条轨道的在途报告，优先用新快照（界面先读 %s）', async first => {
  vi.useFakeTimers();
  const scope = effectScope();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const getRTCStatsReport = vi.fn(async () => {
    await pending;
    return new Map([['video', { id: 'video', type: 'inbound-rtp', kind: 'video', frameWidth: 1280, frameHeight: 720 }]]);
  });
  const track = { getRTCStatsReport, mediaStreamTrack: { id: 'screen' } } as unknown as Track;
  const props = { active: true, participant: { identity: 'user', getTrackPublication: () => ({ track }) },
    snapshot: { time: new Date(0).toISOString(), streams: [{ identity: 'user', sessionKey: 'screen', layers: [{ size: '1920×1080' }] }] } };
  try {
    if (!first) void readTrackStats(track);
    const picture = scope.run(() => runInNewContext(compiled + '\nvisible.value = true; picture', {
      ref, watch, computed, Track, readTrackStats, readVideoLayers, setTimeout, clearTimeout, Date,
      defineProps: () => props, onMounted: vi.fn(), onScopeDispose,
    }));
    await nextTick();
    if (first) void readTrackStats(track);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(getRTCStatsReport).toHaveBeenCalledOnce();
    expect(picture.value).toContain('1280×720');
    props.snapshot.time = new Date().toISOString();
    await vi.advanceTimersByTimeAsync(2000);
    expect(picture.value).toContain('1920×1080');
    expect(getRTCStatsReport).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(2000);
    expect(getRTCStatsReport).toHaveBeenCalledTimes(2);
    scope.stop();
    expect(vi.getTimerCount()).toBe(0);
  } finally { scope.stop(); vi.useRealTimers(); }
});
