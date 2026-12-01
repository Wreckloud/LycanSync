import { expect, test } from '@playwright/test';

test('伴奏持续有声时，弱谐波能贴底且主音和中等频段仍清晰', async ({ page }) => {
  await page.addInitScript(() => {
    navigator.mediaDevices.getDisplayMedia = async () => {
      const context = new AudioContext();
      const output = context.createMediaStreamDestination();
      // 锯齿波同时提供强基音和逐渐变弱的谐波，覆盖整排频段。
      const tone = context.createOscillator();
      tone.type = 'sawtooth';
      tone.frequency.value = 94;
      const gain = context.createGain();
      gain.gain.value = .12;
      tone.connect(gain).connect(output);
      tone.start();
      await context.resume();
      return output.stream;
    };
  });
  await page.goto('/controls-preview.html#accompaniment');
  const section = page.getByRole('region', { name: '本地伴奏频谱试听' });
  const card = section.locator('article').filter({ hasText: '当前正式版' });
  await section.getByRole('button', { name: '读取正在播放的声音' }).click();
  const bars = card.locator('.spectrum i');
  await expect.poll(() => bars.evaluateAll(items => Math.max(...items.map(item => item.clientHeight)))).toBeGreaterThan(61);
  await card.screenshot({ path: test.info().outputPath('harmonics.png') });
  const heights = await bars.evaluateAll(items => items.map(item => item.clientHeight));
  console.log('稳定谐波的各柱高度（px）', heights.join(', '));
  expect(heights.filter(h => h === 0).length).toBeGreaterThanOrEqual(2);
  expect(heights.some(h => h > 0 && h <= 12)).toBe(true);
  expect(heights.some(h => h > 12 && h < 50)).toBe(true);
});

