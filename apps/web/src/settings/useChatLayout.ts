import { ref } from 'vue';

export function useChatLayout(userId: string) {
  const key = `lycansync.chat-actions-right.v1.${userId}`;
  const actionsOnRight = ref(false);
  const error = ref('');
  try {
    actionsOnRight.value = localStorage.getItem(key) === 'true';
  } catch {
    error.value = '无法读取聊天布局，已使用默认布局。';
  }

  function setActionsOnRight(enabled: boolean) {
    actionsOnRight.value = enabled;
    error.value = '';
    try { localStorage.setItem(key, String(enabled)); }
    catch { error.value = '本次修改已生效，但未能保存。'; }
  }

  return { actionsOnRight, setActionsOnRight, error };
}
