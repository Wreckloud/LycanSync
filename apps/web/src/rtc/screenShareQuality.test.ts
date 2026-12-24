import { afterEach, expect, it, vi } from 'vitest';
import { SCREEN_SHARE_QUALITIES, SCREEN_SHARE_RESOLUTIONS, SCREEN_SHARE_FRAME_RATES,
  readScreenShareQuality, saveScreenShareQuality, screenShareDegradationPreference, screenShareLowerLayers, screenSharePublishOptions, screenShareQuality, screenShareThumbnailPreset, screenShareVideoPreset } from './screenShareQuality';

afterEach(() => vi.unstubAllGlobals());

it('按实际横竖画面选择整数倍缩略层，保留常规档位和无法精确表示的短边预算', () => {
  for (const [width, height, expectedWidth, expectedHeight] of [
    [602, 902, 301, 451], [902, 602, 451, 301], [1920, 1062, 640, 354],
    [1920, 1080, 480, 270], [1280, 720, 427, 240], [1920, 1060, 480, 265],
  ]) {
    expect(screenShareThumbnailPreset({ width, height })).toMatchObject({
      width: expectedWidth, height: expectedHeight, encoding: { maxBitrate: 500_000, maxFramerate: 30 },
    });
  }
});

it('画质保留三个预设，自定义固定在最后，帧率最高 120', () => {
  expect(SCREEN_SHARE_QUALITIES.map((quality) => quality.id)).toEqual(['economy', 'standard', 'highFrameRate', 'custom']);
  expect(SCREEN_SHARE_FRAME_RATES).toEqual([120, 60, 30]);
  expect(SCREEN_SHARE_RESOLUTIONS).toEqual([1440, 1080, 720]);
});

it.each(['extreme', JSON.stringify({ quality: 'extreme', customQuality: { resolution: 720, fps: 30, bitrateMbps: 1 } })])(
  '旧极致档保留 1440p 120 帧，按实际画面推荐码率，不提前写回', stored => {
    const setItem = vi.fn();
    vi.stubGlobal('localStorage', { getItem: () => stored, setItem });
    expect(readScreenShareQuality()).toEqual({ quality: 'custom', customQuality: { resolution: 1440, fps: 120 } });
    expect(setItem).not.toHaveBeenCalled();
  });

it('推荐上限按实际像素分档，保留竖屏、档位上限、未知首帧和手填码率的语义', () => {
  const custom = { resolution: 1440, fps: 60 } as const;
  const portrait = { width: 1080, height: 1920 };
  expect(screenShareVideoPreset('custom', custom, portrait).encoding.maxBitrate).toBe(12_000_000);
  expect(screenShareQuality('custom', custom, { width: 1922, height: 1080 }).bitrate).toBe(20_000_000);
  expect(screenShareQuality('custom', custom).bitrate).toBe(20_000_000);
  expect(screenShareQuality('custom', { ...custom, resolution: 720 }, portrait).bitrate).toBe(5_000_000);
  expect(screenShareQuality('custom', { ...custom, bitrateMbps: 24 }, portrait).bitrate).toBe(24_000_000);
  expect(screenShareQuality('custom', { resolution: 1440, fps: 120 }).bitrate).toBe(36_000_000);
  expect(screenShareQuality('custom', { resolution: 1440, fps: 120 }, { width: 1920, height: 1080 }).bitrate).toBe(20_000_000);
  expect(screenShareQuality('custom', { resolution: 720, fps: 120 }).bitrate).toBe(8_000_000);
});

