<script setup lang="ts">
import { computed, nextTick, onScopeDispose, reactive, ref, useId, watch } from 'vue';
import { ChevronRight } from '@lucide/vue';
import { ApiRequestError, authRequest } from '../../auth/authApi';
import { readWithRetry } from '../../auth/readWithRetry';
import { useSettingsRead } from '../../settings/useSettingsRead';
import DialogTransition from '../DialogTransition.vue';
import ExpandSection from '../ExpandSection.vue';
import { useBackdropDismiss } from '../useBackdropDismiss';
import { keepDialogFocus } from '../dialogFocus';
import InlineFeedback from '../InlineFeedback.vue';

const props = defineProps<{ active: boolean; leaving: boolean }>();
const emit = defineEmits<{ saved: []; denied: [message: string] }>();
interface QqSettings {
  enabled: boolean;
  appId: string;
  callbackUrl: string;
  appKeyConfigured: boolean;
  configurationError: string;
  lastAuthorization?: { successful: boolean; at: string } | null;
  suggestedCallbackUrl?: string;
  suggestionError?: string;
}
const settings = useSettingsRead(signal => readWithRetry(
  () => authRequest<QqSettings>('server-settings/qq', 'GET', undefined, signal),
  () => !signal.aborted,
), '无法读取 QQ 登录配置', message => emit('denied', message));
const { value: saved, loading, error: readError } = settings;
const draft = reactive({ enabled: false, appId: '', appKey: '', callbackUrl: '' });
const expanded = ref(false);
const helpOpen = ref(false);
const helpId = useId();
const dialog = ref<HTMLFormElement | null>(null);
const backdropEvents = useBackdropDismiss(() => { if (!busy.value) close(); });
const saving = ref(false);
const busy = computed(() => loading.value || saving.value);
const error = ref('');
const manual = ref(false);
const copied = ref('');
const configured = computed(() => !!(saved.value?.appKeyConfigured && saved.value.appId && saved.value.callbackUrl && !saved.value.configurationError));
const status = computed(() => {
  const current = saved.value;
  if (!current) return null;
  if (current.configurationError) return { label: '配置异常', tone: 'error', detail: current.configurationError };
  if (!configured.value) return { label: '未配置', tone: '', detail: '配置 QQ 互联应用，让成员用 QQ 登录或绑定已有账号。' };
  if (!current.enabled) return { label: '未开启', tone: '', detail: '已保存应用配置，成员暂不能用 QQ 登录。' };
  // 旧服务端只返回开关状态，不能推断它是否已有真实授权。
  if (current.lastAuthorization === undefined) return { label: '已开启', tone: '', detail: '服务器未提供最近授权结果。' };
  if (!current.lastAuthorization) return { label: '等待首次授权', tone: 'waiting', detail: '已开启。成员登录或绑定 QQ 后，这里会显示最近一次授权结果。' };
  const { successful, at } = current.lastAuthorization;
  const time = new Date(at).toLocaleString('zh-CN', { hour12: false });
  return successful
    ? { label: '授权正常', tone: 'success', detail: '最近授权成功于 ' + time }
    : { label: '授权异常', tone: 'error', detail: '最近授权失败于 ' + time + '。请核对应用凭证和服务器网络。' };
});
const keepKey = computed(() => saved.value?.appKeyConfigured && draft.appId.trim() === saved.value.appId);
const website = computed(() => {
  try {
    const url = new URL(draft.callbackUrl);
    return url.protocol === 'https:' && !url.username && !url.password ? url.origin + '/' : '';
  } catch {
    return '';
  }
});
let request: AbortController | undefined;
let copyTimer: ReturnType<typeof setTimeout> | undefined;

function edit() {
  if (!saved.value || busy.value) return;
  const { enabled, appId, callbackUrl, suggestedCallbackUrl } = saved.value;
  Object.assign(draft, { enabled, appId, appKey: '', callbackUrl: callbackUrl || suggestedCallbackUrl || '' });
  manual.value = !suggestedCallbackUrl || draft.callbackUrl !== suggestedCallbackUrl;
  error.value = '';
  expanded.value = true;
}

function close() {
  expanded.value = false;
  clearTimeout(copyTimer);
  copied.value = '';
  draft.appKey = '';
  error.value = '';
}

async function copy(address: string) {
  const form = dialog.value;
  error.value = '';
  try {
    if (window.lycanDesktop) await window.lycanDesktop.copyText(address);
    else await navigator.clipboard.writeText(address);
    if (form !== dialog.value || !expanded.value) return;
    clearTimeout(copyTimer);
    copied.value = address;
    copyTimer = setTimeout(() => { copied.value = ''; }, 1500);
  } catch {
    if (form === dialog.value && expanded.value) error.value = '复制失败，请选中地址手动复制。';
  }
}

