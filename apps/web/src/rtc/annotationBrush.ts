import { computed, ref, watch } from 'vue';
import { readAvatarTint } from '../profile/avatarTint';

export const DEFAULT_ANNOTATION_COLOR = '#fff0a3';
export const ANNOTATION_WIDTHS = [3, 5, 8, 12] as const;
export type AnnotationWidth = typeof ANNOTATION_WIDTHS[number];
export const ANNOTATION_MODES = [
  { id: 'fade', label: '淡出', title: '让自己的现有和后续笔迹自动淡出' },
  { id: 'keep', label: '保留', title: '保留自己的现有和后续笔迹' },
] as const;
export type AnnotationMode = typeof ANNOTATION_MODES[number]['id'];
export const ANNOTATION_MIN_HOLD_MS = 2_000;
export const ANNOTATION_HUE_SATURATION = 80;
export const ANNOTATION_HUE_LIGHTNESS = 66;
const COLOR_PREFERENCE = 'lycansync.annotation-color';
const WIDTH_PREFERENCE = 'lycansync.annotation-width';

export function normalizeAnnotationColor(value: unknown) {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : undefined;
}

export function annotationColorHue(color: string) {
  const red = parseInt(color.slice(1, 3), 16);
  const green = parseInt(color.slice(3, 5), 16);
  const blue = parseInt(color.slice(5, 7), 16);
  const brightest = Math.max(red, green, blue);
  const range = brightest - Math.min(red, green, blue);
  if (!range) return undefined;
  const sector = brightest === red ? (green - blue) / range
    : brightest === green ? 2 + (blue - red) / range : 4 + (red - green) / range;
  return (Math.round(sector * 60) + 360) % 360;
}

export function annotationColorAtHue(hue: number) {
  const lightness = ANNOTATION_HUE_LIGHTNESS / 100;
  const chroma = (ANNOTATION_HUE_SATURATION / 100) * Math.min(lightness, 1 - lightness);
  return '#' + [0, 8, 4].map((offset) => {
    const sector = (offset + hue / 30) % 12;
    const channel = lightness - chroma * Math.max(-1, Math.min(sector - 3, 9 - sector, 1));
    return Math.round(channel * 255).toString(16).padStart(2, '0');
  }).join('');
}

export function useAnnotationBrush(avatar?: () => string) {
  const fallbackAvatarColor = annotationColorAtHue(annotationColorHue(DEFAULT_ANNOTATION_COLOR)!);
  const avatarColor = ref(fallbackAvatarColor);
  const width = ref<AnnotationWidth>(5);
  const mode = ref<AnnotationMode>('fade');
  const tool = ref<'brush' | 'eraser'>('brush');
  const selected = ref<string>();
  try {
    selected.value = normalizeAnnotationColor(globalThis.localStorage?.getItem(COLOR_PREFERENCE));
    const savedWidth = Number(globalThis.localStorage?.getItem(WIDTH_PREFERENCE));
    width.value = ANNOTATION_WIDTHS.find(size => size === savedWidth) ?? width.value;
  } catch { /* 浏览器可能禁用本地设置，画笔仍可在当前会话中使用。 */ }
  watch(width, size => {
    try { globalThis.localStorage?.setItem(WIDTH_PREFERENCE, String(size)); }
    catch { /* 当前会话已使用选定的粗细。 */ }
  });
  const current = computed(() => selected.value ?? avatarColor.value);

  if (avatar) watch(avatar, (src, _, onCleanup) => {
    avatarColor.value = fallbackAvatarColor;
    if (!src) return;
    const image = new Image();
    image.referrerPolicy = 'no-referrer';
    image.crossOrigin = 'anonymous';
    image.onload = () => {
      const tint = readAvatarTint(image, 'brush');
      const hue = tint && annotationColorHue(tint);
      if (typeof hue === 'number') avatarColor.value = annotationColorAtHue(hue);
    };
    image.src = src;
    onCleanup(() => { image.onload = null; });
  }, { immediate: true });

  function select(color?: string) {
    const normalized = normalizeAnnotationColor(color);
    if (color !== undefined && !normalized) return;
    selected.value = normalized;
    try {
      if (normalized) globalThis.localStorage?.setItem(COLOR_PREFERENCE, normalized);
      else globalThis.localStorage?.removeItem(COLOR_PREFERENCE);
    } catch { /* 当前会话已使用选定的颜色。 */ }
  }

  return { current, selected, avatarColor, width, mode, tool, select };
}
