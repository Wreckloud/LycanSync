<script setup lang="ts">
import { computed, nextTick, onMounted, onScopeDispose, ref, watch } from 'vue';
import { X } from '@lucide/vue';
import { authRequest } from '../auth/authApi';
import { loadServerMembers } from '../settings/loadServerMembers';
import InlineFeedback from './InlineFeedback.vue';
import MemberPicker, { type MemberOption } from './MemberPicker.vue';
import OwnerCommand from './OwnerCommand.vue';
import MemberIdentity from './MemberIdentity.vue';
import { keepDialogFocus } from './dialogFocus';
import { useBackdropDismiss } from './useBackdropDismiss';
import { motionDurationMs } from '../styles/motion';

export interface PendingOwnerTransfer extends MemberOption { expiresAt: string }
const props = defineProps<{ initialOffer: PendingOwnerTransfer | null; disabled?: boolean; returning?: boolean }>();
const emit = defineEmits<{ close: []; changed: []; notice: [message: string] }>();
const offer = ref(props.initialOffer);
const step = ref<'members' | 'confirm' | 'status'>(offer.value ? 'status' : 'members');
const selected = ref<MemberOption | null>(null);
const search = ref('');
const memberScroll = ref(0);
const error = ref('');
const ended = ref('');
const administrator = ref(true);
const busy = ref(false);
const reading = ref(false);
const now = ref(Date.now());
const dialog = ref<HTMLElement | null>(null);
const stage = ref<HTMLElement | null>(null);
const locked = computed(() => busy.value || !!props.disabled);
const expired = computed(() => !!offer.value && Date.parse(offer.value.expiresAt) <= now.value);
const title = computed(() => ({ members: '选择接任成员', confirm: '在服务器确认转让', status: '服主转让' })[step.value]);
const closeInHeader = computed(() => step.value === 'members' || step.value === 'status' && !offer.value && !administrator.value);
const closeLabel = computed(() => props.returning ? '返回' : '关闭');
const controller = new AbortController();
const backdropEvents = useBackdropDismiss(close);
let timer: ReturnType<typeof setTimeout> | undefined;
let statusRequest: AbortController | undefined;
let animation: Animation | undefined;
let motion = 0;
function close() {
  if (locked.value) return;
  if (step.value === 'confirm') { stopStatusRead(); step.value = 'members'; error.value = ''; }
  else emit('close');
}
function current() { return !controller.signal.aborted; }
function signal() { return AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]); }
function select(member: MemberOption) {
  // 命令只拼接标准 UUID，不允许昵称或任意服务器返回值进入终端。
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(member.userId)) {
    error.value = '成员 ID 无效，请重新选择。';
    return;
  }
  selected.value = member;
  step.value = 'confirm';
  error.value = '';
}
function restart() {
  stopStatusRead();
  offer.value = null; selected.value = null; error.value = ''; ended.value = ''; step.value = 'members';
}
async function cancelTransfer() {
  if (locked.value) return;
  stopStatusRead();
  busy.value = true; error.value = '';
  try {
    await authRequest('account/transfer', 'DELETE', undefined, signal());
    if (!current()) return;
    offer.value = null; ended.value = '转让已撤回，你仍是服主。';
    emit('notice', '转让已撤回。'); emit('changed'); clearTimeout(timer);
  } catch (reason) { if (current()) error.value = reason instanceof Error ? reason.message : '无法撤回转让，请重试。'; }
  finally { if (current()) { busy.value = false; schedule(); } }
}
function stopStatusRead() {
  clearTimeout(timer);
  statusRequest?.abort();
  statusRequest = undefined;
  reading.value = false;
}
function schedule() {
  clearTimeout(timer);
  if (current() && (step.value === 'status' || step.value === 'confirm') && !ended.value && !expired.value && document.visibilityState === 'visible') {
    timer = setTimeout(() => { if (locked.value) schedule(); else void refreshStatus(); }, 5_000);
  }
}
async function refreshStatus() {
  if (!current() || reading.value || (step.value !== 'status' && step.value !== 'confirm')) return;
  const request = new AbortController();
  statusRequest = request;
  reading.value = true;
  try {
    const status = await authRequest<{ administrator: boolean; outgoingTransfer: PendingOwnerTransfer | null }>('account', 'GET', undefined, AbortSignal.any([signal(), request.signal]));
    // 后台刷新不锁住操作；撤回或重新发起后，旧查询不能覆盖当前状态。
    if (!current() || statusRequest !== request) return;
    now.value = Date.now();
    error.value = '';
    administrator.value = status.administrator;
    if (step.value === 'confirm') {
      if (status.administrator && (!status.outgoingTransfer || Date.parse(status.outgoingTransfer.expiresAt) <= now.value)) return;
      step.value = 'status';
      if (status.administrator) emit('changed');
    }
    if (!status.administrator) {
      ended.value = '权限已交接，你已成为普通成员。'; offer.value = null;
      emit('notice', ended.value); emit('changed'); window.dispatchEvent(new Event('lycan:account-updated'));
    } else {
      offer.value = status.outgoingTransfer;
      if (!offer.value) ended.value = '当前没有待接受的转让。';
    }
  } catch (reason) { if (current() && statusRequest === request) error.value = reason instanceof Error ? reason.message : '无法读取转让状态，请重试。'; }
  finally { if (current() && statusRequest === request) { statusRequest = undefined; reading.value = false; schedule(); } }
}
function visibilityChanged() { if (document.visibilityState === 'visible' && !locked.value) void refreshStatus(); else clearTimeout(timer); }
function retire(element: Element) { (element as HTMLElement).inert = true; element.setAttribute('aria-hidden', 'true'); }
function activate(element: Element) { (element as HTMLElement).inert = false; element.removeAttribute('aria-hidden'); }
watch(step, async () => {
  clearTimeout(timer);
  const element = stage.value;
  if (!element) return;
  const from = element.getBoundingClientRect().height;
  animation?.cancel(); element.style.height = `${from}px`;
  const revision = ++motion;
  await nextTick();
  if (!current() || revision !== motion) return;
  const page = element.querySelector<HTMLElement>('.owner-transfer-page[data-active="true"]:not([inert])');
  if (!page) { element.style.removeProperty('height'); return; }
  const to = page.getBoundingClientRect().height;
  element.style.height = `${to}px`;
  const style = getComputedStyle(element);
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const running = element.animate([{ height: `${from}px` }, { height: `${to}px` }], {
      duration: motionDurationMs(style.getPropertyValue('--motion-layout-duration')), easing: style.getPropertyValue('--motion-ease').trim(),
    });
    animation = running;
    running.finished.then(() => { if (animation === running) element.style.removeProperty('height'); }, () => {});
  } else element.style.removeProperty('height');
  dialog.value?.focus({ preventScroll: true });
  schedule();
});
onMounted(() => { dialog.value?.focus(); schedule(); document.addEventListener('visibilitychange', visibilityChanged); });
onScopeDispose(() => { controller.abort(); stopStatusRead(); animation?.cancel(); document.removeEventListener('visibilitychange', visibilityChanged); });
</script>

