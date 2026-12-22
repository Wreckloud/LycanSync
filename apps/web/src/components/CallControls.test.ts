import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parse } from '@vue/compiler-sfc';
import { renderToString } from '@vue/server-renderer';
import ts from 'typescript';
import { createSSRApp, effectScope, markRaw, nextTick, onScopeDispose, reactive, ref, watch, type Ref } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import CallControls from './CallControls.vue';
import { useOutsidePress } from './useOutsidePress';
import { DEFAULT_CUSTOM_SCREEN_SHARE_QUALITY, type ScreenShareQualityId } from '../rtc/screenShareQuality';

const script = parse(readFileSync(new URL('./CallControls.vue', import.meta.url), 'utf8')).descriptor.scriptSetup!.content;
const source = ts.createSourceFile('CallControls.ts', script, ts.ScriptTarget.Latest, true);
const compiled = ts.transpile(source.statements.filter(statement => !ts.isImportDeclaration(statement))
  .map(statement => statement.getText(source)).join('\n'), { target: ts.ScriptTarget.ES2022 });

afterEach(() => vi.unstubAllGlobals());

function setup(width = 1280, right = 1000) {
  const props = reactive({ desktop: true, connected: true, choosingSource: false, sharing: true, shareBusy: false, shareLimitReached: false, quality: 'standard' as ScreenShareQualityId,
    shortcutsReady: true, shortcutsBusy: false, shortcutsSupported: true, pushToTalkBinding: '',
    memberVolumes: [{ identity: 'A', name: '成员A', volume: 1 }] });
  const focus = vi.fn();
  const inputs = [{ value: 'standard', checked: false }, { value: 'custom', checked: true }];
  const ownerDocument = markRaw(new EventTarget());
  const root = { ownerDocument, contains: (target: unknown) => target === 'inside', closest: () => ({ getBoundingClientRect: () => ({ top: 700 }) }),
    querySelector: vi.fn(() => ({ focus })), querySelectorAll: () => inputs };
  const opener = { focus: vi.fn(), closest: () => ({ getBoundingClientRect: () => ({ top: 700, right }), querySelector: root.querySelector }) };
  const emit = vi.fn();
  vi.stubGlobal('document', { querySelector: () => ({ getBoundingClientRect: () => ({ bottom: 43 }) }), removeEventListener: vi.fn() });
  vi.stubGlobal('window', { innerWidth: width, matchMedia: () => ({ matches: width <= 600 }), removeEventListener: vi.fn() });
  const scope = effectScope();
  // 执行正式菜单回调，仅替换 DOM 边界；不连接房间、采集或启动客户端。
  const controls = scope.run(() => runInNewContext(`${compiled}\n({ root, menu, submenu, submenuPlacement,
    changeVoiceMode, missingTalkBinding, openShortcutSettings, toggleMenu, toggleSubmenu, chooseQuality, escape, dismissAfterFocus, prepareShare, scheduleShareIntent, cancelShareIntent })`, {
    setTimeout, clearTimeout,
    ref, watch, nextTick, useOutsidePress, onScopeDispose, document, window, onMounted: () => {}, defineProps: () => props,
    withDefaults: (value: unknown) => value, defineEmits: () => emit, DEFAULT_CUSTOM_SCREEN_SHARE_QUALITY,
  })) as { root: Ref<unknown>; menu: Ref<string | null>; submenu: Ref<string | null>; submenuPlacement: Ref<string>;
    changeVoiceMode(mode: string): void;
    missingTalkBinding: Ref<boolean>; openShortcutSettings(): void;
    toggleMenu(kind: string, event: unknown): Promise<void>; toggleSubmenu(kind: string): Promise<void>; chooseQuality(id: string): void;
    escape(event: unknown): void; dismissAfterFocus(event: unknown): void;
    prepareShare(): void; scheduleShareIntent(): void; cancelShareIntent(): void };
  controls.root.value = root;
  return { scope, props, controls, opener, emit, inputs, focus, root };
}

