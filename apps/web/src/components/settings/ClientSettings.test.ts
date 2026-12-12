import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import { computed, effectScope, nextTick, reactive, ref, watch } from 'vue';
import { expect, it, vi } from 'vitest';
import { useClientUpdate } from '../../settings/useClientUpdate';
import { useLoadingHint } from '../useLoadingHint';

const script = parse(readFileSync(new URL('./ClientSettings.vue', import.meta.url), 'utf8')).descriptor.scriptSetup!.content;
const sourceFile = ts.createSourceFile('ClientSettings.ts', script, ts.ScriptTarget.Latest, true);
const callbacks = sourceFile.statements.filter((statement) => !ts.isImportDeclaration(statement))
  .map((statement) => statement.getText(sourceFile)).join('\n');
const compiled = ts.transpile(callbacks, { target: ts.ScriptTarget.ES2022 });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((complete, fail) => { resolve = complete; reject = fail; });
  return { promise, resolve, reject };
}

function setup(active = true) {
  const autoStart = deferred<{ supported: boolean; enabled: boolean }>();
  const updateState: StartupUpdateState = { phase: 'ready', version: '0.0.10', supported: true, autoUpdate: true, message: '' };
  const bridge = { getAutoStart: vi.fn(() => autoStart.promise),
    getTraySettings: vi.fn(async () => ({ supported: true, enabled: false, error: '' })),
    setCloseToTray: vi.fn(async (enabled: boolean) => ({ supported: true, enabled, error: '' })),
    setAutoStart: vi.fn(async (enabled: boolean) => ({ supported: true, enabled })),
    getUpdateState: vi.fn(async () => updateState), checkUpdates: vi.fn(async (): Promise<StartupUpdateState> => ({ ...updateState, nextVersion: '0.0.11' })),
    restartForUpdate: vi.fn(async () => {}), onUpdateState: vi.fn(() => () => {}) };
  const scope = effectScope();
  const props = reactive({ active, desktop: true });
  const exposed = vi.fn();
  // 执行真实组件监听和更新流程，IPC 只返回受控数据，不修改系统设置。
  const settings = scope.run(() => runInNewContext(`${compiled}\n({ autoStartDescription,
    autoStartEnabled, autoStartBusy, autoStartError,
    closeToTray, traySupported, trayBusy, trayError, updateCloseToTray,
    updateAutoStart, checkUpdates, cancelUpdate, confirmingUpdate, updateDescription })`, {
    computed, reactive, ref, watch, useClientUpdate, useLoadingHint, Error, window: { lycanDesktop: bridge },
    defineProps: () => props, defineEmits: () => vi.fn(), defineExpose: exposed,
  })) as {
    autoStartDescription: { value: string };
    closeToTray: { value: boolean }; traySupported: { value: boolean }; trayBusy: { value: boolean }; trayError: { value: string };
    updateCloseToTray: (event: Event) => Promise<void>;
    autoStartEnabled: { value: boolean }; autoStartBusy: { value: boolean }; autoStartError: { value: string };
    updateAutoStart: (event: Event) => Promise<void>;
    checkUpdates: () => Promise<void>; cancelUpdate: () => void; confirmingUpdate: { value: boolean };
    updateDescription: { value: string };
  };
  return { scope, props, settings, autoStart, bridge, exposed };
}

const checked = { target: { checked: true } } as unknown as Event;

