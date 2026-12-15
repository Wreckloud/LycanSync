import { expect, test } from '@playwright/test';

test('试听前说明共享范围，切到组件清单后释放声音和画面', async ({ page }) => {
  await page.addInitScript(() => {
    navigator.mediaDevices.getDisplayMedia = async options => {
      const stream = document.createElement('canvas').captureStream(1);
      const audio = new AudioContext().createMediaStreamDestination();
      stream.addTrack(audio.stream.getAudioTracks()[0]);
      Object.assign(window, { previewCapture: { stream, options } });
      return stream;
    };
  });
  await page.goto('/controls-preview.html#accompaniment');
  const section = page.getByRole('region', { name: '本地伴奏频谱试听' });
  await expect(section.getByText(/每秒最多 1 帧/)).toBeVisible();
  expect(await page.evaluate(() => 'previewCapture' in window)).toBe(false);
  await section.getByRole('button', { name: '读取正在播放的声音' }).click();
  await expect(section.getByRole('button', { name: '停止试听' })).toBeEnabled();
  await page.getByRole('button', { name: '全部组件 · 覆盖范围' }).click();
  const catalog = page.getByRole('region', { name: '组件覆盖清单' });
  await expect(catalog.getByText('AuthRoot', { exact: true })).toBeVisible();
  const capture = await page.evaluate(() => {
    const { stream, options } = (window as unknown as {
      previewCapture: { stream: MediaStream; options: DisplayMediaStreamOptions };
    }).previewCapture;
    return { options, states: stream.getTracks().map(track => track.readyState) };
  });
  expect(capture.options).toMatchObject({ audio: true, video: { frameRate: { max: 1 } } });
  expect(capture.states).toEqual(['ended', 'ended']);
});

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
      Object.assign(window, { silenceSpectrumTest: () => { gain.gain.value = 0; } });
      return output.stream;
    };
  });
  await page.goto('/controls-preview.html#accompaniment');
  const section = page.getByRole('region', { name: '本地伴奏频谱试听' });
  const card = section.locator('article').filter({ hasText: '正式版 · 灵敏频谱' });
  await section.getByRole('button', { name: '读取正在播放的声音' }).click();
  const bars = card.locator('.spectrum i');
  await expect.poll(() => bars.evaluateAll(items => Math.max(...items.map(item => item.clientHeight)))).toBeGreaterThan(45);
  await card.screenshot({ path: test.info().outputPath('harmonics.png') });
  const heights = await bars.evaluateAll(items => items.map(item => item.clientHeight));
  console.log('稳定谐波的各柱高度（px）', heights.join(', '));
  expect(heights.filter(h => h === 0).length).toBeGreaterThanOrEqual(2);
  const restingPeaksTouchFloor = () => bars.evaluateAll(items => {
    const resting = items.filter(item => item.clientHeight === 0);
    const floor = items[0].parentElement!.getBoundingClientRect().bottom;
    return resting.length >= 2 && resting.every(item => {
      const peakBottom = item.getBoundingClientRect().bottom - parseFloat(getComputedStyle(item, '::after').bottom);
      return Math.abs(floor - peakBottom) <= 1;
    });
  });
  await expect.poll(restingPeaksTouchFloor).toBe(true);
  expect(await bars.evaluateAll(items => items.every(item => {
    const height = item.clientHeight;
    const cap = getComputedStyle(item, '::after');
    return height === 0 || parseFloat(cap.bottom) + parseFloat(cap.height) >= height;
  }))).toBe(true);
  await card.screenshot({ path: test.info().outputPath('playing-floor.png') });
  expect(heights.some(h => h > 4 && h <= 12)).toBe(true);
  expect(heights.some(h => h > 12 && h < 50)).toBe(true);
  await page.evaluate(() => (window as Window & { silenceSpectrumTest?: () => void }).silenceSpectrumTest!());
  await expect.poll(() => bars.evaluateAll(items => items.every(item => item.clientHeight === 0
    && parseFloat(getComputedStyle(item, '::after').bottom) === 0))).toBe(true);
  await card.screenshot({ path: test.info().outputPath('paused-floor.png') });
});

test('伴奏静音时保留底线，恢复播放继续显示，结束分享后峰值自然退场', async ({ page }) => {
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
  const card = section.locator('article').filter({ hasText: '正式版 · 灵敏频谱' });
  const spectrum = card.locator('.spectrum');
  const floorState = () => spectrum.locator('i').evaluateAll(bars => bars.map(bar => ({
    body: bar.clientHeight,
    bottom: parseFloat(getComputedStyle(bar, '::after').bottom),
    cap: parseFloat(getComputedStyle(bar, '::after').height),
  })));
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
  await expect(spectrum.locator('i')).toHaveCount(21);
  // 同一组音降低 20 dB 后仍应有可读的柱高，轻重差要能看出来。
  await volume(.1);
  await expect.poll(async () => (await levels()).height).toBeGreaterThan(45);
  const normalHeight = (await levels()).height;
  await card.screenshot({ path: test.info().outputPath('playing.png') });
  await volume(.01);
  await expect.poll(async () => (await levels()).height).toBeLessThan(normalHeight - 20);
  expect((await levels()).height).toBeGreaterThan(12);

  await volume(0);
  const settledPeaks = Array(21).fill({ body: 0, bottom: 0, cap: 2 });
  await expect.poll(floorState).toEqual(settledPeaks);
  await page.clock.runFor(960);
  expect(await floorState()).toEqual(settledPeaks);
  await card.screenshot({ path: test.info().outputPath('silent-sharing.png') });
  await volume(1);
  await expect.poll(async () => (await levels()).height).toBeGreaterThan(45);

  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 250));
  await stop.evaluate(button => (button as HTMLButtonElement).click());
  const stopped = await floorState();
  expect(stopped).toHaveLength(21);
  expect(stopped.every(band => band.body === 0)).toBe(true);
  expect(stopped.some(band => band.bottom > 30)).toBe(true);
  expect(await page.evaluate(() => (window as Window & { previewAudioTrack?: MediaStreamTrack }).previewAudioTrack?.readyState)).toBe('ended');
  await page.clock.runFor(720);
  const drifting = await levels();
  expect(drifting.height).toBe(0);
  expect(drifting.peak).toBeGreaterThan(2);
  expect(drifting.peak).toBeLessThan(Math.max(...stopped.map(band => band.bottom + 2)));
  // 最后一个峰值触底时，仍应与静音分享时使用同一落点，再结束展示。
  let landed = false;
  for (let frame = 0; frame < 24; frame++) {
    await page.clock.runFor(80);
    if (await spectrum.count() && (await floorState()).every(band => band.bottom === 0)) { landed = true; break; }
  }
  expect(landed).toBe(true);
  expect(await floorState()).toEqual(settledPeaks);
  await card.screenshot({ path: test.info().outputPath('stopped-floor.png') });
  await page.clock.runFor(400);
  await expect(spectrum).toHaveCount(0);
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
