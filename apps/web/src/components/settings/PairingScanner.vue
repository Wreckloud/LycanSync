<script setup lang="ts">
import { onMounted, onScopeDispose, ref } from 'vue';
import { loadPairingDecoder } from '../../androidChat';
import { readPairingCode } from '../../auth/pairingQr';
import { useLoadingHint } from '../useLoadingHint';

const props = defineProps<{ checking: boolean }>();
const showChecking = useLoadingHint(() => props.checking);
const emit = defineEmits<{ scanned: [code: string]; cancel: [message?: string] }>();
const video = ref<HTMLVideoElement | null>(null);
const ready = ref(false);
let stream: MediaStream | undefined;
let stopped = false;
let timeout: number;
let frame: number;

function stop() {
  stopped = true;
  window.clearTimeout(timeout);
  window.clearTimeout(frame);
  stream?.getTracks().forEach(track => track.stop());
  if (video.value) video.value.srcObject = null;
  stream = undefined;
}

function cancel(message?: string) {
  if (stopped) return;
  stop();
  emit('cancel', message);
}

function background() { cancel('扫码已停止。可重新扫码或输入配对码。'); }
function visibility() { if (document.hidden) background(); }

onMounted(async () => {
  const preview = video.value!;
  const unavailable = '无法使用相机，请检查相机权限或手动输入配对码。';
  if (!loadPairingDecoder || !navigator.mediaDevices?.getUserMedia || document.hidden) return cancel(unavailable);
  document.addEventListener('visibilitychange', visibility);
  window.addEventListener('lycan:scan-stop', background);
  window.addEventListener('pagehide', background);
  timeout = window.setTimeout(() => cancel('扫码已超时，相机已关闭。可重新扫码或输入配对码。'), 30_000);
  try {
    const { default: decode } = await loadPairingDecoder();
    if (stopped) return;
    const camera = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 640 }, height: { ideal: 480 } }, audio: false,
    });
    // 用户可能在系统权限框返回之前就已关闭扫码。
    if (stopped) {
      camera.getTracks().forEach(track => track.stop());
      return;
    }
    stream = camera;
    camera.getVideoTracks()[0].onended = () => cancel(unavailable);
    preview.srcObject = camera;
    await preview.play();
    if (stopped) return;
    ready.value = true;
    const canvas = document.createElement('canvas');
    const size = canvas.width = canvas.height = 384;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return cancel(unavailable);

    // 只识别预览框内的正方形区域。上一帧处理完再排下一帧，不保存照片。
    const scan = () => {
      if (stopped) return;
      const { videoWidth: w, videoHeight: h } = preview;
      const side = Math.min(w, h);
      if (side && preview.readyState >= 2) {
        try {
          context.drawImage(preview, (w - side) / 2, (h - side) / 2, side, side, 0, 0, size, size);
          const pixels = context.getImageData(0, 0, size, size);
          const result = decode(pixels.data, size, size, { inversionAttempts: 'dontInvert' });
          if (result) {
            const code = readPairingCode(result.data, window.location.origin);
            if (!code) return cancel('请扫描同一服务器的设备配对二维码。');
            stop();
            emit('scanned', code);
            return;
          }
        } catch {
          return cancel('无法识别二维码，请输入配对码。');
        }
      }
      frame = window.setTimeout(scan, 250);
    };
    scan();
  } catch { cancel(unavailable); }
});

onScopeDispose(() => {
  stop();
  document.removeEventListener('visibilitychange', visibility);
  window.removeEventListener('lycan:scan-stop', background);
  window.removeEventListener('pagehide', background);
});
</script>

<template>
  <video ref="video" muted playsinline aria-label="配对扫码预览" />
  <p>{{ showChecking ? '正在核对设备…' : ready ? '将新设备上的配对二维码放入取景框。' : '正在打开相机…' }}</p>
  <button type="button" class="settings-button" :disabled="checking" @click="cancel()">取消扫码</button>
</template>

<style scoped>
video { justify-self: center; width: min(100%, 320px, 48vh); aspect-ratio: 1; object-fit: cover; border-radius: 6px; background: #000; }
p { margin: 0; color: var(--muted); }
</style>