it('1080p 高码率与标准档给弱网观看者不同的中层预算', () => {
  const dimensions = { width: 1920, height: 1080 };
  expect(screenShareLowerLayers(dimensions, true, 8_000_000, 'maintain-resolution', 60)[1]).toMatchObject({
    width: 1280, height: 720, encoding: { maxBitrate: 3_000_000, maxFramerate: 60 },
  });
  expect(screenShareLowerLayers(dimensions, true, 12_000_000, 'maintain-framerate', 60)[1]).toMatchObject({
    width: 960, height: 540, encoding: { maxBitrate: 2_000_000, maxFramerate: 60 },
  });
  expect(screenShareLowerLayers({ width: 1920, height: 1062 }, true, 12_000_000, 'maintain-framerate', 60)[1])
    .toMatchObject({ width: 1280, height: 708 });
});

it('高码率首次发布保留 1080p60，按实际横竖画面增加半尺寸中层', () => {
  const full = { width: 1920, height: 1080 };
  expect(screenSharePublishOptions('highFrameRate', { nativeFrame: full })).toMatchObject({
    degradationPreference: 'maintain-framerate',
    screenShareEncoding: { maxBitrate: 12_000_000, maxFramerate: 60 },
    screenShareSimulcastLayers: [
      { width: 480, height: 270, encoding: { maxBitrate: 500_000, maxFramerate: 30 } },
      { width: 960, height: 540, encoding: { maxBitrate: 2_000_000, maxFramerate: 60 } },
    ],
  });
  const portrait = screenSharePublishOptions('highFrameRate', { trackDimensions: { width: 1080, height: 1920 } });
  expect(portrait.screenShareSimulcastLayers[1]).toMatchObject({ width: 540, height: 960 });
});

it('只为尺寸对齐且预算足够的高帧画面增加中层，尺寸未知时不按预设猜测', () => {
  const full = { width: 1920, height: 1080 };
  expect(screenSharePublishOptions('standard', { nativeFrame: full }).screenShareSimulcastLayers[1]).toMatchObject({ width: 1280, height: 720 });
  expect(screenSharePublishOptions('economy', { nativeFrame: full }).screenShareSimulcastLayers).toHaveLength(1);
  const custom = { resolution: 1080, fps: 120 } as const;
  expect(screenSharePublishOptions('custom', { nativeFrame: full, custom }).screenShareSimulcastLayers[1])
    .toMatchObject({ encoding: { maxFramerate: 60 } });
  for (const settings of [{ ...custom, fps: 30 } as const, { ...custom, bitrateMbps: 2 }]) {
    expect(screenSharePublishOptions('custom', { nativeFrame: full, custom: settings }).screenShareSimulcastLayers).toHaveLength(1);
  }
  for (const id of ['standard', 'highFrameRate'] as const) {
    expect(screenSharePublishOptions(id, {}).screenShareSimulcastLayers).toHaveLength(1);
    for (const nativeFrame of [{ width: 1920, height: 1062 }, { width: 1280, height: 720 }, { width: 2560, height: 1440 }]) {
      expect(screenSharePublishOptions(id, { nativeFrame, trackDimensions: full }).screenShareSimulcastLayers).toHaveLength(1);
    }
  }
});

it('标准档与 30 FPS 保留细节，高码率优先保持流畅', () => {
  expect(screenShareDegradationPreference('standard')).toBe('maintain-resolution');
  expect(screenShareDegradationPreference('highFrameRate')).toBe('maintain-framerate');
  expect(screenShareDegradationPreference('custom')).toBe('maintain-framerate');
  expect(screenShareDegradationPreference('custom', { resolution: 1080, fps: 30 })).toBe('maintain-resolution');
  expect(screenShareDegradationPreference('custom', { resolution: 1440, fps: 120 })).toBe('maintain-framerate');
  expect(screenShareDegradationPreference('economy')).toBe('maintain-resolution');
  expect(() => screenShareDegradationPreference('unknown' as never)).toThrow('invalidScreenShareQuality');
});

