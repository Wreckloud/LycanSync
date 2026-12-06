import { readonly, ref } from 'vue';

const preferenceKey = 'lycansync.desktop-chat-notifications.v1';
const enabled = ref(true);
const error = ref('');
try {
  enabled.value = localStorage.getItem(preferenceKey) !== 'false';
} catch {
  error.value = '无法读取桌面消息通知设置。';
}

export const desktopChatNotificationsEnabled = readonly(enabled);
export const desktopChatNotificationError = readonly(error);

export function setDesktopChatNotificationsEnabled(value: boolean) {
  enabled.value = value;
  error.value = '';
  try { localStorage.setItem(preferenceKey, String(value)); }
  catch { error.value = '本次修改已生效，但未能保存。'; }
}
