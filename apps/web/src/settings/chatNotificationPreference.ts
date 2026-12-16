import { readonly, ref } from 'vue';

const preferenceKey = 'lycansync.desktop-chat-notifications.v1';
const previewKey = 'lycansync.desktop-chat-preview.v1';
const hideOnMonitorKey = 'lycansync.hide-chat-preview-on-monitor.v1';
const enabled = ref(true);
const preview = ref(true);
const hideOnMonitor = ref(false);
const error = ref('');
try {
  enabled.value = localStorage.getItem(preferenceKey) !== 'false';
  preview.value = localStorage.getItem(previewKey) !== 'false';
  hideOnMonitor.value = localStorage.getItem(hideOnMonitorKey) === 'true';
} catch {
  preview.value = false;
  error.value = '无法读取桌面消息通知设置。';
}

export const desktopChatNotificationsEnabled = readonly(enabled);
export const desktopChatPreviewEnabled = readonly(preview);
export const hideChatPreviewOnMonitor = readonly(hideOnMonitor);
export const desktopChatNotificationError = readonly(error);

export function setDesktopChatNotificationsEnabled(value: boolean) {
  enabled.value = value;
  savePreference(preferenceKey, value);
}

export function setDesktopChatPreviewEnabled(value: boolean) {
  preview.value = value;
  savePreference(previewKey, value);
}

export function setHideChatPreviewOnMonitor(value: boolean) {
  hideOnMonitor.value = value;
  savePreference(hideOnMonitorKey, value);
}

function savePreference(key: string, value: boolean) {
  error.value = '';
  try { localStorage.setItem(key, String(value)); }
  catch { error.value = '本次修改已生效，但未能保存。'; }
}
