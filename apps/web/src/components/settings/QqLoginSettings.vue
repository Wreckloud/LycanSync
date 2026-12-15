<script setup lang="ts">
import { computed, nextTick, onScopeDispose, reactive, ref, watch } from 'vue';
import { authRequest } from '../../auth/authApi';
import DialogTransition from '../DialogTransition.vue';
import { useBackdropDismiss } from '../useBackdropDismiss';
import { keepDialogFocus } from '../dialogFocus';
import InlineFeedback from '../InlineFeedback.vue';

const props = defineProps<{ active: boolean; leaving: boolean }>();
const emit = defineEmits<{ saved: [] }>();
interface QqSettings {
  enabled: boolean;
  appId: string;
  callbackUrl: string;
  appKeyConfigured: boolean;
  configurationError: string;
  suggestedCallbackUrl?: string;
  suggestionError?: string;
}
const saved = ref<QqSettings | null>(null);
const draft = reactive({ enabled: false, appId: '', appKey: '', callbackUrl: '' });
const expanded = ref(false);
const dialog = ref<HTMLFormElement | null>(null);
const backdropEvents = useBackdropDismiss(() => { if (!busy.value) close(); });
const busy = ref(false);
const error = ref('');
const notice = ref('');
const manual = ref(false);
const testing = ref(false);
const copied = ref('');
const configured = computed(() => !!(saved.value?.appKeyConfigured && saved.value.appId && saved.value.callbackUrl && !saved.value.configurationError));
// 旧服务器仍支持手填回调，但没有测试入口。
const canTest = computed(() => configured.value && saved.value?.suggestedCallbackUrl !== undefined);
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

async function load() {
  request?.abort();
  const current = new AbortController();
  request = current;
  busy.value = true;
  saved.value = null;
  error.value = '';
  notice.value = '';
  try {
    const result = await authRequest<QqSettings>('server-settings/qq', 'GET', undefined, current.signal);
    if (!current.signal.aborted) {
      saved.value = result;
    }
  } catch (reason) {
    if (!current.signal.aborted) error.value = reason instanceof Error ? reason.message : '无法读取 QQ 登录配置';
  } finally {
    if (!current.signal.aborted) busy.value = false;
  }
}

