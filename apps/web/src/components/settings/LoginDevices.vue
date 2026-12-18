<script setup lang="ts">
import { nextTick, onScopeDispose, ref } from 'vue';
import { X } from '@lucide/vue';
import { androidChat } from '../../androidChat';
import PairingScanner from './PairingScanner.vue';
import { ApiRequestError, authRequest } from '../../auth/authApi';
import { usePairingMotion } from '../../auth/usePairingMotion';
import { keepDialogFocus } from '../dialogFocus';
import { useBackdropDismiss } from '../useBackdropDismiss';
import InlineFeedback from '../InlineFeedback.vue';
import OwnerCommand from '../OwnerCommand.vue';

interface Device {
  id: string;
  deviceName: string | null;
  lastUsedAt: string | null;
  createdAt: string | null;
  current: boolean;
}
interface Preview {
  serverName: string;
  nickname: string;
  administrator?: boolean;
  // 旧版服务器用 owner 要求终端确认，升级前仍须保留命令入口。
  owner?: boolean;
  pairing: { id: string; deviceName: string; checkCode: string };
}

defineProps<{ disabled: boolean }>();
const dialog = ref<HTMLElement | null>(null);
const opener = ref<HTMLButtonElement | null>(null);
const visible = ref(false);
const devices = ref<Device[]>([]);
const target = ref<Device | 'others' | null>(null);
const preview = ref<Preview | null>(null);
const code = ref('');
const scanning = ref(false);
const command = ref('');
const busy = ref(false);
const loading = ref(false);
const error = ref('');
const status = ref('');
const backdrop = useBackdropDismiss(close);
usePairingMotion(dialog, () => scanning.value ? 'scan' : preview.value ? 'preview' : target.value ? 'remove' : 'list');
let request: AbortController | undefined;

function name(device: Device) {
  return device.deviceName || (device.createdAt ? '未命名设备' : '升级前的设备');
}

function reset() {
  scanning.value = false;
  error.value = '';
  status.value = '';
  code.value = '';
  command.value = '';
  preview.value = null;
  target.value = null;
}

function close() {
  if (busy.value) return;
  if (scanning.value) { cancelScan(); return; }
  if (preview.value || target.value) { reset(); return; }
  request?.abort();
  visible.value = false;
  reset();
  opener.value?.focus();
}

function startScan() {
  error.value = '';
  status.value = '';
  // 入口按钮即将卸载，保留弹窗焦点让外接键盘仍能取消扫码。
  dialog.value?.focus({ preventScroll: true });
  scanning.value = true;
}

function cancelScan(message = '') {
  scanning.value = false;
  error.value = message;
  dialog.value?.focus();
}

function scanned(value: string) {
  if (!visible.value || !scanning.value) return;
  code.value = value;
  // 相机已经停止。核对完成前保留取景区尺寸，避免中途闪回设备列表。
  void submit();
}

async function open() {
  visible.value = true;
  loading.value = true;
  devices.value = [];
  const current = request = new AbortController();
  await nextTick();
  dialog.value?.focus();
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const result = await authRequest<Device[]>('devices', 'GET', undefined, current.signal);
        if (!current.signal.aborted) devices.value = result;
        return;
      } catch (reason) {
        if (current.signal.aborted || attempt || (reason instanceof ApiRequestError && reason.status < 500)) throw reason;
      }
    }
  } catch (reason) {
    if (!current.signal.aborted) error.value = reason instanceof Error ? reason.message : '无法读取登录设备，请重新打开。';
  } finally { if (!current.signal.aborted) loading.value = false; }
}

async function submit() {
  if (busy.value || loading.value || !request) return;
  busy.value = true;
  error.value = '';
  status.value = '';
  const signal = request.signal;
  try {
    if (target.value) {
      const id = target.value === 'others' ? null : target.value.id;
      await authRequest(id ? 'devices/remove' : 'devices/remove-others', 'POST', id ? { id } : undefined, signal);
      devices.value = devices.value.filter(device => device.current || (id && device.id !== id));
      reset();
      status.value = id ? '已退出该设备。' : '已退出其他设备。';
    } else if (preview.value) {
      await authRequest('devices/approve', 'POST', { id: preview.value.pairing.id }, signal);
      reset();
      status.value = '已确认。请在新设备上点击「已确认，登录」。';
    } else {
      const result = await authRequest<Preview>('devices/preview', 'POST', { code: code.value }, signal);
      if (result.owner) {
        // 命令会在服务器终端执行，只允许两个标准 UUID 作为参数。
        const session = devices.value.find(device => device.current)?.id;
        const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        if (typeof session !== 'string' || !uuid.test(session)
            || typeof result.pairing.id !== 'string' || !uuid.test(result.pairing.id)) {
          throw new Error('配对申请或当前登录无效，请重新打开设备管理。');
        }
        command.value = 'sudo python3 install.py --confirm-device ' + result.pairing.id + ' ' + session;
      }
      preview.value = result;
    }
  } catch (reason) {
    if (!signal.aborted) error.value = reason instanceof Error ? reason.message : '操作未完成，请重试。';
  } finally {
    scanning.value = false;
    busy.value = false;
  }
  await nextTick();
  dialog.value?.focus();
}

