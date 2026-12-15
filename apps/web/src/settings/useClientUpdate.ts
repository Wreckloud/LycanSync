import { onScopeDispose, ref, watch } from 'vue';

type UpdateBridge = Pick<NonNullable<Window['lycanDesktop']>,
  'getUpdateState' | 'checkUpdates' | 'restartForUpdate' | 'onUpdateState'>;

/** 设置页确认后复用主进程的更新流程，不先重启到另一轮启动检查。 */
export function useClientUpdate(bridge: UpdateBridge | undefined, active: () => boolean) {
  const state = ref<StartupUpdateState>();
  const error = ref('');
  const busy = ref(false);
  const confirmationVersion = ref('');
  let disposed = false;
  let attempt = 0;
  let stateRevision = 0;
  let initialRead: Promise<StartupUpdateState> | undefined;
  const removeListener = bridge?.onUpdateState((next) => {
    if (disposed) return;
    stateRevision++;
    state.value = next;
  });

  watch(active, async (visible) => {
    const opening = ++attempt;
    confirmationVersion.value = '';
    if (!visible || !bridge) return;
    if (!state.value) {
      const revision = stateRevision;
      try {
        initialRead ??= bridge.getUpdateState();
        const next = await initialRead;
        if (disposed || opening !== attempt) return;
        if (revision === stateRevision) {
          state.value = next;
          error.value = '';
        }
      } catch {
        if (!disposed && opening === attempt && revision === stateRevision) error.value = '无法读取更新状态，请重新进入客户端设置。';
        return;
      } finally { initialRead = undefined; }
    }
    // 每次进入只查询一次，不后台轮询，也不因自动查询弹出重启确认。
    if (!disposed && opening === attempt && state.value?.autoUpdate) void check(false);
  }, { immediate: true });

  async function check(confirm = true) {
    if (!bridge || disposed || !active() || busy.value || !state.value?.supported || state.value.phase === 'checking') return;
    const checking = ++attempt;
    busy.value = true;
    error.value = '';
    confirmationVersion.value = '';
    try {
      const next = await bridge.checkUpdates();
      if (disposed) return;
      state.value = next;
      if (confirm && checking === attempt && active() && next.phase === 'ready' && next.supported && !next.error && next.nextVersion) {
        confirmationVersion.value = next.nextVersion;
      }
    } catch {
      if (!disposed) error.value = '无法检查更新，请稍后重试。';
    } finally { if (!disposed) busy.value = false; }
  }

  function cancel() { if (!busy.value) confirmationVersion.value = ''; }

  async function restart() {
    if (!bridge || busy.value || !confirmationVersion.value) return;
    busy.value = true;
    error.value = '';
    confirmationVersion.value = '';
    try {
      await bridge.restartForUpdate();
    } catch {
      if (!disposed) {
        error.value = state.value?.error ? state.value.message : '无法完成更新，请稍后重试。';
      }
    } finally { if (!disposed) busy.value = false; }
  }

  onScopeDispose(() => { disposed = true; attempt++; removeListener?.(); });
  return { state, error, busy, confirmationVersion, check, cancel, restart };
}
