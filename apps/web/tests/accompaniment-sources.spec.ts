import { expect, test } from '@playwright/test';

test('鼠标聚焦共享画面后移出卡片隐藏伴奏入口，键盘仍可打开菜单', async ({ page }, testInfo) => {
  await page.route('**/src/main.ts*', async route => {
    const main = await (await route.fetch()).text();
    const vuePath = main.match(/from ["']([^"']*\/vue\.js[^"']*)["']/)?.[1];
    if (!vuePath) throw new Error('未找到 Vite Vue 模块');
    await route.fulfill({ contentType: 'text/javascript', body: `
import { createApp, h, ref } from ${JSON.stringify(vuePath)};
import ParticipantCard from '/src/components/ParticipantCard.vue';
import ParticipantAccompaniment from '/src/components/ParticipantAccompaniment.vue';
import '/src/styles.css';
const participant = { identity: 'demo', name: '演示成员', getTrackPublication: () => undefined,
  isScreenShareEnabled: true, isMicrophoneEnabled: false, isSpeaking: false };
window.lycanDesktop = { listApplicationAudioSources: async () => [{ id: 'qq', application: 'qqmusic', name: 'QQ 音乐' }] };
createApp({ setup() {
  const focused = ref(false), source = ref(null), recording = ref(false);
  return () => h('main', { style: 'padding:40px' }, [
    h('button', { id: 'before-card' }, '卡片之前'),
    h('section', { style: 'width:222px;margin-top:20px' }, h(ParticipantCard,
      { participant, revision: 0, isLocal: true, isListening: true, focused: focused.value, onSelect: () => { focused.value = true; },
        recordingElapsed: recording.value ? '00:12' : undefined },
      { accompaniment: () => h(ParticipantAccompaniment, { local: true, screen: true, visible: true, revision: 0, source: source.value,
        start: async selection => { source.value = selection; return true; }, stop: async () => { source.value = null; } }) })),
    h('button', { onClick: () => { recording.value = true; } }, '模拟录制'),
  ]);
} }).mount('#root');` });
  });
  await page.goto('/');
  const card = page.getByTestId('participant-card');
  const media = card.getByRole('button', { name: '观看演示成员的共享画面', exact: true });
  const start = card.getByRole('button', { name: '播放伴奏', exact: true });
  const opacity = () => start.evaluate(button => getComputedStyle(button).opacity);
  await page.mouse.move(0, 0);
  await expect.poll(opacity).toBe('0');
  await card.hover();
  await expect.poll(opacity).toBe('1');
  await expect(start).toHaveCSS('top', '8px');
  await expect(start).toHaveCSS('left', '8px');
  await media.click();
  await expect(media).toBeFocused();
  await expect(card.getByText('已聚焦', { exact: true })).toBeVisible();
  await page.mouse.move(0, 0);
  await expect.poll(opacity).toBe('0');
  await expect(media).toBeFocused();
  await card.screenshot({ path: testInfo.outputPath('focused-mouse-out.png') });
  await card.hover();
  await expect.poll(opacity).toBe('1');
  await card.screenshot({ path: testInfo.outputPath('focused-mouse-in.png') });
  await page.locator('#before-card').click();
  await page.mouse.move(0, 0);
  await page.keyboard.press('Tab');
  await expect(media).toBeFocused();
  await expect.poll(opacity).toBe('1');
  await page.keyboard.press('Tab');
  await expect(start).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'QQ 音乐', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(start).toBeFocused();
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'QQ 音乐', exact: true }).click();
  await page.mouse.move(0, 0);
  const sharing = card.getByRole('button', { name: '选择伴奏', exact: true });
  await expect.poll(() => sharing.evaluate(button => getComputedStyle(button).opacity)).toBe('1');
  await page.getByRole('button', { name: '模拟录制' }).click();
  await expect(sharing).toHaveCSS('top', '8px');
  await expect(sharing).toHaveCSS('left', '8px');
  const recording = card.getByLabel('正在录制 00:12');
  await expect(recording).toHaveCSS('right', '8px');
  const badgeBounds = (await sharing.boundingBox())!;
  const recordingBounds = (await recording.boundingBox())!;
  expect(badgeBounds.x + badgeBounds.width).toBeLessThan(recordingBounds.x);
  await sharing.hover();
  await expect(sharing.getByText('选择伴奏', { exact: true })).toBeVisible();
  expect(await sharing.locator('.record-icon').evaluate(icon => icon.getAnimations().length)).toBe(0);
  await card.screenshot({ path: testInfo.outputPath('accompaniment-recording.png') });
});