test('伴奏静音与停止时柱高和峰值自然落零，重新播放立即响应', async ({ page }) => {
  await page.clock.install();
  await page.addInitScript(() => {
    navigator.mediaDevices.getDisplayMedia = async () => {
      const context = new AudioContext();
      const output = context.createMediaStreamDestination();
      const gain = context.createGain();
      gain.connect(output);
      for (const frequency of [110, 294, 659, 1568, 3520]) {
        const oscillator = context.createOscillator();
        oscillator.frequency.value = frequency;
        oscillator.connect(gain);
        oscillator.start();
      }
      await context.resume();
      const track = output.stream.getAudioTracks()[0];
      Object.assign(window, { previewAudioTrack: track, setTestVolume: (value: number) => { gain.gain.value = value; } });
      return output.stream;
    };
  });
  await page.goto('/controls-preview.html#accompaniment');
  const section = page.getByRole('region', { name: '本地伴奏频谱试听' });
  const card = section.locator('article').filter({ hasText: '当前正式版' });
  const floorSpectrum = section.locator('article').filter({ hasText: '固定刻度试听版' }).locator('.spectrum');
  const fixedHeight = () => floorSpectrum.locator('i').evaluateAll(bars => Math.max(...bars.map(bar => bar.clientHeight)));
  const responsiveSpectrum = section.locator('article').filter({ hasText: '旧版灵敏版' }).locator('.spectrum');
  const floorState = (spectrum = floorSpectrum) => spectrum.locator('i').evaluateAll(bars => bars.map(bar => ({
    body: bar.clientHeight,
    bottom: parseFloat(getComputedStyle(bar, '::after').bottom),
    cap: parseFloat(getComputedStyle(bar, '::after').height),
  })));
  const spectrum = card.locator('.spectrum');
  const start = section.getByRole('button', { name: '读取正在播放的声音' });
  const stop = section.getByRole('button', { name: '停止试听' });
  const volume = (level: number) => page.evaluate(value => {
    (window as Window & { setTestVolume?: (n: number) => void }).setTestVolume!(value);
  }, level);
  const levels = () => spectrum.locator('i').evaluateAll(bars => ({
    height: Math.max(0, ...bars.map(bar => bar.clientHeight)),
    peak: Math.max(0, ...bars.map(bar => {
      const cap = getComputedStyle(bar, '::after');
      return cap.content === 'none' ? 0 : parseFloat(cap.bottom) + 2;
    })),
  }));
  await start.click();
  await expect.poll(async () => (await levels()).height).toBeGreaterThan(45);
  const heights = () => spectrum.locator('i').evaluateAll(bars => bars.map(bar => bar.clientHeight));
  const playing = await heights();
  expect(playing).toHaveLength(21);
  expect(Math.min(...playing)).toBe(0);
  await card.screenshot({ path: test.info().outputPath('playing.png') });
  // 同一组音降低 20 dB 后仍应有可读的柱高，同时保留一定强弱差。
  await volume(.1);
  await page.waitForTimeout(1200);
  const normalHeight = (await levels()).height;
  const fixedNormalHeight = await fixedHeight();
  await volume(.01);
  await page.waitForTimeout(1200);
  const quietHeight = (await levels()).height;
  const fixedQuietHeight = await fixedHeight();
  expect(fixedNormalHeight - fixedQuietHeight).toBeGreaterThan(25);
  expect(fixedNormalHeight - fixedQuietHeight).toBeLessThan(35);
  await section.locator('.listening-cards').screenshot({ path: test.info().outputPath('same-quiet-audio.png') });
  expect(quietHeight).toBeGreaterThan(normalHeight * .7);
  expect(quietHeight).toBeLessThan(normalHeight);
  console.log('同一合成音降低 20 dB 前后的最高柱（px）', normalHeight, quietHeight);
  await volume(0);
  await expect.poll(async () => (await levels()).peak).toBe(0);
  await expect(floorSpectrum).not.toHaveClass(/has-baseline/);
  await expect(spectrum).toBeVisible();
  expect(await levels()).toEqual({ height: 0, peak: 0 });
  const settledPeaks = Array(21).fill({ body: 0, bottom: 0, cap: 2 });
  await expect.poll(() => floorState(responsiveSpectrum)).toEqual(settledPeaks);
  await page.clock.runFor(960);
  expect(await floorState(responsiveSpectrum)).toEqual(settledPeaks);
  await section.locator('.listening-cards').screenshot({ path: test.info().outputPath('silent-sharing.png') });
  await volume(1);
  await expect.poll(async () => (await levels()).height).toBeGreaterThan(45);
  await expect.poll(async () => (await floorState(responsiveSpectrum)).some(band => band.body > 30)).toBe(true);

  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 250));
  const beforeStop = await floorState();
  expect(beforeStop.some(band => band.body > 30)).toBe(true);
  expect(beforeStop.some(band => band.body === 0 && band.bottom === 0 && band.cap === 2)).toBe(true);
  await stop.evaluate(button => (button as HTMLButtonElement).click());
  const stopped = await floorState();
  expect(stopped).toHaveLength(21);
  expect(stopped.every(band => band.body === 0)).toBe(true);
  expect(stopped.some(band => band.bottom > 30)).toBe(true);
  expect(await page.evaluate(() => (window as Window & { previewAudioTrack?: MediaStreamTrack }).previewAudioTrack?.readyState)).toBe('ended');
  await page.clock.runFor(160);
  await floorSpectrum.locator('..').screenshot({ path: test.info().outputPath('production-peaks.png') });
  await section.locator('.listening-cards').screenshot({ path: test.info().outputPath('stop-comparison.png') });
  const settling = await levels();
  expect(settling.peak).toBeGreaterThan(settling.height);
  await card.screenshot({ path: test.info().outputPath('settling.png') });
  await page.clock.runFor(480);
  expect(Math.max(...(await floorState()).map(band => band.bottom))).toBeLessThan(Math.max(...stopped.map(band => band.bottom)));
  const drifting = await levels();
  expect(drifting.height).toBe(0);
  expect(drifting.peak).toBeGreaterThan(drifting.height);
  expect(drifting.peak).toBeLessThan(settling.peak);
  await card.screenshot({ path: test.info().outputPath('peaks.png') });
  for (let tick = 0; tick < 32 && (await levels()).peak > 2; tick++) {
    expect(await heights()).toEqual(Array(21).fill(0));
    await page.clock.runFor(80);
  }
  expect(await heights()).toEqual(Array(21).fill(0));
  expect((await levels()).peak).toBe(2);
  await card.screenshot({ path: test.info().outputPath('baseline.png') });
  await page.clock.runFor(640);
  await expect(spectrum).toHaveCount(0);
  await expect(floorSpectrum).toHaveCount(0);
  await expect(responsiveSpectrum).toHaveCount(0);
  await card.screenshot({ path: test.info().outputPath('silent.png') });
  await page.clock.resume();

  await start.click();
  await expect.poll(async () => (await levels()).height).toBeGreaterThan(45);
  await stop.click();
  await start.click();
  await expect.poll(async () => (await levels()).height).toBeGreaterThan(45);
  await expect(spectrum).toHaveCount(1);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect.poll(levels).toEqual({ height: 0, peak: 0 });
  await stop.click();
  await expect(spectrum).toHaveCount(0);
});
