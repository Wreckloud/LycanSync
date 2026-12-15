const MAX_COMPRESSED_OUTPUT_BYTES = 2 * 1024 * 1024;

async function encodeImage(source: ImageBitmap, type: string) {
  const longest = Math.max(source.width, source.height);
  const widths = [2560, 2048, 1600].map(edge => Math.min(edge, longest));
  const canvas = new OffscreenCanvas(1, 1);
  const context = canvas.getContext('2d');
  if (!context) return null;
  for (const edge of new Set(widths)) {
    const scale = edge / longest;
    canvas.width = Math.max(1, Math.round(source.width * scale));
    canvas.height = Math.max(1, Math.round(source.height * scale));
    context.imageSmoothingQuality = 'high';
    context.drawImage(source, 0, 0, canvas.width, canvas.height);
    for (const quality of type === 'image/png' ? [undefined] : [0.9, 0.82, 0.74]) {
      const blob = await canvas.convertToBlob({ type, quality });
      if (blob.size > 0 && blob.size <= MAX_COMPRESSED_OUTPUT_BYTES) {
        return { blob, width: canvas.width, height: canvas.height };
      }
    }
  }
  return null;
}

self.onmessage = async ({ data }: MessageEvent<{ source: ImageBitmap; type: string }>) => {
  try {
    self.postMessage(await encodeImage(data.source, data.type));
  } catch {
    // 编码不可用时让草稿保留原文件。
    self.postMessage(null);
  } finally {
    data.source.close();
  }
};