it('restores only known presets and remembers the confirmed selection', () => {
  let stored: string | null = null;
  vi.stubGlobal('localStorage', { getItem: () => stored, setItem: (_key: string, value: string) => { stored = value; } });
  expect(readScreenShareQuality()).toEqual({ quality: 'standard', customQuality: { resolution: 1080, fps: 60 } });
  stored = 'standard';
  expect(readScreenShareQuality()).toEqual({ quality: 'standard', customQuality: { resolution: 1080, fps: 60 } });
  stored = 'text';
  expect(readScreenShareQuality()).toEqual({ quality: 'custom', customQuality: { resolution: 1080, fps: 30 } });
  const custom = { resolution: 1440, fps: 120 } as const;
  saveScreenShareQuality('custom', custom);
  expect(readScreenShareQuality()).toEqual({ quality: 'custom', customQuality: custom });
  saveScreenShareQuality('highFrameRate', custom);
  expect(readScreenShareQuality()).toEqual({ quality: 'highFrameRate', customQuality: custom });
  expect(screenShareVideoPreset(readScreenShareQuality().quality).encoding.maxFramerate).toBe(60);
  expect(() => saveScreenShareQuality('unknown' as never)).toThrow('invalidScreenShareQuality');
  expect(JSON.parse(stored!)).toEqual({ quality: 'highFrameRate', customQuality: custom });
  stored = 'removedPreset';
  expect(() => readScreenShareQuality()).toThrow('invalidScreenShareQualityPreference');
});

it('keeps capture resolution, encoder framerate and bitrate consistent for each preset', () => {
  for (const id of ['economy', 'standard', 'highFrameRate', 'custom'] as const) {
    const quality = screenShareQuality(id);
    const preset = screenShareVideoPreset(id);
    expect(preset.width).toBe(quality.width);
    expect(preset.height).toBe(quality.height);
    expect(preset.encoding.maxFramerate).toBe(quality.fps);
    expect(preset.encoding.maxBitrate).toBe(quality.bitrate);
  }
});

it('全部自定义组合贯通尺寸、帧率及有限码率，不接受额外档位', () => {
  for (const resolution of SCREEN_SHARE_RESOLUTIONS) {
    for (const fps of SCREEN_SHARE_FRAME_RATES) {
      const profile = screenShareQuality('custom', { resolution, fps });
      const preset = screenShareVideoPreset('custom', { resolution, fps });
      expect([preset.width, preset.height]).toEqual([resolution * 16 / 9, resolution]);
      expect(preset.encoding.maxFramerate).toBe(fps);
      expect(preset.encoding.maxBitrate).toBe(profile.bitrate);
      expect(profile.bitrate).toBeGreaterThan(0);
      expect(profile.bitrate).toBeLessThanOrEqual(36_000_000);
    }
  }
  const setItem = vi.fn();
  vi.stubGlobal('localStorage', { setItem });
  for (const custom of [{ resolution: 2160, fps: 60 }, { resolution: 360, fps: 30 }, { resolution: 1080, fps: 90 }, { resolution: 1440, fps: 180 }]) {
    expect(() => saveScreenShareQuality('custom', custom as never)).toThrow('invalidCustomScreenShareQuality');
  }
  expect(setItem).not.toHaveBeenCalled();
});

it.each(['custom', 'standard'])('旧 180 配置在 %s 下读取为 120，保留尺寸及手动码率，不提前写入', (quality) => {
  const setItem = vi.fn();
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ quality,
    customQuality: { resolution: 1440, fps: 180, bitrateMbps: 25 } }), setItem });
  expect(readScreenShareQuality()).toEqual({ quality, customQuality: { resolution: 1440, fps: 120, bitrateMbps: 25 } });
  expect(setItem).not.toHaveBeenCalled();
  saveScreenShareQuality('custom', readScreenShareQuality().customQuality);
  expect(JSON.parse(setItem.mock.calls[0][1]).customQuality.fps).toBe(120);
});