function openPlatform(event: MouseEvent) {
  if (!window.lycanDesktop) return;
  event.preventDefault();
  const link = event.currentTarget as HTMLAnchorElement;
  void window.lycanDesktop.openExternal(link.href).catch(() => {
    if (link.isConnected) error.value = '无法打开浏览器，请手动访问 connect.qq.com。';
  });
}

async function save() {
  if (busy.value || props.leaving) return;
  // 关闭并手动清空所有字段时，仍交由服务端检查已有绑定。
  if (draft.enabled || draft.appId || draft.appKey || draft.callbackUrl) {
    if (!draft.appId.trim()) { error.value = '请填写 QQ 互联应用的 App ID。'; return; }
    if (!keepKey.value && !draft.appKey.trim()) { error.value = '请填写此应用的 App Key。'; return; }
    if (!draft.callbackUrl) { error.value = '请填写网站回调地址。'; return; }
  }
  const current = new AbortController();
  request = current;
  saving.value = true;
  error.value = '';
  try {
    const result = await authRequest<QqSettings>('server-settings/qq', 'PUT', { ...draft }, current.signal);
    if (!current.signal.aborted) {
      saved.value = result;
      helpOpen.value = false;
      close();
      emit('saved');
    }
  } catch (reason) {
    if (current.signal.aborted) return;
    if (reason instanceof ApiRequestError && (reason.status === 401 || reason.status === 403)) {
      settings.clear();
      close();
      emit('denied', reason.message);
      return;
    }
    error.value = reason instanceof Error ? reason.message : 'QQ 登录配置未保存';
  } finally {
    if (!current.signal.aborted) saving.value = false;
  }
}

watch(expanded, async open => { if (open) { await nextTick(); dialog.value?.focus(); } });
watch(() => props.active, active => {
  if (active) void settings.refresh();
  else {
    settings.cancel();
    helpOpen.value = false;
    request?.abort();
    saving.value = false;
    close();
  }
}, { immediate: true });
onScopeDispose(() => { request?.abort(); clearTimeout(copyTimer); draft.appKey = ''; });
</script>

