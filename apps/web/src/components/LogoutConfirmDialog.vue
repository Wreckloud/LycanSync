<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import InlineFeedback from './InlineFeedback.vue';
import { useBackdropDismiss } from './useBackdropDismiss';
import { keepDialogFocus } from './dialogFocus';

const props = defineProps<{ administrator: boolean; serverLoginRequired?: boolean; busy: boolean; error: string; mode?: 'logout' | 'remove' }>();
const removing = computed(() => props.mode === 'remove');
const action = computed(() => props.serverLoginRequired ? '我能登录服务器，继续清除' : removing.value ? '清除登录信息' : '退出登录');
const emit = defineEmits<{ cancel: []; confirm: [] }>();
const dialog = ref<HTMLElement | null>(null);
const backdropEvents = useBackdropDismiss(cancel);

function cancel() { if (!props.busy) emit('cancel'); }
function confirm() { if (!props.busy) emit('confirm'); }

onMounted(() => dialog.value?.focus());
// 核对期间按钮禁用会丢失焦点，第二次确认仍应能用 Esc 取消。
watch(() => props.serverLoginRequired, required => { if (required) dialog.value?.focus(); }, { flush: 'post' });
</script>

<template>
  <div class="dialog-backdrop" v-on="backdropEvents" @keydown.esc.stop="cancel">
    <section ref="dialog" class="dialog-panel logout-confirm-dialog" role="dialog" aria-modal="true"
      aria-labelledby="logout-confirm-title" aria-describedby="logout-confirm-description" tabindex="-1" @keydown="keepDialogFocus">
      <header><h2 id="logout-confirm-title">{{ removing ? '从此设备移除账号？' : '退出当前账号？' }}</h2><p v-if="!removing">回到登录页，保留本机凭据。</p></header>
      <p v-if="serverLoginRequired" id="logout-confirm-description">尚未设置恢复密码，也没有可用的 QQ 登录。清除后需要在服务器终端生成登录链接。如果无法操作服务器，请取消并先设置恢复密码。</p>
      <p v-else-if="removing" id="logout-confirm-description">{{ administrator
        ? '清除后，可在服务器终端生成登录链接，也可使用已设置的恢复密码或已绑定的 QQ 登录。'
        : '清除后，再次登录需要服主提供的恢复链接或已绑定的登录方式。' }}</p>
      <p v-else id="logout-confirm-description">退出后将结束通话、共享和远控，保存正在录制的录像与诊断记录。</p>
      <footer class="card-actions">
        <button type="button" :disabled="busy" @click="cancel">取消</button>
        <InlineFeedback class="card-feedback" :message="error" :pending="busy ? '正在处理…' : ''" />
        <button type="button" class="confirm-button card-actions-end" :disabled="busy" @click="confirm">{{ action }}</button>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.logout-confirm-dialog > p { margin: 16px 0; color: var(--muted); }
</style>
