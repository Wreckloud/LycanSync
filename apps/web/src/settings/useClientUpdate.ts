import { computed, onScopeDispose, ref, watch } from 'vue';

type UpdateBridge = Pick<NonNullable<Window['lycanDesktop']>,
  'getUpdateState' | 'checkUpdates' | 'restartForUpdate' | 'onUpdateState'>;

/** 设置页确认后复用主进程的更新流程，不先重启到另一轮启动检查。 */
export function useClientUpdate(bridge: UpdateBridge | undefined, active: () => boolean) {
  const state = ref<StartupUpdateState>();
  const error = ref('');
  const busy = ref(false);
  const dialogOpen = ref(false);
  const holding = ref(false);
  const checking = computed(() => busy.value || holding.value);
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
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
    if (!visible || !bridge) { cancel(); return; }
    const opening = ++attempt;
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
  }, { immediate: true });

  async function check() {
    if (!bridge || disposed || !active() || checking.value || !state.value?.supported || state.value.phase === 'checking') return;
    const request = ++attempt;
    dialogOpen.value = true;
    busy.value = true;
    error.value = '';
    // 请求立即发出，短请求只延后揭示结果，避免检查文字一闪而过。
    holding.value = true;
    holdTimer = setTimeout(() => { holding.value = false; }, 800);
    try {
      const next = await bridge.checkUpdates();
      if (disposed) return;
      state.value = next;
      if (request === attempt && next.error) error.value = next.message;
    } catch {
      if (!disposed && request === attempt) error.value = '无法检查更新，请稍后重试。';
    } finally { if (!disposed) busy.value = false; }
  }

  function cancel() {
    ++attempt;
    clearTimeout(holdTimer);
    holding.value = false;
    dialogOpen.value = false;
    error.value = '';
  }

  async function restart() {
    if (!bridge || disposed || !active() || !dialogOpen.value || checking.value || error.value
      || !state.value?.supported || state.value.phase !== 'ready' || state.value.error || !state.value.nextVersion) return;
    const installing = ++attempt;
    busy.value = true;
    dialogOpen.value = false;
    try {
      await bridge.restartForUpdate();
    } catch {
      if (!disposed && installing === attempt && active()) {
        dialogOpen.value = true;
        error.value = state.value?.error ? state.value.message : '无法完成更新，请稍后重试。';
      }
    } finally { if (!disposed) busy.value = false; }
  }

  onScopeDispose(() => { disposed = true; cancel(); removeListener?.(); });
  return { state, error, busy, checking, dialogOpen, check, cancel, restart };
}