it('未手动设码率的旧 180 配置沿用新的推荐值，其他非法配置仍明确失败', () => {
  let customQuality = { resolution: 1440, fps: 180 };
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ quality: 'custom', customQuality }) });
  expect(screenShareQuality('custom', readScreenShareQuality().customQuality).bitrate).toBe(36_000_000);
  customQuality = { resolution: 2160, fps: 180 };
  expect(() => readScreenShareQuality()).toThrow('invalidCustomScreenShareQuality');
  customQuality = { resolution: 1440, fps: 144 };
  expect(() => readScreenShareQuality()).toThrow('invalidCustomScreenShareQuality');
});

it.each([['custom', 30], ['standard', 60], ['custom', 180]])('旧 360p 配置在 %s、%s FPS 下迁到 720p，保留手动码率', (quality, fps) => {
  const setItem = vi.fn();
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ quality,
    customQuality: { resolution: 360, fps, bitrateMbps: 6 } }), setItem });
  const preference = readScreenShareQuality();
  expect(preference).toEqual({ quality, customQuality: { resolution: 720, fps: fps === 180 ? 120 : fps, bitrateMbps: 6 } });
  expect(setItem).not.toHaveBeenCalled();
  saveScreenShareQuality(preference.quality, preference.customQuality);
  expect(JSON.parse(setItem.mock.calls[0][1]).customQuality).toEqual(preference.customQuality);
});

it('固定模式有各自的主画面预算，保留同尺寸自定义的推荐码率和手动上限', () => {
  for (const id of ['highFrameRate', 'standard', 'economy'] as const) {
    const preset = screenShareQuality(id);
    const custom = { resolution: preset.height, fps: preset.fps };
    expect(preset.bitrate).toBe({ highFrameRate: 12_000_000, standard: 8_000_000, economy: 2_500_000 }[id]);
    expect(screenShareQuality('custom', custom).bitrate).toBe({ highFrameRate: 12_000_000, standard: 12_000_000, economy: 3_000_000 }[id]);
    expect(screenShareQuality(id, { ...custom, bitrateMbps: 6 }).bitrate).toBe(preset.bitrate);
  }
});

it('手动码率随自定义配置记忆，切换固定模式不丢失，恢复推荐后跟随尺寸帧率', () => {
  let stored: string | null = null;
  vi.stubGlobal('localStorage', { getItem: () => stored, setItem: (_key: string, value: string) => { stored = value; } });
  const custom = { resolution: 1080, fps: 60, bitrateMbps: 6 } as const;
  saveScreenShareQuality('custom', custom);
  expect(readScreenShareQuality().customQuality).toEqual(custom);
  saveScreenShareQuality('standard', custom);
  expect(readScreenShareQuality().customQuality.bitrateMbps).toBe(6);
  const larger = { ...custom, resolution: 1440, fps: 120 } as const;
  expect(screenShareVideoPreset('custom', larger).encoding.maxBitrate).toBe(6_000_000);
  saveScreenShareQuality('custom', { resolution: larger.resolution, fps: larger.fps });
  expect(readScreenShareQuality().customQuality).not.toHaveProperty('bitrateMbps');
  expect(screenShareVideoPreset('custom', readScreenShareQuality().customQuality).encoding.maxBitrate).toBe(36_000_000);
});

it.each([0, -1, 0.1, 0.75, 50.5, NaN, Infinity, '6', null])('非法码率 %s 不写入偏好', (bitrateMbps) => {
  const setItem = vi.fn();
  vi.stubGlobal('localStorage', { setItem });
  expect(() => saveScreenShareQuality('custom', { resolution: 1080, fps: 60, bitrateMbps } as never)).toThrow('invalidScreenShareBitrate');
  expect(setItem).not.toHaveBeenCalled();
});

it('推荐上限提高后手动码率上限仍为 50', () => {
  const setItem = vi.fn();
  vi.stubGlobal('localStorage', { setItem });
  expect(() => saveScreenShareQuality('custom', { resolution: 1440, fps: 120, bitrateMbps: 50 })).not.toThrow();
  expect(JSON.parse(setItem.mock.calls[0][1]).customQuality.bitrateMbps).toBe(50);
});