it('系统选项读取失败后重进栏目可恢复，读取期间不重复请求，成功后不重复读取', async () => {
  const f = setup(false);
  try {
    f.bridge.getTraySettings.mockRejectedValueOnce(new Error('temporarily unavailable'));
    f.props.active = true;
    await nextTick(); await nextTick();
    f.props.active = false;
    await nextTick();
    f.props.active = true;
    await nextTick(); await nextTick();
    expect(f.bridge.getAutoStart).toHaveBeenCalledOnce();
    expect(f.bridge.getTraySettings).toHaveBeenCalledTimes(2);
    expect(f.settings.trayError.value).toBe('');
    f.autoStart.reject(new Error('temporarily unavailable'));
    await nextTick(); await nextTick();
    expect(f.settings.autoStartError.value).toContain('重新进入');
    f.bridge.getAutoStart.mockResolvedValueOnce({ supported: true, enabled: true });
    f.props.active = false;
    await nextTick();
    f.props.active = true;
    await nextTick(); await nextTick();
    expect(f.settings.autoStartError.value).toBe('');
    expect(f.settings.autoStartEnabled.value).toBe(true);
    expect(f.bridge.getAutoStart).toHaveBeenCalledTimes(2);
    expect(f.bridge.getTraySettings).toHaveBeenCalledTimes(2);
  } finally { f.scope.stop(); }
});

it('进入客户端设置才读取托盘偏好，沿用已关闭选择且不修改开机自启', async () => {
  const f = setup(false);
  try {
    expect(f.bridge.getTraySettings).not.toHaveBeenCalled();
    f.props.active = true;
    await nextTick(); await nextTick();
    expect(f.bridge.getTraySettings).toHaveBeenCalledOnce();
    expect(f.settings.closeToTray.value).toBe(false);
    expect(f.settings.traySupported.value).toBe(true);
    await f.settings.updateCloseToTray({ target: { checked: true } } as unknown as Event);
    expect(f.settings.closeToTray.value).toBe(true);
    expect(f.bridge.setAutoStart).not.toHaveBeenCalled();
    f.props.active = false;
    await nextTick();
    f.props.active = true;
    await nextTick();
    expect(f.bridge.getTraySettings).toHaveBeenCalledOnce();
  } finally { f.scope.stop(); }
});

it('托盘保存期间保持已确认的关窗行为，失败后允许重试', async () => {
  const f = setup();
  try {
    await nextTick();
    const pending = deferred<{ supported: boolean; enabled: boolean; error: string }>();
    f.bridge.setCloseToTray.mockReturnValueOnce(pending.promise);
    const input = { checked: true };
    const event = { target: input } as unknown as Event;
    const saving = f.settings.updateCloseToTray(event);
    await f.settings.updateCloseToTray(event);
    expect(f.bridge.setCloseToTray).toHaveBeenCalledOnce();
    expect(f.bridge.setCloseToTray).toHaveBeenCalledWith(true);
    expect(input.checked).toBe(false);
    expect(f.settings.closeToTray.value).toBe(false);
    expect(f.settings.trayBusy.value).toBe(true);
    pending.reject(new Error('无法保存托盘设置，请重试。'));
    await saving;
    expect(input.checked).toBe(false);
    expect(f.settings.closeToTray.value).toBe(false);
    expect(f.settings.trayBusy.value).toBe(false);
    expect(f.settings.trayError.value).toBe('无法保存托盘设置，请重试。');
    await f.settings.updateCloseToTray({ target: { checked: true } } as unknown as Event);
    expect(f.settings.trayError.value).toBe('');
    expect(f.settings.closeToTray.value).toBe(true);
    const disabling = deferred<{ supported: boolean; enabled: boolean; error: string }>();
    f.bridge.setCloseToTray.mockReturnValueOnce(disabling.promise);
    const off = { checked: false };
    const savingOff = f.settings.updateCloseToTray({ target: off } as unknown as Event);
    expect(f.bridge.setCloseToTray).toHaveBeenLastCalledWith(false);
    expect(off.checked).toBe(true);
    expect(f.settings.closeToTray.value).toBe(true);
    disabling.resolve({ supported: true, enabled: false, error: '' });
    await savingOff;
    expect(f.settings.closeToTray.value).toBe(false);
  } finally { f.scope.stop(); }
});

