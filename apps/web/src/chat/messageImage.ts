const MAX_COMPRESSED_SOURCE_BYTES = 10 * 1024 * 1024;
const MAX_COMPRESSED_OUTPUT_BYTES = 2 * 1024 * 1024;
const ACCEPTED_TYPES = new Set(['image/png', 'image/jpeg']);

export async function chatUploadImageThumbnail(file: File, signal: AbortSignal): Promise<string | undefined> {
  if (file.size > MAX_COMPRESSED_SOURCE_BYTES || signal.aborted) return;
  let image: ImageBitmap | undefined;
  try {
    image = await createImageBitmap(file, { imageOrientation: 'from-image' });
    if (signal.aborted || image.width * image.height > 40_000_000) return;
    const scale = Math.min(1, 240 / image.width, 136 / image.height);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const context = canvas.getContext('2d');
    if (!context) return;
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const base64 = canvas.toDataURL('image/jpeg', 0.65).split(',')[1];
    return base64 && base64.length <= Math.floor(16384 / 3) * 4 ? base64 : undefined;
  } catch {
    // 预览不可用时仍发送用户选定的文件。
    return undefined;
  } finally { image?.close(); }
}

export class ChatImageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChatImageError';
  }
}

export async function compressChatImage(file: File): Promise<File> {
  if (!ACCEPTED_TYPES.has(file.type)) throw new ChatImageError('目前仅支持 PNG 或 JPEG 图片。');
  if (file.size > MAX_COMPRESSED_SOURCE_BYTES) throw new ChatImageError('待压缩图片不能超过 10 MB。');
  if (file.type === 'image/png') {
    // APNG 的动画控制块位于首个图像块之前，Canvas 重绘会丢掉其余帧。
    const chunks = new DataView(await file.arrayBuffer());
    for (let offset = 8; offset + 12 <= chunks.byteLength; offset += 12 + chunks.getUint32(offset)) {
      const type = chunks.getUint32(offset + 4);
      if (type === 0x6163544c) throw new ChatImageError('跳过 APNG 优化以保留动画。'); // acTL
      if (type === 0x49444154) break; // IDAT
    }
  }
  let source: ImageBitmap;
  try {
    source = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    throw new ChatImageError('图片已损坏或无法读取。');
  }
  try {
    if (source.width <= 0 || source.height <= 0 || source.width * source.height > 40_000_000) {
      throw new ChatImageError('图片尺寸过大，请选择不超过 4000 万像素的图片。');
    }
    const outputType = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
    const widths = [2560, 2048, 1600].map((edge) => Math.min(edge, Math.max(source.width, source.height)));
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) throw new ChatImageError('当前设备无法处理图片。');
    for (const edge of [...new Set(widths)]) {
      const scale = edge / Math.max(source.width, source.height);
      canvas.width = Math.max(1, Math.round(source.width * scale));
      canvas.height = Math.max(1, Math.round(source.height * scale));
      context.imageSmoothingEnabled = true;
      context.imageSmoothingQuality = 'high';
      context.clearRect(0, 0, canvas.width, canvas.height);
      context.drawImage(source, 0, 0, canvas.width, canvas.height);
      for (const quality of outputType === 'image/png' ? [undefined] : [0.9, 0.82, 0.74]) {
        const blob = await canvasToBlob(canvas, outputType, quality);
        if (blob && blob.size > 0 && blob.size <= MAX_COMPRESSED_OUTPUT_BYTES) {
          return new File([blob], outputType === 'image/png' ? 'image.png' : 'image.jpg', { type: outputType });
        }
      }
    }
    throw new ChatImageError('图片无法压缩到 2 MB 以内。');
  } finally {
    source.close();
  }
}

export async function chatImageClipboardPng(blob: Blob, signal: AbortSignal): Promise<Blob> {
  signal.throwIfAborted();
  const image = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  try {
    signal.throwIfAborted();
    if (image.width * image.height > 40_000_000) throw new Error('原图尺寸过大，请下载原图。');
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('无法读取原图，请下载原图。');
    context.drawImage(image, 0, 0);
    const png = await canvasToBlob(canvas, 'image/png');
    signal.throwIfAborted();
    if (!png) throw new Error('无法读取原图，请下载原图。');
    return png;
  } finally { image.close(); }
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}
