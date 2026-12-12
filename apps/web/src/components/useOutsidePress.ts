import { watch } from 'vue';

export function useOutsidePress(activeRoot: () => HTMLElement | null | undefined, close: () => void) {
  watch(activeRoot, (root, _, onCleanup) => {
    if (!root) return;
    const document = root.ownerDocument;
    const dismiss = (event: PointerEvent) => {
      if (!event.composedPath().includes(root)) close();
    };
    // 画布会阻止按下事件冒泡，在捕获阶段收起菜单，让同一次按下继续落笔。
    document.addEventListener('pointerdown', dismiss, true);
    onCleanup(() => document.removeEventListener('pointerdown', dismiss, true));
  });
}
