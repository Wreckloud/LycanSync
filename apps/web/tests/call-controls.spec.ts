import { expect, test } from '@playwright/test';
import { expectPassiveToggleRow } from './settings-toggle';

test.beforeEach(async ({ page }) => {
  // 挂载正式菜单，只有设置与媒体边界使用测试状态，不连接设备或服务。
  await page.route('**/src/main.ts*', async route => {
    const original = await (await route.fetch()).text();
    const vuePath = original.match(/from ["']([^"']*\/vue\.js[^"']*)["']/)?.[1];
    if (!vuePath) throw new Error('未找到 Vite Vue 模块');
    await route.fulfill({ contentType: 'text/javascript', body: `
import { createApp, h, reactive, shallowRef } from ${JSON.stringify(vuePath)};
import CallControls from '/src/components/CallControls.vue';
import AccompanimentPicker from '/src/components/AccompanimentPicker.vue';
import '/src/styles.css';
window.lycanDesktop = { listApplicationAudioSources: async () => [
  { id:'music', application:'qqmusic', name:'QQ 音乐' }, { id:'other', application:'other', name:'测试播放器' },
] };
createApp({ setup() {
  const state = reactive({ voiceMode:'voice', pushToTalkBinding:'F2', processingEnabled:true, sharing:true, shareAudio:true, audioMode:'process', recordingActive:true, voiceVolumeBalance:true, gameName:'饥荒联机版', inputGain:1.4, outputVolume:0.8, allowScreenAnnotations:true, showDesktopAnnotations:true, memberVolumes:[{identity:'member',name:'成员A',volume:1}] });
  window.quickControlsTest = state;
  const source = shallowRef(null);
  return () => h('div', { class:'callbar', style:'position:fixed;bottom:20px;right:20px' }, [h(CallControls, {
    connected:true, desktop:true, microphoneEnabled:true, microphoneIntent:true, microphoneBusy:false,
    microphoneLevel:0.3, inputLevelPercent:30, listening:true, inputGain:1, outputVolume:1,
    shareBusy:false, choosingSource:false, shareLimitReached:false, quality:'standard', shareAudio:true, audioMode:'process',
    recordingElapsed:'03:24',
    shortcutsSupported:true, shortcutsReady:true, ...state,
    onVoiceMode:mode => {state.voiceMode=mode;}, onProcessing:enabled => {state.processingEnabled=enabled;},
    onEchoCancellation:enabled => {state.echoCancellation=enabled;},
    onInputGain:value => {state.inputGain=value;}, onOutputVolume:value => {state.outputVolume=value;},
    onVoiceVolumeBalance:enabled => {state.voiceVolumeBalance=enabled;},
    onShareAudio:enabled => {state.shareAudio=enabled;},
    onAllowScreenAnnotations:enabled => {state.allowScreenAnnotations=enabled;},
    onShowDesktopAnnotations:visible => {state.showDesktopAnnotations=visible;},
    onChangeSource:() => {state.choosingSource=true;},
    onShare:() => {state.sharing=!state.sharing;state.recordingActive=false;}
  }, { accompaniment: ({ close }) => h(AccompanimentPicker, { source:source.value,
    start: async selected => { source.value = selected; return true; }, stop: async () => { source.value = null; }, onClose:close }) })]);
}}).mount('#root');` });
  });
  await page.goto('/');
});

test('快捷菜单重置只撤回本次调整，收起后以保留的音量为基准', async ({ page }) => {
  const opener = page.getByRole('button', { name: '麦克风选项', exact: true });
  await opener.click();
  const slider = page.getByRole('slider', { name: '麦克风输入音量', exact: true });
  const reset = page.getByRole('button', { name: '重置麦克风输入音量', exact: true });
  await expect(reset).toHaveCount(0);
  await slider.fill('1.6');
  await reset.click();
  await expect(slider).toHaveValue('1.4');
  await slider.fill('1.2');
  await opener.click();
  await expect(slider).toHaveCount(0);
  await opener.click();
  await expect(slider).toHaveValue('1.2');
  await expect(reset).toHaveCount(0);
  await slider.fill('1.8');
  await reset.click();
  await expect(slider).toHaveValue('1.2');
});

test('麦克风快捷菜单独立切换回声消除和智能声音处理，切换不改变菜单高度', async ({ page }, testInfo) => {
  const opener = page.getByRole('button', { name: '麦克风选项', exact: true });
  await opener.click();
  const menu = page.getByRole('region', { name: '麦克风选项', exact: true });
  const before = (await menu.boundingBox())!;
  expect(before.x).toBeGreaterThanOrEqual(0);
  expect(before.y).toBeGreaterThanOrEqual(0);
  await menu.getByRole('button', { name: '按键说话 F2' }).click();
  await expect(menu.getByRole('button', { name: '按键说话 F2' })).toHaveAttribute('aria-pressed', 'true');
  const processing = menu.getByRole('checkbox', { name: '智能声音处理' });
  const echo = menu.getByRole('checkbox', { name: '回声消除' });
  await echo.check();
  await expect(processing).toBeChecked();
  await echo.uncheck();
  await expect(processing).toBeChecked();
  await menu.screenshot({ path: testInfo.outputPath('headset-menu.png') });
  await echo.check();
  await expectPassiveToggleRow(processing);
  await processing.uncheck();
  await expect(processing).not.toBeChecked();
  await expect(echo).toBeChecked();
  expect((await menu.boundingBox())!.height).toBe(before.height);
  await expect(menu).toHaveCSS('opacity', '1');
  await page.screenshot({ path: testInfo.outputPath('microphone-menu.png') });
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(opener).toBeFocused();
});

test('发言模式保存时亮度不变，真正不可用的选项仍置灰', async ({ page }, testInfo) => {
  await page.getByRole('button', { name: '麦克风选项', exact: true }).click();
  const mode = page.getByRole('group', { name: '发言模式' });
  const free = mode.getByRole('button', { name: '自由发言' });
  const hold = mode.getByRole('button', { name: '按键说话 F2' });
  const setState = (busy: boolean, supported: boolean) => page.evaluate(({ busy, supported }) => {
    const state = (window as unknown as { quickControlsTest: { shortcutsBusy: boolean; shortcutsSupported: boolean } }).quickControlsTest;
    state.shortcutsBusy = busy;
    state.shortcutsSupported = supported;
  }, { busy, supported });
  await free.focus();
  await setState(true, true);
  await expect(hold).toBeDisabled();
  await mode.screenshot({ path: testInfo.outputPath('voice-mode-saving.png'), animations: 'disabled' });
  expect(await mode.locator('button').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).opacity))).toEqual(['1', '1']);
  await page.keyboard.press('ArrowRight');
  await expect(free).toBeFocused();
  await hold.evaluate(button => (button as HTMLButtonElement).click());
  await expect(free).toHaveAttribute('aria-pressed', 'true');
  await setState(true, false);
  await expect(hold).toHaveCSS('opacity', '0.45');
  await setState(false, false);
  await expect(hold).toBeDisabled();
  await expect(free).toBeEnabled();
});