function edit() {
  if (!saved.value || busy.value) return;
  const { enabled, appId, callbackUrl, suggestedCallbackUrl } = saved.value;
  Object.assign(draft, { enabled, appId, appKey: '', callbackUrl: callbackUrl || suggestedCallbackUrl || '' });
  manual.value = !suggestedCallbackUrl || draft.callbackUrl !== suggestedCallbackUrl;
  error.value = '';
  notice.value = '';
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

async function testLogin() {
  if (busy.value || props.leaving || !canTest.value) return;
  const current = request = new AbortController();
  busy.value = testing.value = true;
  error.value = notice.value = '';
  try {
    const result = await authRequest<{ authorizationUrl: string }>('server-settings/qq/test', 'POST', undefined, current.signal);
    if (current.signal.aborted || props.leaving) return;
    if (window.lycanDesktop) {
      try {
        await window.lycanDesktop.openQqLogin(result.authorizationUrl);
      } catch {
        throw new Error('无法打开授权页，请检查默认浏览器，并通过回调地址中的域名连接服务器。');
      }
    } else {
      const url = new URL(result.authorizationUrl);
      if (url.origin !== location.origin || url.protocol !== 'https:' || url.pathname !== '/api/auth/qq/authorize') {
        throw new Error('请通过 QQ 回调地址使用的 HTTPS 域名连接服务器，再测试登录。');
      }
      const tab = window.open('about:blank', '_blank');
      if (!tab) throw new Error('浏览器拦截了测试页面，请允许弹出窗口后重试。');
      tab.opener = null;
      tab.location.replace(url.href);
    }
    if (!current.signal.aborted) notice.value = '请在浏览器完成授权并查看测试结果。';
  } catch (reason) {
    if (!current.signal.aborted) error.value = reason instanceof Error ? reason.message : '无法开始 QQ 登录测试';
  } finally {
    if (!current.signal.aborted) busy.value = testing.value = false;
  }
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
  busy.value = true;
  error.value = '';
  try {
    const result = await authRequest<QqSettings>('server-settings/qq', 'PUT', { ...draft }, current.signal);
    if (!current.signal.aborted) {
      saved.value = result;
      close();
      notice.value = result.enabled ? '已开启 QQ 登录，请测试授权并在 QQ 互联确认审核状态。' : '已保存，成员暂不能使用 QQ 登录。';
      emit('saved');
    }
  } catch (reason) {
    if (!current.signal.aborted) error.value = reason instanceof Error ? reason.message : 'QQ 登录配置未保存';
  } finally {
    if (!current.signal.aborted) busy.value = false;
  }
}

watch(expanded, async open => { if (open) { await nextTick(); dialog.value?.focus(); } });
watch(() => props.active, active => {
  if (active) void load();
  else { request?.abort(); busy.value = testing.value = false; close(); }
}, { immediate: true });
onScopeDispose(() => { request?.abort(); clearTimeout(copyTimer); draft.appKey = ''; });
</script>

<template>
  <div class="qq-login-settings">
    <div class="settings-action-row">
      <div><strong>QQ 登录{{ saved ? (saved.configurationError ? ' · 配置未完成' : saved.enabled ? ' · 已开启' : ' · 未开启') : '' }}</strong>
        <small>{{ canTest ? '测试只验证授权，不会登录或绑定账号。' : '使用自己的 QQ 互联应用，让成员用 QQ 登录或绑定已有账号。' }}</small></div>
      <div class="button-actions settings-control">
        <button v-if="canTest" type="button" :disabled="busy || leaving || expanded" @click="testLogin">测试登录</button>
        <button type="button" :disabled="busy || leaving || !saved || expanded" @click="edit">配置 QQ 登录</button>
      </div>
    </div>

    <InlineFeedback v-if="!expanded" :message="error || saved?.configurationError" :status="notice"
      :pending="testing ? '正在打开 QQ 授权页面…' : busy ? '正在读取 QQ 登录配置…' : ''" />
    <button v-if="error && !saved" type="button" :disabled="busy || leaving" @click="load">重试</button>
    <details v-if="canTest" class="qq-help">
      <summary>测试遇到问题？</summary>
      <p>提示 100008 时，核对 App ID。提示 100010 时，重新复制完整回调地址到 QQ 互联。审核期间请使用调试 QQ。</p>
      <p>如果授权后打不开页面，请检查公网 HTTPS 入口是否将回调转发到这台服务器。验证身份失败时，请核对 App Key 和服务器网络。</p>
    </details>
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
          <small>{{ configured && saved?.enabled ? '关闭后保留已有绑定，成员暂不能用 QQ 登录。' : '可先保存并测试，待 QQ 互联审核通过后再开启。' }}</small></span>
          <input v-model="draft.enabled" type="checkbox" aria-label="允许 QQ 登录" :disabled="busy || leaving" />
        </div>
        <InlineFeedback :message="error" :pending="busy ? '正在保存 QQ 登录配置…' : ''" />
        <footer class="card-actions">
          <button type="button" :disabled="busy || leaving" @click="close">取消</button>
          <button type="submit" class="confirm-button card-actions-end" :disabled="busy || leaving">保存</button>
        </footer>
      </form>
    </div>
  </DialogTransition>
</template>

<style scoped>
.qq-login-settings { display: grid; gap: 8px; }
.qq-login-settings > button { justify-self: start; }
.qq-login-settings .button-actions { display: flex; flex-wrap: wrap; gap: var(--button-gap); }
.qq-configuration-form { display: grid; gap: 12px; grid-template-columns: minmax(0, 1fr); width: min(520px, calc(100vw - 32px)); max-height: calc(100dvh - 32px); overflow-y: auto; padding: 24px; border: 1px solid var(--border); border-radius: 8px; background: var(--panel); font-size: 14px; }
.qq-configuration-form h2 { margin: 0; font-size: 22px; line-height: 32px; }
.qq-configuration-form small, .qq-help { color: var(--muted); font-size: 12px; line-height: 1.6; }
.qq-help summary { cursor: pointer; }
.qq-help p { margin-top: 4px; }
.qq-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.qq-row button, .qq-row a { flex-shrink: 0; }
.qq-row a, .qq-row .qq-link { color: var(--link); font-size: 13px; text-decoration: none; background: none; border: 0; padding: 0; min-height: 0; }
.qq-row a:hover, .qq-row .qq-link:hover { color: var(--link-hover); text-decoration: underline; }
.qq-address { padding: 10px 12px; border-radius: 6px; background: var(--panel-sidebar); }
.qq-address > :first-child { display: grid; flex: 1; min-width: 0; gap: 4px; color: var(--muted); font-size: 12px; }
.qq-address span { color: var(--text); font-size: 14px; overflow-wrap: anywhere; user-select: text; }
</style>