<template>
  <div class="dialog-backdrop" v-on="backdropEvents" @keydown.esc.stop="close">
    <section ref="dialog" class="owner-transfer-dialog" role="dialog" aria-modal="true" :aria-label="title" tabindex="-1" @keydown="keepDialogFocus">
      <header class="access-heading"><h2>{{ title }}</h2><button v-if="closeInHeader" type="button" class="dialog-close" :disabled="locked" @click="close"><X :size="16" aria-hidden="true" /><span>{{ closeLabel }}</span></button></header>
      <div ref="stage" class="owner-transfer-stage">
        <Transition name="entry-page" @before-enter="activate" @before-leave="retire">
          <div v-if="step === 'members' || step === 'confirm'" v-show="step === 'members'" class="owner-transfer-page" :data-active="step === 'members'">
            <p>选择一位成员接任服主，下一步在服务器终端确认。</p>
            <InlineFeedback :message="error" />
            <MemberPicker v-model:search="search" v-model:scroll-position="memberScroll" :load="loadServerMembers" :selected="selected?.userId" :disabled="locked" label="搜索服务器成员" @select="select" />
          </div>
        </Transition>
        <Transition name="entry-page" @before-leave="retire">
          <div v-if="step !== 'members'" :key="step" class="owner-transfer-page" data-active="true">
            <template v-if="step === 'confirm'">
              <MemberIdentity v-if="selected" :member="selected" :description="'账号 ID ' + selected.userId" />
              <p>在服务器部署目录运行以下命令。核对终端显示的昵称和账号 ID，确认无误后输入 yes 发起转让。</p>
              <OwnerCommand v-if="selected" :command="'sudo python3 install.py --transfer-owner ' + selected.userId" />
              <p>对方需在 24 小时内打开「设置 → 账号设置 → 查看转让」确认。接受前你仍是服主，可在「服主管理 → 转让服主」撤回。</p>
              <p>接任后你将成为普通成员，未使用的账号链接会失效。请同步移交服务器权限，能操作终端的人可以登录新服主账号。</p>
              <InlineFeedback :message="error" />
              <div class="card-actions"><button type="button" :disabled="locked" @click="close">重新选择</button><button type="button" class="settings-button card-actions-end" :disabled="locked" @click="emit('close')">{{ returning ? '返回注销' : '关闭' }}</button></div>
            </template>
            <template v-else>
              <p>{{ ended || (expired ? '转让已过期，你仍是服主。' : '正在等待对方接受，完成前你仍是服主。') }}</p>
              <MemberIdentity v-if="offer" :member="offer" :description="expired ? '未在有效期内接受' : '等待接受转让'" />
              <p v-if="offer">{{ expired ? '已于' : '有效期至' }} {{ new Date(offer.expiresAt).toLocaleString() }}{{ expired ? '过期。' : '。对方接受前可撤回；对方也可以拒绝。' }}</p>
              <InlineFeedback :message="error" :pending="reading && !offer && !ended ? '正在读取转让状态…' : ''" />
              <button v-if="error" type="button" :disabled="locked || reading" @click="error = ''; refreshStatus()">重试</button>
              <div v-if="!closeInHeader" class="card-actions"><button type="button" :disabled="locked" @click="close">{{ returning ? '返回' : '关闭' }}</button><button v-if="offer && !expired" type="button" class="confirm-button is-danger card-actions-end" :disabled="locked" @click="cancelTransfer">撤回转让</button><button v-else-if="administrator && (expired || ended)" type="button" class="settings-button card-actions-end" :disabled="locked" @click="restart">重新发起转让</button></div>
            </template>
          </div>
        </Transition>
      </div>
    </section>
  </div>
</template>

<style scoped>
.owner-transfer-dialog { width: min(460px, calc(100vw - 32px)); max-height: calc(100dvh - 32px); overflow-y: auto; padding: 24px; border: 1px solid var(--border); border-radius: 8px; background: var(--panel); font-size: 14px; line-height: 22px; }
.access-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 4px; }
h2 { margin: 0; font-size: 22px; line-height: 32px; }
p { margin: 0; font-size: 13px; line-height: 20px; color: var(--muted); }
.owner-transfer-stage { position: relative; overflow: hidden; }
.owner-transfer-page { display: grid; gap: 12px; min-width: 0; }
.owner-transfer-page :deep(.member-identity small) { overflow-wrap: anywhere; user-select: text; }
.owner-transfer-page.entry-page-leave-active { position: absolute; inset: 0; }
@media (max-width: 420px) { .owner-transfer-dialog { padding: 20px; } }
</style>