test('发言模式滑块双向过渡，减少动画时立即切换', async ({ page }) => {
  await page.getByRole('button', { name: '麦克风选项', exact: true }).click();
  const mode = page.getByRole('group', { name: '发言模式' });
  for (const label of ['按键说话 F2', '自由发言']) {
    const positions = await mode.getByRole('button', { name: label, exact: true }).evaluate(async element => {
      const slider = element.parentElement!.querySelector('.segmented-slider')!;
      const positions = [slider.getBoundingClientRect().x];
      (element as HTMLButtonElement).click();
      for (let frame = 0; frame < 18; frame++) {
        await new Promise(requestAnimationFrame);
        positions.push(slider.getBoundingClientRect().x);
      }
      return positions;
    });
    const first = positions[0]!, last = positions.at(-1)!;
    expect(Math.abs(last - first)).toBeGreaterThan(40);
    expect(positions.some(position => position > Math.min(first, last) + 1 && position < Math.max(first, last) - 1)).toBe(true);
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(mode.locator('.segmented-slider')).toHaveCSS('transition-duration', '0s');
  await mode.getByRole('button', { name: '按键说话 F2' }).click();
  await expect(mode.getByRole('button', { name: '按键说话 F2' })).toHaveAttribute('aria-pressed', 'true');
});

test('共享菜单复用开始与关闭的位置，闲置时也能预设音频', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 420, height: 720 });
  const opener = page.getByRole('button', { name: '共享选项', exact: true });
  await opener.click();
  const menu = page.getByRole('region', { name: '共享选项', exact: true });
  await expect(menu.getByRole('button')).toHaveText(['关闭共享', '更改共享画面…', '停止录制 · 03:24', '画质调整标准', '播放伴奏', '共享与录制']);
  const audio = menu.getByRole('checkbox', { name: '共享音频' });
  await expect(audio).toBeChecked();
  await expect(menu.getByRole('button', { name: '停止录制 · 03:24' }).locator('svg')).toHaveCount(0);
  const drawing = menu.getByRole('checkbox', { name: '允许观看者绘制' });
  const desktopInk = menu.getByRole('checkbox', { name: '在本机桌面显示笔迹' });
  await expect(drawing).toBeChecked();
  await expect(desktopInk).toBeChecked();
  for (const toggle of [audio, drawing, desktopInk]) await expectPassiveToggleRow(toggle);
  const rowHeights = await menu.locator(':scope > .call-share-audio').evaluateAll(rows => rows.map(row => row.clientHeight));
  expect(rowHeights).toHaveLength(3);
  expect(new Set(rowHeights).size).toBe(1);
  await menu.screenshot({ path: testInfo.outputPath('share-drawing-default.png'), animations: 'disabled' });
  await desktopInk.uncheck();
  await expect(drawing).toBeChecked();
  await desktopInk.check();
  await drawing.uncheck();
  await expect(drawing).not.toBeChecked();
  await expect(desktopInk).toBeChecked();
  await menu.getByRole('button', { name: '画质调整' }).click();
  const quality = page.getByRole('region', { name: '画质调整', exact: true });
  await expect(quality.getByRole('group', { name: '画质预设' }).getByRole('radio')).toHaveCount(5);
  await expect(quality.getByRole('checkbox')).toHaveCount(0);
  await expect(menu).toBeHidden();
  await expect(quality.getByRole('button', { name: '返回共享选项' })).toBeVisible();
  await quality.screenshot({ path: testInfo.outputPath('share-quality-narrow.png'), animations: 'disabled' });
  await page.keyboard.press('Escape');
  await expect(quality).toBeHidden();
  await expect(menu.getByRole('button', { name: '画质调整' })).toBeFocused();
  await expect(menu).toHaveCSS('opacity', '1');
  await page.screenshot({ path: testInfo.outputPath('share-menu.png') });
  await menu.getByRole('button', { name: '更改共享画面…', exact: true }).click();
  await expect(page.getByRole('button', { name: '取消共享选择' })).toBeVisible();
  await expect(menu).toBeHidden();
  await page.evaluate(() => { (window as unknown as { quickControlsTest: { choosingSource: boolean } }).quickControlsTest.choosingSource = false; });
  await opener.click();
  await menu.getByRole('button', { name: '关闭共享', exact: true }).click();
  await opener.click();
  await expect(menu.getByRole('button')).toHaveText(['开始共享', '快速共享 饥荒联机版', '开始共享并录制', '画质调整标准', '播放伴奏', '共享与录制']);
  await expect(menu.getByRole('separator')).toHaveCount(2);
  const [start, quick, record, settings, audioRow, accompaniment, permission, visibility, footer] = await menu.locator(':scope > button, :scope > .call-share-audio').evaluateAll(rows =>
    rows.map(row => {
      const text = [...row.childNodes].find(node => node.textContent?.trim()
        && !(node instanceof SVGElement) && !(node instanceof HTMLInputElement))!;
      const range = document.createRange();
      range.selectNodeContents(text);
      return { y: row.getBoundingClientRect().y, textX: range.getBoundingClientRect().x, icons: row.querySelectorAll('svg').length };
    }));
  expect(quick!.icons).toBe(0);
  expect(quick!.textX).toBeCloseTo(start!.textX, 0);
  expect(record!.icons).toBe(0);
  expect(record!.textX).toBeCloseTo(start!.textX, 0);
  expect(footer!.textX).toBeCloseTo(start!.textX, 0);
  const divider = (await menu.getByRole('separator').first().boundingBox())!;
  expect(settings!.y).toBeLessThan(audioRow!.y);
  expect(audioRow!.y).toBeLessThan(divider.y);
  expect(divider.y).toBeLessThan(accompaniment!.y);
  expect(accompaniment!.y).toBeLessThan(permission!.y);
  expect(audioRow!.textX).toBeCloseTo(permission!.textX, 0);
  expect(visibility!.textX).toBeCloseTo(permission!.textX, 0);
  expect(visibility!.y).toBeGreaterThan(permission!.y);
  await menu.screenshot({ path: testInfo.outputPath('share-menu-arranged.png'), animations: 'disabled' });
  await expect(audio).toBeChecked();
  await audio.click();
  await expect(audio).not.toBeChecked();
  await menu.getByRole('button', { name: '画质调整' }).click();
  expect(await quality.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  await quality.screenshot({ path: testInfo.outputPath('share-menu-idle.png') });
  await expect(quality.getByRole('radio').first()).toBeEnabled();
  await page.keyboard.press('Escape');
  await menu.getByRole('button', { name: '开始共享', exact: true }).click();
  await expect(page.getByRole('button', { name: '停止屏幕共享', exact: true })).toBeVisible();
});

