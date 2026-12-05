import { describe, expect, it } from 'vitest';
import { annotationPath } from './annotationGeometry';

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