<template>
  <div class="qq-login-settings">
    <div class="settings-action-row">
      <div>
        <strong>QQ 登录<span v-if="status" class="qq-status" :class="status.tone">{{ status.label }}</span></strong>
        <small v-if="status">{{ status.detail }}</small>
      </div>
      <button type="button" class="settings-button settings-control" :disabled="busy || leaving || !saved || !!readError || expanded" @click="edit">配置 QQ 登录</button>
    </div>
    <InlineFeedback :message="readError" :pending="loading && !saved ? '正在读取 QQ 登录配置…' : ''" />
    <div v-if="configured && saved?.enabled && status?.tone !== 'success'" class="qq-help">
      <button type="button" class="disclosure-trigger" :aria-expanded="helpOpen" :aria-controls="helpId" @click="helpOpen = !helpOpen">
        <ChevronRight :size="12" class="disclosure-arrow" :class="{ 'is-open': helpOpen }" aria-hidden="true" />授权问题排查
      </button>
      <ExpandSection :open="helpOpen" :id="helpId">
        <p>提示 100008 时，核对 App ID。提示 100010 时，重新复制完整回调地址到 QQ 互联。审核期间请使用调试 QQ。</p>
        <p>如果授权后打不开页面，请检查公网 HTTPS 入口是否将回调转发到这台服务器。</p>
      </ExpandSection>
    </div>
  </div>
  <DialogTransition>
    <div v-if="expanded && active" class="dialog-backdrop" v-on="backdropEvents" @keydown.esc.stop="!busy && close()">
      <form ref="dialog" class="qq-configuration-form" role="dialog" aria-modal="true" aria-label="配置 QQ 登录" tabindex="-1" novalidate @keydown="keepDialogFocus" @input="error = ''" @submit.prevent="save">
        <h2>配置 QQ 登录</h2>
        <div class="qq-row">
          <strong>网站应用</strong>
          <a href="https://connect.qq.com/manage.html#/" target="_blank" rel="noopener noreferrer" @click="openPlatform">{{ configured ? '管理应用' : '前往申请' }} ↗</a>
        </div>
        <small v-if="!configured">在 QQ 互联创建网站应用，复制下方地址填入对应栏，再回来填写 App ID 和 App Key。</small>
        <small v-if="saved?.suggestionError">{{ saved.suggestionError }}。请先设置公网入口，或手动填写回调地址。</small>
        <div v-if="website" class="qq-row qq-address">
          <div><small>网站地址</small><span>{{ website }}</span></div>
          <button type="button" aria-label="复制网站地址" @click="copy(website)">{{ copied === website ? '已复制' : '复制' }}</button>
        </div>
        <div class="qq-row qq-address">
          <label class="settings-field" for="qq-callback-url">回调地址
            <input v-if="manual" id="qq-callback-url" v-model.trim="draft.callbackUrl" type="url" maxlength="2048"
              placeholder="https://你的域名/api/auth/qq/callback" autocomplete="off" :disabled="busy || leaving" required />
            <span v-else>{{ draft.callbackUrl }}</span>
          </label>
          <button type="button" aria-label="复制回调地址" :disabled="!website" @click="copy(draft.callbackUrl)">{{ copied && copied === draft.callbackUrl ? '已复制' : '复制' }}</button>
        </div>
        <div class="qq-row">
          <small>{{ manual && saved?.suggestedCallbackUrl && draft.callbackUrl !== saved.suggestedCallbackUrl ? '与部署地址不同。' : '' }}成员需通过同一 HTTPS 域名连接服务器。</small>
          <button v-if="saved?.suggestedCallbackUrl" type="button" class="qq-link" :disabled="busy || leaving"
            @click="manual = !manual; draft.callbackUrl = saved.suggestedCallbackUrl; error = ''">{{ manual ? '使用默认地址' : '手动填写回调地址' }}</button>
        </div>
        <label class="settings-field" for="qq-app-id">App ID
          <input id="qq-app-id" v-model="draft.appId" maxlength="20" inputmode="numeric" autocomplete="off" :disabled="busy || leaving" required />
        </label>
        <label class="settings-field" for="qq-app-key">App Key
          <input id="qq-app-key" v-model="draft.appKey" type="password" maxlength="128" autocomplete="new-password" :disabled="busy || leaving"
            :required="!keepKey" :placeholder="keepKey ? '已设置，留空保留原密钥' : '填写 QQ 互联应用密钥'" />
        </label>
        <div class="settings-toggle"><span><strong>允许 QQ 登录</strong>
          <small>{{ configured && saved?.enabled ? '关闭后保留已有绑定，成员暂不能用 QQ 登录。' : '可先保存配置，待 QQ 互联审核通过后再开启。' }}</small></span>
          <input v-model="draft.enabled" type="checkbox" aria-label="允许 QQ 登录" :disabled="busy || leaving" />
        </div>
        <footer class="card-actions">
          <button type="button" :disabled="busy || leaving" @click="close">取消</button>
          <InlineFeedback class="card-feedback" :message="error" :pending="saving ? '正在保存 QQ 登录配置…' : ''" />
          <button type="submit" class="confirm-button card-actions-end" :disabled="busy || leaving">保存</button>
        </footer>
      </form>
    </div>
  </DialogTransition>
</template>

<style scoped>
.qq-login-settings { display: grid; gap: 8px; }
.qq-status { margin-left: 10px; color: var(--muted); font-size: 13px; }
.qq-status::before { content: ''; display: inline-block; width: 6px; height: 6px; margin: 0 5px 2px 0; border-radius: 50%; background: currentColor; }
.qq-status.success { color: var(--good); }
.qq-status.waiting { color: var(--warning); }
.qq-status.error { color: var(--danger); }
.qq-configuration-form { display: grid; gap: 12px; grid-template-columns: minmax(0, 1fr); width: min(520px, calc(100vw - 32px)); max-height: calc(100dvh - 32px); overflow-y: auto; padding: 24px; border: 1px solid var(--border); border-radius: 8px; background: var(--panel); font-size: 14px; }
.qq-configuration-form h2 { margin: 0; font-size: 22px; line-height: 32px; }
.qq-configuration-form small, .qq-help { color: var(--muted); font-size: 12px; line-height: 1.6; }
.qq-help p { margin-top: 4px; }
.qq-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.qq-row button, .qq-row a { flex-shrink: 0; }
.qq-row a, .qq-row .qq-link { color: var(--link); font-size: 13px; text-decoration: none; background: none; border: 0; padding: 0; min-height: 32px; display: inline-flex; align-items: center; }
.qq-row :is(a, .qq-link):is(:hover, :focus-visible) { color: var(--link-hover); text-decoration: underline; }
.qq-address { padding: 10px 12px; border-radius: 6px; background: var(--panel-sidebar); }
.qq-address > :first-child { display: grid; flex: 1; min-width: 0; gap: 4px; color: var(--muted); font-size: 12px; }
.qq-address span { color: var(--text); font-size: 14px; overflow-wrap: anywhere; user-select: text; }
@media (max-width: 520px) {
  .qq-configuration-form { padding: 20px; }
}
</style>