test('整机声音只在本次共享开启，菜单不堆叠说明', async ({ page }, testInfo) => {
  await page.evaluate(() => {
    const state = (window as unknown as { quickControlsTest: { sharing: boolean; shareAudio: boolean; audioMode: string; recordingActive: boolean } }).quickControlsTest;
    state.sharing = false; state.shareAudio = false; state.audioMode = 'systemMix'; state.recordingActive = false;
  });
  await page.setViewportSize({ width: 420, height: 720 });
  await page.getByRole('button', { name: '共享选项', exact: true }).click();
  const menu = page.getByRole('region', { name: '共享选项', exact: true });
  const audio = menu.getByRole('checkbox', { name: '共享音频' });
  await expect(audio).not.toBeChecked();
  await expect(audio).toBeDisabled();
  await expect(menu.locator('.call-audio-warning')).toHaveCount(0);
  expect(await menu.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  await menu.screenshot({ path: testInfo.outputPath('system-mix-idle.png') });
  await menu.getByRole('button', { name: '开始共享', exact: true }).click();
  await page.getByRole('button', { name: '共享选项', exact: true }).click();
  const record = menu.getByRole('button', { name: '开始录制', exact: true });
  await expect(record).toBeVisible();
  await expect(record.locator('svg')).toHaveCount(0);
  await expect(audio).toBeEnabled();
  await expect(menu.locator('.call-audio-warning')).toHaveCount(0);
  await audio.check();
  await expect(audio).toBeChecked();
  await menu.screenshot({ path: testInfo.outputPath('system-mix-sharing.png') });
});

for (const compact of [false, true]) {
  test(`底栏通过${compact ? '紧凑' : '并排'}二级菜单播放伴奏，更多音源在同一面板展开`, async ({ page }, testInfo) => {
    if (compact) await page.setViewportSize({ width: 540, height: 640 });
    else await page.locator('.callbar').evaluate(element => { element.style.right = '320px'; });
    await page.getByRole('button', { name: '共享选项', exact: true }).click();
    const menu = page.getByRole('region', { name: '共享选项', exact: true });
    const trigger = menu.getByRole('button', { name: '播放伴奏' });
    const settings = page.getByRole('region', { name: '画质调整', exact: true });
    const qualityTrigger = menu.getByRole('button', { name: '画质调整' });
    const primary = (await menu.boundingBox())!;
    await qualityTrigger.click();
    await expect(settings.getByRole('group', { name: '画质预设' })).toBeVisible();
    await expect(settings.getByRole('checkbox')).toHaveCount(0);
    if (compact) {
      await expect(menu).toBeHidden();
      await settings.getByRole('button', { name: '返回共享选项' }).click();
      await expect(qualityTrigger).toBeFocused();
    } else {
      await expect(menu).toBeVisible();
      expect((await menu.boundingBox())!.height).toBeCloseTo(primary.height, 1);
      await expect.poll(async () => (await settings.boundingBox())!.x - primary.x - primary.width).toBeCloseTo(8, 0);
      const panel = (await settings.boundingBox())!;
      const top = Math.min(primary.y, panel.y);
      await page.screenshot({ path: testInfo.outputPath('share-quality.png'), animations: 'disabled', clip: {
        x: primary.x - 12, y: top - 12,
        width: panel.x + panel.width - primary.x + 24, height: primary.y + primary.height - top + 64,
      } });
    }
    await trigger.click();
    const submenu = page.getByRole('region', { name: '播放伴奏', exact: true });
    const common = submenu.getByRole('button', { name: 'QQ 音乐' });
    const more = submenu.getByRole('button', { name: /^(更多音源|收起更多音源)$/ });
    await expect(common).toBeEnabled();
    await expect(settings).toBeHidden();
    if (compact) await expect(menu).toBeHidden();
    else await expect(menu).toBeVisible();
    await expect(menu.getByRole('checkbox', { name: '共享音频' })).toBeVisible({ visible: !compact });
    const initial = await submenu.boundingBox();
    await more.click();
    const custom = submenu.getByRole('button', { name: '测试播放器' });
    await expect(custom).toBeEnabled();
    await expect(common).toBeVisible();
    await expect.poll(async () => (await submenu.boundingBox())!.height).toBeGreaterThan(initial!.height);
    expect((await submenu.boundingBox())!.width).toBe(initial!.width);
    const path = testInfo.outputPath('share-accompaniment-more.png');
    if (compact) await submenu.screenshot({ path, animations: 'disabled' });
    else {
      const primary = (await menu.boundingBox())!;
      const secondary = (await submenu.boundingBox())!;
      const top = Math.min(primary.y, secondary.y);
      await page.screenshot({ path, animations: 'disabled', clip: {
        x: primary.x - 12, y: top - 12,
        width: secondary.x + secondary.width - primary.x + 24, height: primary.y + primary.height - top + 64,
      } });
    }
    await page.keyboard.press('Escape');
    await expect(more).toBeFocused();
    await expect(custom).toBeHidden();
    await more.click();
    await custom.click();
    await expect(trigger).toBeFocused();
    await trigger.click();
    await submenu.getByRole('button', { name: '结束伴奏' }).click();
    await trigger.click();
    await expect(submenu.getByRole('button', { name: '结束伴奏' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    await expect(submenu).toBeHidden();
  });
}

test('未绑定显示括号标记，收听音量平衡可直接切换', async ({ page }, testInfo) => {
  await page.evaluate(() => {
    (window as unknown as { quickControlsTest: { pushToTalkBinding: string } }).quickControlsTest.pushToTalkBinding = '';
  });
  await page.getByRole('button', { name: '麦克风选项', exact: true }).click();
  await expect(page.getByRole('button', { name: '按键说话 (未设置)' })).toBeVisible();
  const hint = page.getByRole('button', { name: '请先为按键发言设置快捷键', exact: true });
  await expect(hint).toBeHidden();
  await page.getByRole('button', { name: '按键说话 (未设置)' }).click();
  await expect(hint).toBeVisible();
  const mode = (await page.getByRole('group', { name: '发言模式' }).boundingBox())!;
  const hintBounds = (await hint.boundingBox())!;
  expect(hintBounds.y).toBeGreaterThanOrEqual(mode.y + mode.height);
  expect(hintBounds.y).toBeLessThan((await page.getByText('智能声音处理', { exact: true }).boundingBox())!.y);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '麦克风选项', exact: true }).click();
  await expect(hint).toBeHidden();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '收听选项', exact: true }).click();
  const balance = page.getByRole('checkbox', { name: '平衡成员语音音量' });
  const memberVolume = page.getByRole('button', { name: '成员音量', exact: true });
  expect((await memberVolume.boundingBox())!.y).toBeLessThan((await balance.boundingBox())!.y);
  await page.getByRole('region', { name: '收听选项', exact: true })
    .screenshot({ path: testInfo.outputPath('listening-menu-arranged.png'), animations: 'disabled' });
  await expect(balance).toBeChecked();
  await expectPassiveToggleRow(balance);
  await balance.uncheck();
  await expect(balance).not.toBeChecked();
  await balance.press('Space');
  await expect(balance).toBeChecked();
});