for (const width of [540, 1440]) {
  test(`伴奏菜单在 ${width}px 下能展开空列表并选择自定义音源`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 960 });
    await page.goto('/controls-preview.html#accompaniment');
    await page.getByText('模拟场景', { exact: true }).click();
    for (const name of ['QQ 音乐', 'Google Chrome', 'VLC']) await page.getByRole('checkbox', { name, exact: true }).uncheck();
    const start = page.getByRole('button', { name: '播放伴奏', exact: true });
    const more = page.getByRole('button', { name: /^(更多音源|收起更多音源)$/ });
    await page.getByRole('region', { name: '你的视角', exact: true }).hover();
    await start.click();
    await more.click();
    await expect(page.getByText('没有其他可选应用。', { exact: false })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(more).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(start).toBeFocused();
    await page.getByRole('checkbox', { name: '本地播放器' }).check();
    await page.getByRole('region', { name: '你的视角', exact: true }).hover();
    await start.click();
    await more.click();
    await page.getByRole('button', { name: '本地播放器' }).click();
    const changeSource = page.getByRole('button', { name: '选择伴奏' });
    await expect(changeSource).toBeVisible();
    const teammateBadge = page.locator('.audio-badge:not(.own-badge)');
    await expect(teammateBadge).toHaveText('正在分享');
    await expect(teammateBadge).toHaveCSS('left', '8px');
    await expect(teammateBadge).toHaveCSS('top', '8px');
    if (width === 1440) {
      await changeSource.hover();
      await expect(changeSource.getByText('选择伴奏')).toBeVisible();
      await page.locator('.card-pair').screenshot({ path: testInfo.outputPath('accompaniment-cards.png'), animations: 'disabled' });
    }
    await changeSource.click();
    await page.getByRole('button', { name: '结束伴奏' }).click();
    await expect(start).toBeVisible();
  });
}

test('共享画面时可选伴奏，打开的菜单自动更新可选窗口', async ({ page }, testInfo) => {
  await page.route('**/src/main.ts*', async route => {
    const main = await (await route.fetch()).text();
    const vuePath = main.match(/from ["']([^"']*\/vue\.js[^"']*)["']/)?.[1];
    if (!vuePath) throw new Error('未找到 Vite Vue 模块');
    await route.fulfill({ contentType: 'text/javascript', body: `
import { createApp, h, ref } from ${JSON.stringify(vuePath)};
import ParticipantAccompaniment from '/src/components/ParticipantAccompaniment.vue';
import '/src/styles.css';
let sources = [{ id: 'first', application: 'qqmusic', name: 'QQ 音乐' }];
window.addEventListener('mock-audio-windows', event => { sources = event.detail; });
window.lycanDesktop = { listApplicationAudioSources: async () => sources };
createApp({ setup() {
  const source = ref(null);
  return () => h('article', { class: 'participant-card', style: 'width:222px;margin:40px' },
    h('div', { class: 'participant-media' }, [
      h('span', '共享画面'),
      h(ParticipantAccompaniment, { local: true, screen: true, visible: true, revision: 0, source: source.value,
        start: async selection => { source.value = selection; return true; },
        stop: async () => { source.value = null; } }),
    ]));
} }).mount('#root');` });
  });
  await page.goto('/');
  await page.locator('.participant-card').hover();
  await page.getByRole('button', { name: '播放伴奏' }).click();
  const first = page.getByRole('button', { name: 'QQ 音乐' });
  await expect(first).toBeVisible();
  await page.getByRole('button', { name: /^(更多音源|收起更多音源)$/ }).click();
  await expect(page.getByText('没有其他可选应用。', { exact: false })).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('mock-audio-windows', { detail: [
    { id: 'next', application: 'other', name: '本地播放器' },
  ] })));
  const other = page.getByRole('button', { name: '本地播放器' });
  await expect(other).toBeVisible();
  await expect(first).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('live-accompaniment-menu.png'), clip: { x: 32, y: 32, width: 470, height: 300 } });
  await other.click();
  const change = page.getByRole('button', { name: '选择伴奏' });
  await expect(change).toBeVisible();
  await change.click();
  await page.getByRole('button', { name: '结束伴奏' }).click();
  await expect(page.getByRole('button', { name: '播放伴奏' })).toBeVisible();
});