it('共享意图停留 300ms 才预取，移出或销毁取消，键盘聚焦可立即准备', async () => {
  vi.useFakeTimers();
  const f = setup();
  f.props.sharing = false;
  try {
    f.controls.scheduleShareIntent();
    await vi.advanceTimersByTimeAsync(299);
    expect(f.emit).not.toHaveBeenCalled();
    f.controls.cancelShareIntent();
    await vi.advanceTimersByTimeAsync(100);
    expect(f.emit).not.toHaveBeenCalled();
    f.controls.scheduleShareIntent();
    await vi.advanceTimersByTimeAsync(300);
    expect(f.emit).toHaveBeenCalledWith('prepareShare');
    f.emit.mockClear();
    f.props.shareBusy = true;
    f.controls.prepareShare();
    expect(f.emit).not.toHaveBeenCalled();
    f.props.shareBusy = false;
    f.controls.prepareShare();
    expect(f.emit).toHaveBeenCalledWith('prepareShare');
    f.emit.mockClear();
    f.controls.scheduleShareIntent();
    f.scope.stop();
    await vi.advanceTimersByTimeAsync(300);
    expect(f.emit).not.toHaveBeenCalled();
  } finally { f.scope.stop(); vi.useRealTimers(); }
});

it.each([[1280, 1000, 'compact'], [1280, 350, 'right'], [700, 500, 'compact'], [400, 350, 'compact']])(
  '宽 %s、锚点 %s 时二级菜单使用 %s，Esc 逐层返回并恢复焦点', async (width, right, placement) => {
    const f = setup(Number(width), Number(right));
    try {
      await f.controls.toggleMenu('output', { currentTarget: f.opener });
      expect(f.controls.submenuPlacement.value).toBe(placement);
      await f.controls.toggleSubmenu('call-member-volume');
      expect(f.controls.submenu.value).toBe('call-member-volume');
      expect(f.root.querySelector).toHaveBeenLastCalledWith('#call-member-volume input');
      const stopPropagation = vi.fn();
      f.controls.escape({ stopPropagation });
      await nextTick();
      expect(f.controls.submenu.value).toBeNull();
      expect(f.controls.menu.value).toBe('output');
      await vi.waitFor(() => expect(f.root.querySelector).toHaveBeenLastCalledWith('[aria-controls="call-member-volume"]'));
      f.controls.escape({ stopPropagation });
      expect(f.controls.menu.value).toBeNull();
      expect(f.opener.focus).toHaveBeenCalled();
      expect(stopPropagation).toHaveBeenCalledTimes(2);
      expect(f.emit).not.toHaveBeenCalled();
    } finally { f.scope.stop(); }
  });

it('选择和同档重试只发出画质请求，确认前不伪造勾选；忙碌时不重复提交', async () => {
  const f = setup();
  try {
    f.controls.chooseQuality('custom');
    expect(f.emit).toHaveBeenLastCalledWith('quality', 'custom');
    expect(f.inputs.map(input => input.checked)).toEqual([true, false]);
    f.controls.chooseQuality('standard');
    expect(f.emit).toHaveBeenLastCalledWith('quality', 'standard');
    f.props.shareBusy = true;
    f.controls.chooseQuality('highFrameRate');
    expect(f.emit).toHaveBeenCalledTimes(2);
  } finally { f.scope.stop(); }
});

it('菜单仅在展开时捕获所在窗口的按下事件，关闭和卸载都解除监听', async () => {
  const f = setup();
  const owner = f.root.ownerDocument;
  const add = vi.spyOn(owner, 'addEventListener');
  const remove = vi.spyOn(owner, 'removeEventListener');
  try {
    await f.controls.toggleMenu('share', { currentTarget: f.opener });
    expect(add).toHaveBeenCalledWith('pointerdown', expect.any(Function), true);
    const inside = new Event('pointerdown');
    inside.composedPath = () => [f.controls.root.value as EventTarget];
    owner.dispatchEvent(inside);
    expect(f.controls.menu.value).toBe('share');
    owner.dispatchEvent(new Event('pointerdown'));
    await nextTick();
    expect(f.controls.menu.value).toBeNull();
    expect(remove).toHaveBeenCalledWith(...add.mock.calls[0]!);
    await f.controls.toggleMenu('share', { currentTarget: f.opener });
  } finally { f.scope.stop(); }
  expect(remove.mock.calls).toEqual(add.mock.calls);
});

