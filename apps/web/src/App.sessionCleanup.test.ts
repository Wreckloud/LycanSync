import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';

const script = parse(readFileSync(new URL('./App.vue', import.meta.url), 'utf8')).descriptor.scriptSetup!.content;
const source = ts.createSourceFile('App.ts', script, ts.ScriptTarget.Latest, true);
const declaration = source.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === 'releaseSession');
if (!declaration) throw new Error('会话清理入口不存在');
const compiled = ts.transpile(declaration.getText(source), { target: ts.ScriptTarget.ES2022 });
const closeDeclaration = source.statements.filter(ts.isVariableStatement)
  .flatMap(statement => [...statement.declarationList.declarations])
  .find(statement => statement.name.getText(source) === 'removeCloseListener');
if (!closeDeclaration) throw new Error('关窗清理入口不存在');
const compiledClose = ts.transpile(`const ${closeDeclaration.getText(source)}`, { target: ts.ScriptTarget.ES2022 });

it.each([false, true])('录像完成前保留人声与连接，停止失败也保存诊断（失败：%s）', async fail => {
  const calls: string[] = [];
  let finish!: () => void;
  const failure = new Error('recording failed');
  const context = {
    androidVoice: undefined,
    recording: { stop: () => new Promise<void>((resolve, reject) => {
      calls.push('recording'); finish = () => fail ? reject(failure) : resolve();
    }) },
    microphoneTest: { stop: async () => { calls.push('microphone'); } },
    rtc: { leave: vi.fn(async () => { calls.push('leave'); }) },
    diagnosticReport: { flush: vi.fn(async () => { calls.push('report'); }) },
  };
  const release = runInNewContext(`${compiled}; releaseSession`, context) as () => Promise<void>;
  const pending = release();
  expect(calls).toEqual(['recording']);
  finish();
  if (fail) await expect(pending).rejects.toBe(failure);
  else await pending;
  const dispose = source.statements.find(statement => statement.getText(source).startsWith('onScopeDispose(')
    && statement.getText(source).includes('joinAttempt++'))!;
  runInNewContext(ts.transpile(dispose.getText(source)), {
    ...context, onScopeDispose: (cleanup: () => void) => cleanup(), joinAttempt: 0, viewingWindows: {},
    removeCloseListener: undefined, closeGroupEditor: vi.fn(), management: {}, detailRequests: new Map(), listRequest: {},
  });
  expect(calls).toEqual(['recording', 'microphone', 'leave', 'report']);
  expect(context.rtc.leave).toHaveBeenCalledExactlyOnceWith(false, 'accountExit');
});

it('关窗时离线通知挂起也立即停止本机媒体，清理失败仍等通知结束才关窗', async () => {
  let close!: () => Promise<void>;
  let finishOffline!: () => void;
  const failure = new Error('recording failed');
  const desktop = { onClose: (callback: typeof close) => { close = callback; }, finishClose: vi.fn() };
  const releaseSession = vi.fn().mockRejectedValue(failure);
  runInNewContext(compiledClose, {
    desktop, releaseSession, diagnosticReport: { beginClose: vi.fn() }, selectCaptureSource: vi.fn(), viewingWindows: {},
    reportOfflineBeforeClose: () => new Promise<void>(resolve => { finishOffline = resolve; }),
  });
  const pending = close();
  expect(releaseSession).toHaveBeenCalledExactlyOnceWith('shutdown');
  await Promise.resolve();
  expect(desktop.finishClose).not.toHaveBeenCalled();
  finishOffline();
  await expect(pending).rejects.toBe(failure);
  expect(desktop.finishClose).toHaveBeenCalledOnce();
});
