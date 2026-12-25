const stickerCatalog = [
  ['tears', '流泪'], ['laugh', '大笑'], ['cheer', '庆祝'], ['heart', '比心'],
  ['confused', '疑惑'], ['shocked', '震惊'], ['peek', '探头'], ['facepalm', '捂脸'],
  ['speechless', '无语'], ['sad', '委屈'], ['angry', '生气'], ['rest', '躺平'],
  ['ok', '收到'],
].map(([id, name]) => ({ id, name, source: '/stickers/' + id + '.png' }));

// 「收到」只用于显示历史消息和旧客户端发来的贴纸，不再提供选择或粘贴发送。
export const stickers = stickerCatalog.filter(sticker => sticker.id !== 'ok');
export type ChatSticker = typeof stickers[number];

export function findSticker(id?: string | null) {
  return stickerCatalog.find(sticker => sticker.id === id);
}

export function stickerLabel(id?: string | null) {
  return '[' + (findSticker(id)?.name ?? '未知贴纸') + ']';
}

// Chromium 的粘贴事件不提供自定义 MIME。富文本和 PNG 都是同一张图片，只有本地目录中的 ID 能还原为贴纸。
export function pastedSticker(clipboard: DataTransfer) {
  if (clipboard.files.length !== 1 || clipboard.files[0].type !== 'image/png') return;
  const match = /<img\s+data-lycansync-sticker="([a-z]{1,32})"\s+src="data:image\/png;base64,/.exec(clipboard.getData('text/html'));
  if (match) return stickers.find(sticker => sticker.id === match[1]);
}
