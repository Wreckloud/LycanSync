<script setup lang="ts">
import { onScopeDispose, ref } from 'vue';
import { androidChat, parseAndroidAccessLink } from '../androidChat';
import type { EntryOffer } from '../auth/accountAccess';
import InlineFeedback from './InlineFeedback.vue';

const props = defineProps<{ label: string; disabled?: boolean; savedAccount?: boolean; ownerOnly?: boolean }>();
const checking = defineModel<boolean>('checking', { required: true });
const emit = defineEmits<{ offer: [offer: EntryOffer] }>();
const link = ref('');
const error = ref('');
let disposed = false;
onScopeDispose(() => { disposed = true; if (checking.value) checking.value = false; });

async function checkLink() {
  if (checking.value || props.disabled || props.savedAccount) return;
  checking.value = true;
  error.value = '';
  try {
    const offer = androidChat ? parseAndroidAccessLink(link.value) : await window.lycanDesktop!.parseAccessLink(link.value);
    if (disposed || props.savedAccount) return;
    if (props.ownerOnly && 'groupCode' in offer) {
      error.value = '这是群组邀请，请粘贴服务器终端生成的链接。';
      return;
    }
    link.value = '';
    emit('offer', offer);
  } catch (exception) {
    if (!disposed) error.value = exception instanceof Error
      ? exception.message.replace(/^Error invoking remote method 'auth:access:parse': Error: /, '')
      : '无法读取链接，请重新粘贴。';
  } finally { if (!disposed) checking.value = false; }
}
</script>

<template>
  <form @submit.prevent="checkLink">
    <label for="manual-access-link">{{ label }}</label>
    <div class="auth-input-row">
      <input v-model="link" type="text" required maxlength="2048" autocomplete="off" spellcheck="false"
        id="manual-access-link" :aria-describedby="savedAccount ? 'account-switch-feedback' : 'manual-access-feedback'"
        placeholder="粘贴完整链接" :disabled="checking || disabled || savedAccount" />
      <button type="submit" class="confirm-button" :disabled="checking || disabled || savedAccount">检查链接</button>
    </div>
    <InlineFeedback id="manual-access-feedback" :message="error"
      :status="savedAccount || ownerOnly || checking ? '' : '检查链接不会自动加入，你可以在下一步确认或取消。'" :pending="checking ? '正在检查…' : ''" />
  </form>
</template>
