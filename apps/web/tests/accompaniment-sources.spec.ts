import { expect, test } from '@playwright/test';

for (const width of [540, 1440]) {
  test(`伴奏菜单在 ${width}px 下能展开空列表并选择自定义音源`, async ({ page }) => {
    await page.setViewportSize({ width, height: 960 });
    await page.goto('/controls-preview.html#accompaniment');
    await page.getByText('模拟场景', { exact: true }).click();
    for (const name of ['QQ 音乐', 'Google Chrome', 'VLC']) await page.getByRole('checkbox', { name, exact: true }).uncheck();
    const start = page.getByRole('button', { name: '播放伴奏', exact: true });
    const more = page.getByRole('button', { name: '更多音源', exact: true });
    await start.focus();
    await start.click();
    await more.click();
    await expect(page.getByText('没有其他可选应用。', { exact: false })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(more).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(start).toBeFocused();
    await page.getByRole('checkbox', { name: '本地播放器' }).check();
    await start.focus();
    await start.click();
    await more.click();
    await page.getByRole('button', { name: '本地播放器' }).click();
    const changeSource = page.getByRole('button', { name: '选择伴奏' });
    await expect(changeSource).toBeVisible();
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
  await page.getByRole('button', { name: '更多音源' }).click();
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
