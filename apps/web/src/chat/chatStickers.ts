export const stickers = [
  ['ok', '收到'], ['laugh', '大笑'], ['cheer', '欢呼'], ['heart', '比心'],
  ['confused', '疑惑'], ['shocked', '震惊'], ['peek', '探头'], ['facepalm', '捂脸'],
  ['speechless', '无语'], ['sad', '委屈'], ['angry', '生气'], ['rest', '躺平'],
].map(([id, name]) => ({ id, name, source: '/stickers/' + id + '.png' }));

export type ChatSticker = typeof stickers[number];

export function findSticker(id?: string | null) {
  return stickers.find(sticker => sticker.id === id);
}

export function stickerLabel(id?: string | null) {
  return '[' + (findSticker(id)?.name ?? '未知贴纸') + ']';
}
