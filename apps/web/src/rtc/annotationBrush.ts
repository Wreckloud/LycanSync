import { computed, ref, watch } from 'vue';
import { readAvatarTint } from '../profile/avatarTint';

export const DEFAULT_ANNOTATION_COLOR = '#fff0a3';
const COLOR_PREFERENCE = 'lycansync.annotation-color';

export function normalizeAnnotationColor(value: unknown) {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : undefined;
}

export function useAnnotationBrush(avatar?: () => string) {
  const avatarColor = ref(DEFAULT_ANNOTATION_COLOR);
  const selected = ref<string>();
  try { selected.value = normalizeAnnotationColor(globalThis.localStorage?.getItem(COLOR_PREFERENCE)); }
  catch { /* 浏览器可能禁用本地设置，笔色仍可在当前会话中使用。 */ }
  const current = computed(() => selected.value ?? avatarColor.value);

  if (avatar) watch(avatar, (src, _, onCleanup) => {
    avatarColor.value = DEFAULT_ANNOTATION_COLOR;
    if (!src) return;
    const image = new Image();
    image.referrerPolicy = 'no-referrer';
    image.crossOrigin = 'anonymous';
    image.onload = () => { avatarColor.value = readAvatarTint(image, 'brush') ?? DEFAULT_ANNOTATION_COLOR; };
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

  return { current, selected, avatarColor, select };
}
