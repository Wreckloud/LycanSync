<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import InlineFeedback from './InlineFeedback.vue';
import { useBackdropDismiss } from './useBackdropDismiss';
import { keepDialogFocus } from './dialogFocus';

const props = defineProps<{ administrator?: boolean; impact?: string; serverLoginRequired?: boolean; busy: boolean; error: string;
  mode?: 'logout' | 'remove'; deviceLogin?: 'link' | 'pair'; qqAvailable?: boolean }>();
const removing = computed(() => props.mode === 'remove');
const action = computed(() => props.serverLoginRequired ? '我能操作服务器，继续清除' : removing.value ? '清除登录凭据' : '退出登录');
const emit = defineEmits<{ cancel: []; confirm: [] }>();
const dialog = ref<HTMLElement | null>(null);
const backdropEvents = useBackdropDismiss(cancel);

function cancel() { if (!props.busy) emit('cancel'); }
function confirm() { if (!props.busy) emit('confirm'); }

function focusCancel() { dialog.value?.querySelector('button')?.focus(); }
onMounted(focusCancel);
watch(() => props.busy, busy => { if (!busy) focusCancel(); }, { flush: 'post' });
</script>

<template>
  <div class="dialog-backdrop" v-on="backdropEvents" @keydown.esc.stop="cancel">
    <section ref="dialog" class="dialog-panel dialog-confirm" role="dialog" aria-modal="true"
      aria-labelledby="logout-confirm-title" aria-describedby="logout-confirm-description" tabindex="-1" @keydown="keepDialogFocus">
      <header><h2 id="logout-confirm-title">{{ removing ? '清除本机登录凭据？' : '退出当前账号？' }}</h2></header>
      <p v-if="removing">同时清理本机的聊天缓存，保留服务器上的消息和你保存的文件。</p>
      <p v-if="deviceLogin && qqAvailable" id="logout-confirm-description">清除后可用已绑定的 QQ 登录。未绑定 QQ 时，{{ deviceLogin === 'pair' ? '请先确认还有其他已登录的设备可以配对。' : '需要新的登录链接。' }}</p>
      <p v-else-if="deviceLogin === 'pair'" id="logout-confirm-description">清除后需要其他已登录的设备确认，才能重新配对。请先确认还有一台设备可以登录。</p>
      <p v-else-if="deviceLogin === 'link'" id="logout-confirm-description">清除后需要新的登录链接，才能在这台设备上重新登录。</p>
      <p v-else-if="serverLoginRequired" id="logout-confirm-description">目前无法用 QQ 登录。清除后需要在服务器终端生成登录链接，才能重新登录。</p>
      <p v-else-if="removing" id="logout-confirm-description">{{ administrator
        ? '清除后，可在服务器终端生成登录链接，也可使用已绑定的 QQ 登录。'
        : '清除后，再次登录需要服主提供的恢复链接或已绑定的登录方式。' }}</p>
      <p v-else id="logout-confirm-description">{{ impact }}退出后回到登录页，保留本机凭据。</p>
      <footer class="card-actions">
        <button type="button" :disabled="busy" @click="cancel">取消</button>
        <InlineFeedback class="card-feedback" :message="error" :pending="busy ? '正在处理…' : ''" />
        <button type="button" class="confirm-button card-actions-end" :class="{ 'is-danger': removing }" :disabled="busy" @click="confirm">{{ action }}</button>
      </footer>
    </section>
  </div>
</template>
