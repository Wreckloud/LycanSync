<script setup lang="ts">
import { onScopeDispose, ref } from 'vue';
import { authRequest } from '../../auth/authApi';
import InlineFeedback from '../InlineFeedback.vue';

defineProps<{ reason: string; blocked?: boolean }>();
const message = ref('');
const saving = ref(false);
const error = ref('');
const notice = ref('');
const request = new AbortController();
onScopeDispose(() => request.abort());

async function submit() {
  if (!message.value.trim() || saving.value) return;
  saving.value = true;
  error.value = notice.value = '';
  try {
    await authRequest('appeal', 'PUT', { message: message.value.trim() }, request.signal);
    notice.value = '已提交给服主。';
    message.value = '';
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '申诉提交失败，请重试。';
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <form class="settings-section settings-block" @submit.prevent="submit">
    <h2>账号已限制使用</h2>
    <p>限制原因 · {{ reason }}</p>
    <p>仍可查看历史{{ blocked ? '，附件下载已暂停' : '和下载附件' }}。仅服主可查看申诉，重新提交会替换上一条。</p>
    <label class="settings-field">申诉说明<input v-model="message" maxlength="300" :disabled="saving" required /></label>
    <div class="settings-action-row">
      <InlineFeedback :message="error" :status="notice" />
      <button class="settings-button" :disabled="saving || !message.trim()">提交申诉</button>
    </div>
  </form>
</template>

<style scoped>
form { overflow-wrap: anywhere; }
</style>
