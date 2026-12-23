import { stickerLabel } from './chatStickers';
import { chatFileFormat } from './chatMedia';

export interface ChatMessagePreview {
  messageId: string;
  senderNickname: string;
  type: 'TEXT' | 'STICKER' | 'IMAGE' | 'FILE';
  content?: string;
  fileName?: string;
}

function singleLine(text: string, limit: number) {
  const characters = Array.from(text.replace(/[\u202a-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim());
  return characters.length > limit ? characters.slice(0, limit - 1).join('') + '…' : characters.join('');
}

export function chatNotificationText(preview?: ChatMessagePreview) {
  if (!preview?.senderNickname) return;
  const sender = singleLine(preview.senderNickname, 32);
  const { type, content, fileName } = preview;
  let text: string;
  if (type === 'TEXT') text = content ?? '';
  else if (type === 'STICKER') text = stickerLabel(content);
  else if (type === 'IMAGE') text = '[图片] ' + (content ?? '');
  else if (type === 'FILE' && fileName) {
    const label = chatFileFormat(fileName)?.kind === 'video' ? '[视频]' : '[文件] ' + fileName;
    text = content ? label + ' ' + content : label;
  } else return;
  const summary = singleLine(text, 120);
  if (sender && summary) return sender + '：' + summary;
}
