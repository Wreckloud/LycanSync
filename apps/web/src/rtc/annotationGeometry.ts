export type StrokePoint = readonly [x: number, y: number];
export type StrokeStyle = 'original' | 'smooth';
export const ANNOTATION_FADE_MS = 1000;
export const ANNOTATION_CAPTION_HOLD_MS = 600;
export const ANNOTATION_CAPTION_GAP = 4;
export type AnnotationCaptionPlacement = { left: boolean; below: boolean };

// 以 1080p 画面的长边为基准，不能用视频分辨率，观看者可能收到不同清晰度的流。
export function annotationScale(width: number, height: number) {
  return Math.max(width, height) / 1920;
}

export function annotationCaptionScale(width: number, height: number) {
  return Math.max(.75, Math.min(1, Math.max(width, height) / 960));
}

function useOppositeSide(preferred: number, opposite: number, size: number, wasOpposite = false): boolean {
  const required = size + ANNOTATION_CAPTION_GAP;
  const preferredFits = preferred >= required;
  const oppositeFits = opposite >= required;
  if (preferredFits !== oppositeFits) return oppositeFits;
  if (preferredFits) return wasOpposite;

  // 两侧都放不下时，保留中间 10% 的缓冲区，避免笔尖在中心附近移动时反复换边。
  const edge = (preferred + opposite) * .45;
  return wasOpposite ? opposite >= edge : preferred < edge;
}

export function annotationCaptionPlacement([x, y]: StrokePoint, surface: { width: number; height: number },
  previous?: AnnotationCaptionPlacement, size?: { width: number; height: number }): AnnotationCaptionPlacement {
  const scale = annotationCaptionScale(surface.width, surface.height);
  return {
    left: useOppositeSide(surface.width - x, x, size?.width ?? 104 * scale, previous?.left),
    below: useOppositeSide(y, surface.height - y, size?.height ?? 20 * scale, previous?.below),
  };
}

const sharpCornerCosine = .65;
const maxCornerInset = 4;

export function annotationPath(points: readonly StrokePoint[], style: StrokeStyle = 'smooth'): string {
  const first = points[0];
  if (!first) return '';
  const start = `M${first.join(',')}`;
  if (points.length === 1) return `${start}L${first.join(',')}`;
  if (style === 'original') return `${start}L${points.slice(1).map(point => point.join(',')).join(' ')}`;

  let path = start;
  for (let index = 1; index < points.length - 1; index++) {
    const before = points[index - 1]!;
    const corner = points[index]!;
    const after = points[index + 1]!;
    const inX = corner[0] - before[0];
    const inY = corner[1] - before[1];
    const outX = after[0] - corner[0];
    const outY = after[1] - corner[1];
    const incoming = Math.hypot(inX, inY);
    const outgoing = Math.hypot(outX, outY);
    const span = incoming * outgoing;
    const cross = Math.abs(inX * outY - inY * outX);
    if (incoming < .02 || outgoing < .02 || cross <= .02 * span || inX * outX + inY * outY < sharpCornerCosine * span) {
      path += `L${corner.join(',')}`;
      continue;
    }
    // Keep enough straight segment on both sides so adjoining rounds cannot overlap.
    const inset = Math.min(maxCornerInset, incoming * .4, outgoing * .4);
    const enterX = (corner[0] - inX * inset / incoming).toFixed(2);
    const enterY = (corner[1] - inY * inset / incoming).toFixed(2);
    const exitX = (corner[0] + outX * inset / outgoing).toFixed(2);
    const exitY = (corner[1] + outY * inset / outgoing).toFixed(2);
    path += `L${enterX},${enterY}Q${corner.join(',')} ${exitX},${exitY}`;
  }
  return `${path}L${points.at(-1)!.join(',')}`;
}
