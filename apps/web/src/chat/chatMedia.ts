import type { ChatAttachment } from './chatApi';

export const CHAT_IMAGE_CACHE_LIMIT = 32 * 1024 * 1024;
export const CHAT_STICKER_SIZE = 96;

export function formatAttachmentSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  const unit = bytes < 1024 ** 2 ? 'KiB' : 'MiB';
  const value = bytes / (unit === 'KiB' ? 1024 : 1024 ** 2);
  return value.toLocaleString(undefined, { maximumFractionDigits: 2 }) + ' ' + unit;
}

export type ChatMediaKind = 'image' | 'video' | 'audio';

const formats: Record<string, { kind: ChatMediaKind; contentType: string }> = {
  png: { kind: 'image', contentType: 'image/png' },
  jpg: { kind: 'image', contentType: 'image/jpeg' },
  jpeg: { kind: 'image', contentType: 'image/jpeg' },
  gif: { kind: 'image', contentType: 'image/gif' },
  webp: { kind: 'image', contentType: 'image/webp' },
  avif: { kind: 'image', contentType: 'image/avif' },
  avi: { kind: 'video', contentType: 'video/x-msvideo' },
  mp4: { kind: 'video', contentType: 'video/mp4' },
  webm: { kind: 'video', contentType: 'video/webm' },
  mov: { kind: 'video', contentType: 'video/quicktime' },
  m4v: { kind: 'video', contentType: 'video/mp4' },
  mkv: { kind: 'video', contentType: 'video/x-matroska' },
  '3gp': { kind: 'video', contentType: 'video/3gpp' },
  mp3: { kind: 'audio', contentType: 'audio/mpeg' },
  m4a: { kind: 'audio', contentType: 'audio/mp4' },
  ogg: { kind: 'audio', contentType: 'audio/ogg' },
  wav: { kind: 'audio', contentType: 'audio/wav' },
  flac: { kind: 'audio', contentType: 'audio/flac' },
};

export function chatFileFormat(name = '', contentType?: string) {
  const extension = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  if (extension) return formats[extension] ?? null;
  return Object.values(formats).find(format => format.contentType === contentType) ?? null;
}

export function isEmptyChatImage(file: File) {
  return file.size === 0 && (file.type.startsWith('image/') || chatFileFormat(file.name)?.kind === 'image');
}

export function chatMediaFormat(attachment: ChatAttachment) {
  // 旧版可能把空截图存成普通文件，保留记录但不再请求缩略图或复制空图。
  if (attachment.byteSize === 0) return null;
  // 普通文件接口统一返回 octet-stream，只按最后一个扩展名提供预览入口。
  return chatFileFormat(attachment.fileName, attachment.contentType);
}

// 图片、动图和视频采用相同的原始比例与聊天区域尺寸上限。
export function chatMediaFrameStyle(width: number, height: number) {
  return {
    width: `${Math.min(420, width, 340 * width / height)}px`,
    maxHeight: `${Math.min(height, 340)}px`,
    aspectRatio: `${width} / ${height}`,
  };
}