it('其他设置栏目不查更新，进入客户端栏目只查一次并更新原有小字，不自动弹确认', async () => {
  const { scope, props, settings, bridge } = setup(false);
  try {
    await nextTick();
    expect(bridge.getUpdateState).not.toHaveBeenCalled();
    expect(bridge.checkUpdates).not.toHaveBeenCalled();
    const pending = deferred<StartupUpdateState>();
    bridge.checkUpdates.mockReturnValueOnce(pending.promise);
    props.active = true;
    await nextTick(); await nextTick();
    expect(bridge.checkUpdates).toHaveBeenCalledOnce();
    expect(settings.updateDescription.value).not.toContain('正在检查');
    pending.resolve({ phase: 'ready', version: '0.0.10', supported: true, autoUpdate: true, message: '当前已是最新版本' });
    await nextTick();
    expect(settings.updateDescription.value).toBe('当前已是最新版本');
    expect(settings.confirmingUpdate.value).toBe(false);
    props.active = false;
    await nextTick(); await nextTick();
    expect(bridge.checkUpdates).toHaveBeenCalledOnce();
    expect(bridge.restartForUpdate).not.toHaveBeenCalled();
  } finally { scope.stop(); }
});

it('查询完成前保持说明，仅确定不支持后显示限制', async () => {
  const { scope, settings, autoStart, bridge } = setup();
  try {
    expect(settings.autoStartDescription.value).toBe('登录 Windows 后自动启动。');
    await settings.updateAutoStart(checked);
    expect(bridge.setAutoStart).not.toHaveBeenCalled();
    autoStart.resolve({ supported: false, enabled: false });
    await nextTick();
    expect(settings.autoStartDescription.value).toContain('开机启动仅支持 Windows 安装版');
  } finally { scope.stop(); }
});

it('查询失败明确报错，不将未确认的支持情况显示为不支持', async () => {
  const { scope, settings, autoStart } = setup();
  try {
    autoStart.reject(new Error('login settings unavailable'));
    await nextTick();
    await nextTick();
    expect(settings.autoStartError.value).toContain('无法读取');
    expect(settings.autoStartDescription.value).toContain('尚未确认');
  } finally { scope.stop(); }
});

it('开机自启修改不并发，失败恢复原值；重试使用系统实际返回值', async () => {
  const { scope, settings, autoStart, bridge } = setup();
  try {
    autoStart.resolve({ supported: true, enabled: false });
    await nextTick();
    const pending = deferred<{ supported: boolean; enabled: boolean }>();
    bridge.setAutoStart.mockReturnValueOnce(pending.promise);
    const input = { checked: true };
    const event = { target: input } as unknown as Event;
    const saving = settings.updateAutoStart(event);
    await settings.updateAutoStart(checked);
    expect(bridge.setAutoStart).toHaveBeenCalledOnce();
    expect(settings.autoStartBusy.value).toBe(true);
    pending.reject(new Error('Error invoking remote method \'settings:auto-start:set\': Error: 系统拒绝修改'));
    await saving;
    expect(settings.autoStartEnabled.value).toBe(false);
    expect(settings.autoStartError.value).toBe('无法确认开机自启设置，请检查 Windows 的「启动应用」。');
    expect(input.checked).toBe(false);
    expect(settings.autoStartBusy.value).toBe(false);
    bridge.setAutoStart.mockResolvedValueOnce({ supported: true, enabled: false });
    await settings.updateAutoStart(checked);
    expect(settings.autoStartEnabled.value).toBe(false);
    expect(settings.autoStartError.value).toBe('');
  } finally { scope.stop(); }
});

it('只有更新确认期间向父页面报告隔离背景，取消后恢复', async () => {
  const { scope, settings, exposed } = setup();
  try {
    await nextTick();
    await nextTick();
    expect(exposed.mock.calls[0][0].confirmingUpdate).toBe(settings.confirmingUpdate);
    expect(settings.confirmingUpdate.value).toBe(false);
    await settings.checkUpdates();
    expect(settings.confirmingUpdate.value).toBe(true);
    settings.cancelUpdate();
    expect(settings.confirmingUpdate.value).toBe(false);
  } finally { scope.stop(); }
});
