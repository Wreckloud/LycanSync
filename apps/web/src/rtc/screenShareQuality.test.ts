import { afterEach, expect, it, vi } from 'vitest';
import { SCREEN_SHARE_QUALITIES, SCREEN_SHARE_RESOLUTIONS, SCREEN_SHARE_FRAME_RATES,
  canPublishScreenShareMiddleLayer, readScreenShareQuality, saveScreenShareQuality, screenShareDegradationPreference, screenShareLowerLayers, screenShareQuality, screenShareThumbnailPreset, screenShareVideoPreset } from './screenShareQuality';

afterEach(() => vi.unstubAllGlobals());

it('按实际横竖画面选择整数倍缩略层，保留常规档位和无法精确表示的短边预算', () => {
  for (const [width, height, expectedWidth, expectedHeight] of [
    [602, 902, 301, 451], [902, 602, 451, 301], [1920, 1062, 640, 354],
    [1920, 1080, 640, 360], [1280, 720, 640, 360], [1920, 1060, 640, 360],
  ]) {
    expect(screenShareThumbnailPreset({ width, height })).toMatchObject({
      width: expectedWidth, height: expectedHeight, encoding: { maxBitrate: 1_000_000, maxFramerate: 30 },
    });
  }
});

it('画质保留四个预设，自定义固定在最后，帧率最高 120', () => {
  expect(SCREEN_SHARE_QUALITIES.map((quality) => quality.id)).toEqual(['extreme', 'highFrameRate', 'standard', 'economy', 'custom']);
  expect(SCREEN_SHARE_FRAME_RATES).toEqual([120, 60, 30]);
  expect(SCREEN_SHARE_RESOLUTIONS).toEqual([1440, 1080, 720]);
});

it('极致档按实际像素取推荐，采集尺寸保持 1440p120', () => {
  const extreme = screenShareQuality('extreme');
  expect(extreme).toMatchObject({ width: 2560, height: 1440, fps: 120, bitrate: 36_000_000 });
  expect(screenShareQuality('extreme', undefined, { width: 1920, height: 1080 }).bitrate).toBe(20_000_000);
  expect(screenShareQuality('extreme', undefined, { width: 1280, height: 720 }).bitrate).toBe(8_000_000);
  expect(screenShareVideoPreset('extreme', undefined, { width: 1080, height: 1920 }).encoding)
    .toMatchObject({ maxBitrate: 20_000_000, maxFramerate: 120 });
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

it('同为 1080p60 时，游戏与文档给弱网观看者不同的中层预算', () => {
  const dimensions = { width: 1920, height: 1080 };
  expect(screenShareLowerLayers(dimensions, true, 10_000_000, 'maintain-resolution')[1]).toMatchObject({
    width: 1280, height: 720, encoding: { maxBitrate: 2_000_000, maxFramerate: 30 },
  });
  expect(screenShareLowerLayers(dimensions, true, 16_000_000, 'maintain-framerate')[1]).toMatchObject({
    width: 960, height: 540, encoding: { maxBitrate: 1_500_000, maxFramerate: 30 },
  });
  expect(screenShareLowerLayers({ width: 1920, height: 1062 }, true, 16_000_000, 'maintain-framerate')[1])
    .toMatchObject({ width: 1280, height: 708 });
});

it('首次发布只为可整除缩放的高清标准画面增加中层，游戏沿用双层', () => {
  const full = { width: 1920, height: 1080 };
  expect(canPublishScreenShareMiddleLayer('standard', full)).toBe(true);
  expect(canPublishScreenShareMiddleLayer('extreme', full)).toBe(false);
  expect(canPublishScreenShareMiddleLayer('highFrameRate', full)).toBe(false);
  expect(canPublishScreenShareMiddleLayer('economy', full)).toBe(false);
  expect(canPublishScreenShareMiddleLayer('custom', full)).toBe(false);
  for (const dimensions of [undefined, { width: 1920, height: 1062 }, { width: 1280, height: 720 }]) {
    expect(canPublishScreenShareMiddleLayer('standard', dimensions)).toBe(false);
  }
});

it('标准、稳定和自定义 30 FPS 保留细节，游戏和极致保持帧率', () => {
  expect(screenShareDegradationPreference('standard')).toBe('maintain-resolution');
  expect(screenShareDegradationPreference('highFrameRate')).toBe('maintain-framerate');
  expect(screenShareDegradationPreference('extreme')).toBe('maintain-framerate');
  expect(screenShareDegradationPreference('custom')).toBe('maintain-framerate');
  expect(screenShareDegradationPreference('custom', { resolution: 1080, fps: 30 })).toBe('maintain-resolution');
  expect(screenShareDegradationPreference('custom', { resolution: 1440, fps: 120 })).toBe('maintain-framerate');
  expect(screenShareDegradationPreference('economy')).toBe('maintain-resolution');
  expect(() => screenShareDegradationPreference('unknown' as never)).toThrow('invalidScreenShareQuality');
});

it('restores only known presets and remembers the confirmed selection', () => {
  let stored: string | null = null;
  vi.stubGlobal('localStorage', { getItem: () => stored, setItem: (_key: string, value: string) => { stored = value; } });
  expect(readScreenShareQuality()).toEqual({ quality: 'highFrameRate', customQuality: { resolution: 1080, fps: 60 } });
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
  saveScreenShareQuality('extreme', custom);
  expect(readScreenShareQuality()).toEqual({ quality: 'extreme', customQuality: custom });
  stored = 'removedPreset';
  expect(() => readScreenShareQuality()).toThrow('invalidScreenShareQualityPreference');
});

it('keeps capture resolution, encoder framerate and bitrate consistent for each preset', () => {
  for (const id of ['economy', 'standard', 'highFrameRate', 'extreme', 'custom'] as const) {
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
  for (const id of ['extreme', 'highFrameRate', 'standard', 'economy'] as const) {
    const preset = screenShareQuality(id);
    const custom = { resolution: preset.height, fps: preset.fps };
    expect(preset.bitrate).toBe({ extreme: 36_000_000, highFrameRate: 16_000_000, standard: 10_000_000, economy: 2_000_000 }[id]);
    expect(screenShareQuality('custom', custom).bitrate).toBe({ extreme: 36_000_000, highFrameRate: 12_000_000, standard: 12_000_000, economy: 3_000_000 }[id]);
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
