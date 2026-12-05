export type StrokePoint = readonly [x: number, y: number];
export type StrokeStyle = 'original' | 'smooth';
export const ANNOTATION_FADE_MS = 1000;
export const ANNOTATION_CAPTION_HOLD_MS = 600;
export const ANNOTATION_CAPTION_GAP = 4;
export type AnnotationCaptionPlacement = { left: boolean; below: boolean };

const defaultCaptionSize = { width: 104, height: 20 };

export function annotationCaptionPlacement([x, y]: StrokePoint, surface: { width: number; height: number },
  previous?: AnnotationCaptionPlacement, size = defaultCaptionSize): AnnotationCaptionPlacement {
  // Leave room between the two edge zones, including on narrow tiles.
  const horizontalEdge = Math.min(size.width + ANNOTATION_CAPTION_GAP, surface.width * .45);
  const verticalEdge = Math.min(size.height + ANNOTATION_CAPTION_GAP, surface.height * .45);
  return {
    left: previous?.left ? x >= horizontalEdge : surface.width - x < horizontalEdge,
    below: previous?.below ? surface.height - y >= verticalEdge : y < verticalEdge,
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
