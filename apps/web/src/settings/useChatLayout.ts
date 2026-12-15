import { ref } from 'vue';

export function useChatLayout(userId: string) {
  const key = `lycansync.chat-actions-right.v1.${userId}`;
  const stickerKey = `lycansync.chat-stickers.v1.${userId}`;
  const actionsOnRight = ref(false);
  const stickersEnabled = ref(false);
  const error = ref('');
  const stickerError = ref('');
  try {
    actionsOnRight.value = localStorage.getItem(key) === 'true';
  } catch {
    error.value = '无法读取聊天布局，已使用默认布局。';
  }
  try {
    stickersEnabled.value = localStorage.getItem(stickerKey) === 'true';
  } catch {
    stickerError.value = '无法读取贴纸设置，暂未开启聊天贴纸。';
  }

  function setActionsOnRight(enabled: boolean) {
    actionsOnRight.value = enabled;
    error.value = '';
    try { localStorage.setItem(key, String(enabled)); }
    catch { error.value = '本次修改已生效，但未能保存。'; }
  }

  function setStickersEnabled(enabled: boolean) {
    stickersEnabled.value = enabled;
    stickerError.value = '';
    try { localStorage.setItem(stickerKey, String(enabled)); }
    catch { stickerError.value = '本次修改已生效，但未能保存。'; }
  }

  return { actionsOnRight, setActionsOnRight, error, stickersEnabled, setStickersEnabled, stickerError };
}