it('外部点击、切换菜单、选择来源及断线均清除二级菜单状态', async () => {
  const f = setup();
  try {
    for (const close of [() => f.root.ownerDocument.dispatchEvent(new Event('pointerdown')),
      () => f.controls.dismissAfterFocus({ relatedTarget: 'outside' }),
      () => f.controls.toggleMenu('microphone', { currentTarget: f.opener }),
      () => { f.props.choosingSource = true; }, () => { f.props.connected = false; }]) {
      f.props.choosingSource = false;
      f.props.connected = true;
      await nextTick();
      await f.controls.toggleMenu('share', { currentTarget: f.opener });
      await f.controls.toggleSubmenu('call-share-quality');
      await close();
      await nextTick();
      expect(f.controls.submenu.value).toBeNull();
      expect(f.emit).not.toHaveBeenCalled();
    }
  } finally { f.scope.stop(); }
});

it('最后一名远端成员离开时返回收听菜单，再次加入不会自动弹出成员音量', async () => {
  const f = setup();
  try {
    await f.controls.toggleMenu('output', { currentTarget: f.opener });
    await f.controls.toggleSubmenu('call-member-volume');
    f.props.memberVolumes = [];
    await vi.waitFor(() => expect(f.opener.focus).toHaveBeenCalled());
    expect(f.controls.menu.value).toBe('output');
    expect(f.controls.submenu.value).toBeNull();
    f.props.memberVolumes = [{ identity: 'B', name: '成员B', volume: 1 }];
    await nextTick();
    expect(f.controls.submenu.value).toBeNull();
  } finally { f.scope.stop(); }
});

it('共享音频位于一级菜单，画质调整子菜单最后一项为自定义', async () => {
    const app = createSSRApp(CallControls, {
      connected: true, desktop: true, microphoneEnabled: false, microphoneIntent: false, microphoneBusy: false,
      microphoneLevel: 0, inputLevelPercent: 0, listening: true, inputGain: 1, outputVolume: 1,
      sharing: true, shareBusy: false, choosingSource: false, shareLimitReached: false,
      quality: 'custom', customQuality: { resolution: 1440, fps: 120 }, shareAudio: false, audioMode: 'process',
    });
    app.mixin({ created() {
      Object.assign(this.$.setupState, { menu: 'share', submenu: 'call-share-quality' });
    } });
    const html = await renderToString(app);
    expect(html).toMatch(/id="call-share-quality" class="call-control-menu call-submenu"/);
    expect(html).toMatch(/共享音频[\s\S]+aria-label="画质调整"/);
    expect(html.match(/共享音频/g)).toHaveLength(1);
    expect(html.indexOf('value="economy"')).toBeLessThan(html.indexOf('value="standard"'));
    expect(html.indexOf('value="standard"')).toBeLessThan(html.indexOf('value="highFrameRate"'));
    expect(html.indexOf('value="highFrameRate"')).toBeLessThan(html.indexOf('value="custom"'));
    expect(html).not.toContain('180 FPS');
});

it('未绑定时仅展开就近提示，点击提示才进入设置，关闭后清除提示', async () => {
  const f = setup();
  try {
    await f.controls.toggleMenu('microphone', { currentTarget: f.opener });
    f.controls.changeVoiceMode('pushToTalk');
    expect(f.controls.menu.value).toBe('microphone');
    expect(f.controls.missingTalkBinding.value).toBe(true);
    expect(f.emit).not.toHaveBeenCalled();
    f.controls.openShortcutSettings();
    expect(f.controls.menu.value).toBeNull();
    expect(f.controls.missingTalkBinding.value).toBe(false);
    expect(f.emit).toHaveBeenLastCalledWith('voiceMode', 'pushToTalk', f.opener);
    f.props.pushToTalkBinding = 'F2';
    await f.controls.toggleMenu('microphone', { currentTarget: f.opener });
    f.controls.changeVoiceMode('pushToTalk');
    expect(f.controls.menu.value).toBe('microphone');
    f.emit.mockClear();
    f.props.shortcutsBusy = true;
    f.controls.changeVoiceMode('voice');
    f.props.shortcutsBusy = false;
    f.props.shortcutsSupported = false;
    f.controls.changeVoiceMode('pushToTalk');
    expect(f.emit).not.toHaveBeenCalled();
  } finally { f.scope.stop(); }
});
