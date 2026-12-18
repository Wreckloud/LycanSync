<script setup lang="ts">
import { onScopeDispose, ref, watch } from 'vue';
import { androidChat } from '../androidChat';
import { authRequest, type AuthUser } from '../auth/authApi';
import { pairingImage } from '../auth/pairingQr';
import { usePairingMotion } from '../auth/usePairingMotion';
import InlineFeedback from './InlineFeedback.vue';

interface Pairing {
  serverName: string;
  code: string;
  checkCode: string;
  proof: string;
  expiresAt: string;
}

const emit = defineEmits<{ cancel: []; paired: [result: { sessionToken?: string; user: AuthUser }] }>();
const name = ref(androidChat ? '我的设备' : '我的电脑');
const pairing = ref<Pairing | null>(null);
const busy = ref(false);
const error = ref('');
const request = new AbortController();
// 生成期间先占好正方形位置，失败或过期才收起。
const qrImage = ref<string | null>(null);
const stage = ref<HTMLElement | null>(null);
usePairingMotion(stage, () => !pairing.value ? 'name' : qrImage.value === '' ? 'manual' : 'qr');

watch(pairing, async (offer, _, onCleanup) => {
  qrImage.value = null;
  if (!offer) return;
  let active = true;
  const expiry = window.setTimeout(() => {
    active = false;
    qrImage.value = '';
  }, Date.parse(offer.expiresAt) - Date.now());
  onCleanup(() => { active = false; window.clearTimeout(expiry); });
  try {
    const image = await pairingImage(offer.code);
    if (active) qrImage.value = image;
  } catch {
    if (active) {
      qrImage.value = '';
      error.value = '无法显示二维码，请在原设备输入配对码。';
    }
  }
});

async function submit() {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    if (!pairing.value) {
      pairing.value = await authRequest<Pairing>('devices/start', 'POST', { deviceName: name.value.trim() }, request.signal);
    } else {
      const result = await authRequest<{ sessionToken?: string; user: AuthUser }>(
        'devices/exchange', 'POST', { proof: pairing.value.proof }, request.signal);
      pairing.value = null;
      if (!request.signal.aborted) emit('paired', result);
    }
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : '配对未完成，请重试。';
  } finally { busy.value = false; }
}

async function cancel() {
  if (busy.value) return;
  if (pairing.value) {
    busy.value = true;
    try {
      await authRequest('devices/cancel', 'POST', { proof: pairing.value.proof }, request.signal);
    } catch (reason) {
      error.value = reason instanceof Error ? reason.message : '无法确认取消结果，请在原设备检查登录设备。';
      pairing.value = null;
      return;
    } finally { busy.value = false; }
  }
  emit('cancel');
}

onScopeDispose(() => request.abort());
</script>

<template>
  <section class="auth-card pairing-card">
    <h1>用其他设备登录</h1>
    <form ref="stage" @submit.prevent="submit" @keydown.esc.stop="cancel">
      <template v-if="pairing">
        <p>在已登录 {{ pairing.serverName }} 的设备上打开「账号设置 → 管理设备」，{{ qrImage !== '' ? '扫码或' : '' }}输入下方配对码。</p>
        <div v-if="qrImage !== ''" class="pair-qr">
          <img v-if="qrImage" :src="qrImage" alt="设备配对二维码" draggable="false" />
        </div>
        <strong class="pair-code">{{ pairing.code.slice(0, 4) }} {{ pairing.code.slice(4) }}</strong>
        <p>两边的核对码都为 <strong>{{ pairing.checkCode }}</strong> 时再确认。请勿将配对码发给他人。</p>
        <p>配对码将在 {{ new Date(pairing.expiresAt).toLocaleTimeString('zh-CN') }} 失效。</p>
      </template>
      <template v-else>
        <p>原设备会保留登录。请给这台设备起个容易辨认的名字。</p>
        <label for="pair-device-name">设备名称</label>
        <input id="pair-device-name" v-model="name" maxlength="40" required autocomplete="off" :disabled="busy" />
      </template>
      <InlineFeedback :message="error" :pending="busy ? '正在处理…' : ''" />
      <footer class="card-actions">
        <button type="button" class="settings-button" :disabled="busy" @click="cancel">{{ pairing ? '取消配对' : '返回' }}</button>
        <button type="submit" class="confirm-button card-actions-end" :disabled="busy || !name.trim()">{{ pairing ? '已确认，登录' : '获取配对码' }}</button>
      </footer>
    </form>
  </section>
</template>

<style scoped>
.pairing-card { width: min(460px, 100%); }
.pairing-card form { display: grid; grid-auto-rows: max-content; overflow: clip; gap: 12px; margin-top: 16px; }
.pairing-card form p { margin: 0; line-height: 1.65; }
.pair-qr { justify-self: center; width: min(200px, 100%); aspect-ratio: 1; }
.pair-qr img { display: block; width: 100%; image-rendering: pixelated; animation: group-content-reveal var(--motion-surface-duration) var(--motion-ease); }
.pair-code { text-align: center; font-size: 32px; letter-spacing: 4px; font-variant-numeric: tabular-nums; }
</style>
