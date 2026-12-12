import { describe, expect, it } from 'vitest';
import { annotationCaptionPlacement, annotationCaptionScale, annotationPath, annotationScale } from './annotationGeometry';

it('横屏和竖屏都按画面长边缩放，缩略图只给名字保留可读下限', () => {
  expect(annotationScale(1920, 1080)).toBe(1);
  expect(annotationScale(540, 960)).toBe(.5);
  expect(annotationScale(224, 126) * 5).toBeCloseTo(.5833);
  expect(annotationCaptionScale(224, 126)).toBe(.75);
  expect(annotationCaptionScale(1920, 1080)).toBe(1);
});

describe('annotationPath', () => {
  it('默认仅圆化缓弯，保留起点和收笔位置', () => {
    const points = [[100, 100], [200, 100], [300, 150]] as const;
    expect(annotationPath(points)).toBe('M100,100L196.00,100.00Q200,100 203.58,101.79L300,150');
    expect(annotationPath(points, 'original')).toBe('M100,100L200,100 300,150');
  });

  it('保留尖角和直线，对单点使用原笔宽的圆形线帽', () => {
    expect(annotationPath([[100, 100], [200, 100], [300, 100], [300, 200]])).toBe('M100,100L200,100L300,100L300,200');
    expect(annotationPath([[100, 100]])).toBe('M100,100L100,100');
  });
});

it('碰到一侧边缘才换方向，回到中间时保持，直到碰到相反边缘', () => {
  const surface = { width: 900, height: 500 };
  const initial = annotationCaptionPlacement([450, 250], surface);
  expect(initial).toEqual({ left: false, below: false });
  const flipped = annotationCaptionPlacement([890, 8], surface, initial);
  expect(flipped).toEqual({ left: true, below: true });
  expect(annotationCaptionPlacement([450, 250], surface, flipped)).toEqual(flipped);
  expect(annotationCaptionPlacement([5, 495], surface, flipped)).toEqual(initial);
});

it('窄画面只有一侧能放下字幕和间隙时立即换边，刚好放下也算', () => {
  const surface = { width: 160, height: 37 };
  const flipped = annotationCaptionPlacement([85, 18], surface);
  expect(flipped).toEqual({ left: true, below: true });
  expect(annotationCaptionPlacement([78, 19], surface, flipped)).toEqual({ left: false, below: false });
});

it('两侧都放不下时保留中心区域的方向，靠近边缘才切换', () => {
  const surface = { width: 120, height: 30 };
  const initial = annotationCaptionPlacement([60, 15], surface);
  expect(initial).toEqual({ left: false, below: false });
  const flipped = annotationCaptionPlacement([70, 12], surface, initial);
  expect(flipped).toEqual({ left: true, below: true });
  expect(annotationCaptionPlacement([60, 15], surface, flipped)).toEqual(flipped);
});
