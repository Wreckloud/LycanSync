// 图标和竖向滑条使用同一滚动阈值，触控板的一串小增量累计为一档。
export function createVolumeWheel() {
  let pixels = 0;
  function reset() { pixels = 0; }
  function step(event: WheelEvent) {
    if (event.ctrlKey || event.shiftKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return 0;
    event.preventDefault();
    event.stopPropagation();
    const delta = event.deltaMode === 0 ? event.deltaY : Math.sign(event.deltaY) * 24;
    if (Math.sign(delta) !== Math.sign(pixels)) reset();
    pixels += delta;
    if (Math.abs(pixels) < 24) return 0;
    reset();
    return -Math.sign(delta);
  }
  return { reset, step };
}
