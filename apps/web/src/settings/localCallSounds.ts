import { openDB, type DBSchema } from 'idb';
import { ENTRANCE_SOUND_MAX_BYTES, ENTRANCE_SOUND_MAX_DURATION_SECONDS, isSupportedEntranceSoundType } from '../rtc/entranceSound';

interface LocalSoundLibrary extends DBSchema {
  clips: { key: [string, string]; value: Blob };
}

// 用户导入的原件不能随聊天缓存一起清理。按账号和文件名索引，列目录时不加载音频。
async function library() {
  return openDB<LocalSoundLibrary>('lycansync-local-sounds', 1, {
    upgrade(db) { db.createObjectStore('clips'); },
  });
}

export async function listLocalSounds(userId: string) {
  const db = await library();
  try {
    const keys = await db.getAllKeys('clips', IDBKeyRange.bound([userId], [userId, []]));
    return keys.map(([, name]) => name);
  } finally { db.close(); }
}

export async function localSoundBytes(userId: string, name: string) {
  const db = await library();
  try {
    const file = await db.get('clips', [userId, name]);
    if (!file) throw new Error('localSoundUnavailable');
    return file.arrayBuffer();
  } finally { db.close(); }
}

export async function importLocalSound(userId: string, file: File) {
  if (!isSupportedEntranceSoundType(file.type) || !file.size || file.size > ENTRANCE_SOUND_MAX_BYTES)
    throw new Error('请选择不超过 512 KB 的 MP3、OGG、WAV 或 WebM 音频。');
  const bytes = await file.arrayBuffer();
  const buffer = await new OfflineAudioContext(1, 1, 48000).decodeAudioData(bytes.slice(0))
    .catch(() => { throw new Error('无法解码，请换一个音频文件。'); });
  if (buffer.duration > ENTRANCE_SOUND_MAX_DURATION_SECONDS) throw new Error('请选择不超过 5 秒的音频。');
  const audible = Array.from({ length: buffer.numberOfChannels }, (_, index) => buffer.getChannelData(index))
    .some(channel => channel.some(sample => Math.abs(sample) >= 0.000001));
  if (!audible) throw new Error('这段音频没有声音，请换一个文件。');
  const db = await library();
  try {
    await db.add('clips', new Blob([bytes], { type: file.type }), [userId, file.name]);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'ConstraintError') throw new Error('已有同名提示音，请先修改文件名。');
    throw new Error('无法保存提示音，请检查本机存储空间。');
  } finally { db.close(); }
}

export async function removeLocalSound(userId: string, name: string) {
  const db = await library();
  try { await db.delete('clips', [userId, name]); }
  finally { db.close(); }
}
