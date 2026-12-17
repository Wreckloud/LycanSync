import { expect, test } from '@playwright/test';

for (const desktop of [true, false]) {
  test(`${desktop ? '桌面' : '浏览器'}声音处理保留旧选择，统一切换并记住偏好`, async ({ page }, testInfo) => {
    // 独立挂载真实设置组件；不创建媒体轨道或连接语音服务器。
    await page.route('**/src/main.ts*', async route => {
      const original = await (await route.fetch()).text();
      const vuePath = original.match(/from ["']([^"']*\/vue\.js[^"']*)["']/)?.[1];
      if (!vuePath) throw new Error('未找到 Vite Vue 模块');
      await route.fulfill({ contentType: 'text/javascript', body: `
import { createApp, ref, h } from ${JSON.stringify(vuePath)};
import AudioSettings from '/src/components/settings/AudioSettings.vue';
import ExperimentalSettings from '/src/components/settings/ExperimentalSettings.vue';
import { useAudioPreferences } from '/src/rtc/useAudioPreferences.ts';
import '/src/styles.css';
import '/src/settings/settings.css';
const key = 'lycansync.audio-preferences.v1.audio-settings-test';
if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({
  echoCancellation: false, noiseSuppression: false, autoGainControl: true, voiceEnhancement: true,
  inputGain: 1.4, outputVolume: 0.8, screenShareVolume: 0.6, directVoice: true,
}));
createApp({ setup() {
  const preferences = useAudioPreferences('audio-settings-test');
  const applied = ref([]);
  const active = ref(true);
  const shown = ref(true);
  const refreshes = ref({ input: 0, output: 0 });
  if (location.search === '?experimental') return () => h(ExperimentalSettings, {
    desktop: ${desktop}, preferences,
    rtc: { status: 'connected', microphoneEnabled: true, directVoiceCount: preferences.directVoice.value ? 1 : 0 },
  });
  return () => h('main', { style: 'padding:24px' }, [shown.value && h(AudioSettings, {
    desktop: ${desktop}, preferences, active: active.value, inputLevelPercent: 0,
    rtc: { status: 'connected',
      busySources: [], setMicrophoneInputGain: async () => {}, setMicrophoneProcessing: async settings => {
      applied.value.push({ ...settings });
    } },
    microphoneTest: { state: 'idle', notice: '', inputLevelPercent: 0, stop: async () => {} },
    microphoneDevices: { devices: [], notice: '', changing: false, loading: false,
      refresh: async () => { refreshes.value.input++; } },
    audioOutput: { devices: ref([]), notice: ref(''), changing: ref(false), supported: true,
      refresh: async () => { refreshes.value.output++; } },
  }), h('output', { 'data-testid': 'applied-processing' }, JSON.stringify(applied.value)),
    h('output', { 'data-testid': 'device-refreshes' }, JSON.stringify(refreshes.value)),
    h('button', { onClick: () => { active.value = !active.value; } }, '切换测试页'),
    h('button', { onClick: () => { shown.value = false; } }, '卸载测试页')]);
} }).mount('#root');
` });
    });
    await page.goto('/');
    await expect(page.getByRole('button', { name: /^重置.*音量$/ })).toHaveCount(0);
    const toggle = page.getByRole('checkbox', { name: '智能声音处理', exact: true });
    await expect(toggle).toHaveJSProperty('indeterminate', true);
    await expect(toggle).toHaveAttribute('aria-checked', 'mixed');
    await expect(page.getByTestId('applied-processing')).toHaveText('[]');
    await expect(page.getByText('当前沿用之前的单项设置。开启后应用完整的声音处理。')).toBeVisible();
    await expect(page.getByRole('checkbox')).toHaveCount(2);
    const voice = page.getByRole('checkbox', { name: '自动直连' });
    await expect(voice).toHaveCount(0);
    await page.goto('/?experimental');
    await expect(page.getByRole('checkbox', { name: '低延迟模式' })).toBeVisible();
    if (desktop) {
      await expect(voice).not.toBeChecked();
      await voice.click();
      const dialog = page.getByRole('dialog', { name: '开启语音直连？' });
      await expect(dialog).toContainText('语音可能绕过系统代理，彼此可能看到真实公网 IP');
      await expect(dialog).toContainText('直连不稳定时会自动切回服务器转发');
      await expect(dialog).not.toContainText('服主');
      await expect(dialog.locator('p')).toHaveCount(1);
      await dialog.locator('button').first().focus();
      await page.screenshot({ path: testInfo.outputPath('voice-consent.png'), animations: 'disabled' });
      await dialog.screenshot({ path: testInfo.outputPath('voice-dialog.png'), animations: 'disabled' });
      await dialog.getByRole('button', { name: '取消' }).click();
      await expect(voice).not.toBeChecked();
      await voice.click();
      await dialog.getByRole('button', { name: '开启直连' }).click();
      await expect(voice).toBeChecked();
      await page.reload();
      await expect(voice).toBeChecked();
      await expect(page.getByText('正在直连收听 1 人。')).toBeVisible();
      await page.setViewportSize({ width: 680, height: 800 });
      await page.locator('.settings-block').filter({ has: voice }).screenshot({ path: testInfo.outputPath('direct-voice.png') });
      await page.setViewportSize({ width: 1440, height: 1000 });
      await voice.uncheck();
      await expect(page.getByText('当前使用服务器转发。')).toBeVisible();
    } else await expect(voice).toHaveCount(0);
    await page.goto('/');
    await expect(page.getByRole('checkbox', { name: '低延迟模式' })).toHaveCount(0);
    await expect(page.getByText('桌面版暂不支持回声消除，建议使用耳机通话。')).toHaveCount(0);
    if (!desktop) await expect(page.getByText('声音处理由浏览器提供。')).toBeVisible();

    const enabled = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, voiceEnhancement: true };
    const disabled = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, voiceEnhancement: false };
    const processingRow = page.locator('.settings-toggle').filter({ has: toggle });
    await processingRow.locator('strong').click();
    await expect(page.getByTestId('applied-processing')).toHaveText('[]');
    const hitArea = (await toggle.boundingBox())!;
    expect(hitArea.width).toBe(44);
    expect(hitArea.height).toBe(28);
    await page.mouse.click(hitArea.x - 12, hitArea.y + 14);
    await expect(page.getByTestId('applied-processing')).toHaveText('[]');
    // 可见开关外侧的 4px 留白仍可操作，更远处的说明与空白不能切换。
    await page.mouse.click(hitArea.x + 2, hitArea.y + 14);
    await expect(toggle).toHaveJSProperty('indeterminate', false);
    await expect(page.getByTestId('applied-processing')).toHaveText(JSON.stringify([enabled]));
    await toggle.focus();
    await page.keyboard.press('Space');
    await expect(page.getByTestId('applied-processing')).toHaveText(JSON.stringify([enabled, disabled]));
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem(
      'lycansync.audio-preferences.v1.audio-settings-test')!))).toMatchObject({
      ...disabled, inputGain: 1.4, outputVolume: 0.8, backgroundMediaVolume: 0.17, focusedShareVolume: 0.34,
    });
    await page.reload();
    await expect(toggle).not.toBeChecked();
    await expect(toggle).toHaveJSProperty('indeterminate', false);
    await expect(page.getByTestId('applied-processing')).toHaveText('[]');
    const sharedVolume = page.getByRole('slider', { name: '聚焦画面音量', exact: true });
    const sharedVolumeToggle = page.locator('.disclosure-trigger').filter({ hasText: /展开媒体声音|收起媒体声音/ });
    await expect(sharedVolume).toBeHidden();
    await expect(sharedVolumeToggle).toContainText('展开媒体声音');
    await sharedVolumeToggle.click();
    await expect(sharedVolumeToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(sharedVolumeToggle.locator('.disclosure-arrow')).toHaveCSS('transform', 'matrix(0, -1, 1, 0, 0, 0)');
    expect(await sharedVolumeToggle.evaluate(el => Boolean(el.previousElementSibling?.querySelector('input[type="range"]')))).toBe(true);
    await expect(sharedVolumeToggle).toHaveAttribute('aria-expanded', 'true');
    await sharedVolume.fill('0.4');
    const background = page.getByRole('slider', { name: '背景音量', exact: true });
    await expect(background).toHaveValue('0.17');
    const policy = page.getByRole('combobox', { name: '聚焦时的背景声音', exact: true });
    await expect(policy).toHaveValue('reduce');
    await policy.selectOption('keep');
    await sharedVolumeToggle.click();
    await expect(sharedVolume).toBeHidden();
    await sharedVolumeToggle.click();
    await expect(sharedVolume).toHaveValue('0.4');
    await sharedVolume.fill('0.34');
    await expect(policy).toHaveValue('keep');
    await expect.poll(() => page.locator('.audio-settings').evaluate(element => element.getAnimations({ subtree: true }).length)).toBe(0);
    await page.screenshot({ path: testInfo.outputPath('audio-reset-buttons.png'), fullPage: true });
    for (const [name, sliderName, initialValue] of [['重置麦克风输入音量', '麦克风输入音量', '1.4'], ['重置总输出音量', 'LycanSync 总输出音量', '0.8'], ['重置聚焦画面音量', '聚焦画面音量', '0.34']]) {
      const slider = page.getByRole('slider', { name: sliderName, exact: true });
      const measure = () => slider.evaluate(element => {
        const bounds = element.getBoundingClientRect();
        return { x: bounds.x + scrollX, y: bounds.y + scrollY, width: bounds.width, height: bounds.height };
      });
      const position = await measure();
      const reset = page.locator(`.range-reset[aria-label="${name}"]`);
      const resetPosition = () => reset.evaluate(element => {
        const bounds = element.getBoundingClientRect();
        const row = element.closest('.settings-range-row')!.getBoundingClientRect();
        return { x: bounds.x - row.x, y: bounds.y - row.y, width: bounds.width, height: bounds.height };
      });
      const fixedPosition = await resetPosition();
      const max = sliderName === '聚焦画面音量' ? '1' : '2';
      await expect(slider).toHaveAttribute('max', max);
      for (const value of ['0', '0.05', '0.55', max]) {
        await slider.fill(value);
        await expect(slider).toHaveValue(value);
        expect(await resetPosition(), `${name}: ${value}`).toEqual(fixedPosition);
      }
      await page.getByRole('button', { name, exact: true }).click();
      await expect(slider).toHaveValue(initialValue);
      await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
      expect(await measure(), name).toEqual(position);
    }
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem(
      'lycansync.audio-preferences.v1.audio-settings-test')!))).toMatchObject({ inputGain: 1.4, outputVolume: 0.8,
        backgroundMediaVolume: 0.17, focusedShareVolume: 0.34, focusedMediaBackground: 'keep' });
    if (desktop) {
      const projectLink = page.getByRole('link', { name: 'RNNoise', exact: true });
      await expect(projectLink).toHaveAttribute('href', 'https://github.com/xiph/rnnoise');
      await page.evaluate(() => {
        Object.defineProperty(window, 'lycanDesktop', { configurable: true, value: {
          openExternal: async (url: string) => { document.body.dataset.externalUrl = url; },
        } });
      });
      await projectLink.click();
      await expect(page.locator('body')).toHaveAttribute('data-external-url', 'https://github.com/xiph/rnnoise');
      await page.evaluate(() => {
        window.lycanDesktop!.openExternal = async () => { throw new Error('test failure'); };
      });
      await projectLink.click();
      await expect(page.getByText('无法打开默认浏览器。', { exact: true })).toBeVisible();
      await page.evaluate(() => {
        window.lycanDesktop!.openExternal = async () => {};
      });
      await projectLink.click();
      await expect(page.getByText('无法打开默认浏览器。', { exact: true })).toBeHidden();
      await page.evaluate(() => { Reflect.deleteProperty(window, 'lycanDesktop'); });
    }
    await expect(page.getByRole('button', { name: '刷新设备', exact: true })).toHaveCount(0);
    const counts = () => page.getByTestId('device-refreshes').evaluate(element => JSON.parse(element.textContent!) as { input: number; output: number });
    const initial = await counts();
    expect(initial.input).toBeGreaterThan(0);
    expect(initial.output).toBeGreaterThan(0);
    await page.getByRole('combobox', { name: '麦克风设备', exact: true }).focus();
    await expect.poll(counts).toMatchObject({ input: initial.input + 1 });
    await page.getByRole('combobox', { name: '声音输出设备', exact: true }).focus();
    await expect.poll(counts).toMatchObject({ output: initial.output + 1 });
    const beforeFocus = await counts();
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect.poll(counts).toEqual({ input: beforeFocus.input + 1, output: beforeFocus.output + 1 });
    await page.getByRole('button', { name: '切换测试页' }).click();
    const inactive = await counts();
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    expect(await counts()).toEqual(inactive);
    await page.getByRole('button', { name: '切换测试页' }).click();
    await expect.poll(counts).toEqual({ input: inactive.input + 1, output: inactive.output + 1 });
    const inputGain = page.getByRole('slider', { name: '麦克风输入音量', exact: true });
    await inputGain.fill('1.2');
    await expect(page.getByRole('button', { name: '重置麦克风输入音量', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '切换测试页' }).click();
    await page.getByRole('button', { name: '切换测试页' }).click();
    await expect(inputGain).toHaveValue('1.2');
    await expect(page.getByRole('button', { name: '重置麦克风输入音量', exact: true })).toHaveCount(0);
    await inputGain.fill('1.6');
    await page.getByRole('button', { name: '重置麦克风输入音量', exact: true }).click();
    await expect(inputGain).toHaveValue('1.2');
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem(
      'lycansync.audio-preferences.v1.audio-settings-test')!).inputGain)).toBe(1.2);
    await page.evaluate(() => {
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        // 上一次重置仍可能在等待合并写入；只让本次调节的保存失败。
        if (key !== 'lycansync.audio-preferences.v1.audio-settings-test' || JSON.parse(value).inputGain !== 1.5) {
          return original.call(this, key, value);
        }
        Storage.prototype.setItem = original;
        throw new DOMException('test storage full', 'QuotaExceededError');
      };
    });
    await inputGain.fill('1.5');
    await expect(page.getByRole('alert')).toHaveText('声音设置已生效，但未能保存。');
    await expect(inputGain).toHaveValue('1.5');
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem(
      'lycansync.audio-preferences.v1.audio-settings-test')!).inputGain)).toBe(1.2);
    await page.getByRole('button', { name: '重试保存', exact: true }).click();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem(
      'lycansync.audio-preferences.v1.audio-settings-test')!).inputGain)).toBe(1.5);
    await inputGain.fill('1.2');
    await page.getByRole('button', { name: '卸载测试页' }).click();
    const unmounted = await counts();
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    expect(await counts()).toEqual(unmounted);
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem(
      'lycansync.audio-preferences.v1.audio-settings-test')!))).toMatchObject({
      ...disabled, inputGain: 1.2, outputVolume: 0.8, backgroundMediaVolume: 0.17,
      focusedShareVolume: 0.34, focusedMediaBackground: 'keep',
    });
    await page.reload();
    await expect(page.getByRole('slider', { name: '麦克风输入音量', exact: true })).toHaveValue('1.2');
    await expect(page.getByRole('button', { name: /^重置.*音量$/ })).toHaveCount(0);
    await expect(sharedVolume).toBeHidden();
    await expect(sharedVolumeToggle).toContainText('展开媒体声音');
    await sharedVolumeToggle.click();
    await expect(sharedVolume).toHaveValue('0.34');
    await expect(background).toHaveValue('0.17');
    await expect(policy).toHaveValue('keep');
  });
}