onScopeDispose(() => { request?.abort(); reset(); });
</script>

<template>
  <div class="settings-action-row">
    <div><h3>登录设备</h3><small>添加新设备，或退出不再使用的设备。</small></div>
    <button ref="opener" class="settings-button settings-control" type="button" :disabled="disabled" @click="open">管理设备</button>
  </div>
  <div v-if="visible" class="dialog-backdrop" v-on="backdrop" @keydown.esc.stop="close">
    <form ref="dialog" class="login-devices" role="dialog" aria-modal="true" aria-label="登录设备"
      tabindex="-1" @keydown="keepDialogFocus" @submit.prevent="!scanning && submit()">
      <header>
        <h2>{{ scanning ? '扫码添加设备' : preview ? '确认添加设备' : target ? '确认退出' : '登录设备' }}</h2>
        <button v-if="!target && !preview && !scanning" type="button" class="dialog-close" :disabled="busy" @click="close">
          <X :size="16" aria-hidden="true" />关闭
        </button>
      </header>
      <PairingScanner v-if="androidChat && scanning" :checking="busy" @scanned="scanned" @cancel="cancelScan" />
      <template v-else-if="target">
        <p>{{ target === 'others' ? '其他设备将全部退出，尚未完成的配对也会取消。' : '「' + name(target) + '」将退出登录。' }}相关设备上的通话和共享会结束，此设备保留登录。</p>
      </template>
      <template v-else-if="preview">
        <p>允许「{{ preview.pairing.deviceName }}」登录 {{ preview.serverName }} 的账号「{{ preview.nickname }}」？</p>
        <strong class="check-code">核对码 {{ preview.pairing.checkCode }}</strong>
        <p>请确认两台设备上的核对码一致。新设备能查看聊天记录并以你的身份发送消息。</p>
        <template v-if="preview.owner">
          <p>新设备将以服主身份登录。请在服务器部署目录运行以下命令，核对服主和两台设备。确认无误后在终端输入 yes，再回到这里点击「允许登录」。</p>
          <OwnerCommand :command="command" />
        </template>
        <p v-else-if="preview.administrator">新设备也将拥有服主管理权限。请只允许自己的设备登录。</p>
      </template>
      <template v-else-if="devices.length">
        <div class="device-list">
          <div v-for="device in devices" :key="device.id" class="device-row">
            <div><strong>{{ name(device) }}{{ device.current ? '（本机）' : '' }}</strong>
              <small>{{ device.lastUsedAt ? '最近使用时间约为 ' + new Date(device.lastUsedAt).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' }) : '最近使用时间未知' }}</small>
            </div>
            <button v-if="!device.current" type="button" class="settings-button" :disabled="busy" @click="reset(); target = device">退出</button>
          </div>
        </div>
        <button v-if="devices.length > 1" type="button" class="settings-button others" :disabled="busy" @click="reset(); target = 'others'">退出其他设备</button>
        <label for="pair-code">添加设备</label>
        <p>在新设备选择「用其他设备登录」，获取配对码。</p>
        <button v-if="androidChat" type="button" class="settings-button" :disabled="busy" @click="startScan">扫码添加设备</button>
        <div class="device-row settings-field">
          <input id="pair-code" v-model="code" placeholder="8 位配对码" autocomplete="off" inputmode="numeric"
            pattern="[0-9]{8}" maxlength="8" :disabled="busy" required />
          <button type="submit" class="confirm-button" :disabled="busy || !/^[0-9]{8}$/.test(code)">核对设备</button>
        </div>
      </template>
      <InlineFeedback :message="error" :status="status" :pending="loading ? '正在读取设备…' : busy && !scanning ? '正在处理…' : ''" />
      <footer v-if="target || preview" class="card-actions">
        <button type="button" :disabled="busy" class="settings-button" @click="close">取消</button>
        <button type="submit" :disabled="busy" class="confirm-button card-actions-end">{{ target ? '确认退出' : '允许登录' }}</button>
      </footer>
    </form>
  </div>
</template>

<style scoped>
.login-devices { display: grid; grid-auto-rows: max-content; gap: 14px; width: min(460px, calc(100vw - 32px)); max-height: calc(100vh - 32px); overflow: auto; padding: 24px; border: 1px solid var(--border); border-radius: 8px; background: var(--panel); font-size: 14px; line-height: 1.6; overflow-wrap: anywhere; }
header, .device-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
h2 { font-size: 22px; margin: 0; }
p, small { margin: 0; display: block; color: var(--muted); }
label { font-weight: 600; border-top: 1px solid var(--border); padding-top: 14px; }
.device-list { max-height: 32vh; overflow: auto; }
.device-row { padding: 5px 0; }
.device-row.settings-field { display: flex; }
.login-devices button.confirm-button:not(:disabled) { background: var(--accent); border-color: var(--accent); }
.device-row input { flex: 1; min-width: 0; }
.device-row button { flex-shrink: 0; }
.others { justify-self: start; color: var(--danger); }
.check-code { font-size: 22px; letter-spacing: 2px; }
</style>
