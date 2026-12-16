import { readonly, ref } from 'vue';

const key = 'lycansync.own-messages-right.v1';
const enabled = ref(false);
const error = ref('');

try { enabled.value = localStorage.getItem(key) === 'true'; }
catch { error.value = '无法读取聊天布局设置。'; }

export const ownMessagesRight = readonly(enabled);
export const chatLayoutError = readonly(error);

export function setOwnMessagesRight(value: boolean) {
  enabled.value = value;
  error.value = '';
  try { localStorage.setItem(key, String(value)); }
  catch { error.value = '本次修改已生效，但未能保存。'; }
}
