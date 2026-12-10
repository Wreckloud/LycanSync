import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue';

export type AudioShortcutAction = 'microphone' | 'listening' | 'pushToTalk' | 'recording';
export type VoiceMode = 'voice' | 'pushToTalk';
export type AudioShortcutBindings = Record<AudioShortcutAction, string>;

const SYMBOL_KEYS: Record<string, string> = { Semicolon: ';', Equal: '=', Comma: ',', Minus: '-', Period: '.',
  Slash: '/', Backquote: '`', BracketLeft: '[', Backslash: '\\', BracketRight: ']', Quote: "'" };

export function shortcutFromKey(event: Pick<KeyboardEvent, 'code' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'>): string {
  if (event.metaKey) throw new Error('Windows 键组合由系统保留，请使用其他组合');
  const key = /^Key[A-Z]$/.test(event.code) ? event.code.slice(3)
    : /^Digit[0-9]$/.test(event.code) ? event.code.slice(5)
    : /^F(?:[1-9]|10|11)$/.test(event.code) ? event.code : Object.hasOwn(SYMBOL_KEYS, event.code) ? SYMBOL_KEYS[event.code] : '';
  if (!key) throw new Error('请选择字母、数字、常用符号或 F1–F11，也可搭配 Ctrl、Alt、Shift');
  if (key === 'F4' && event.altKey && !event.ctrlKey && !event.shiftKey) throw new Error('Alt+F4 用于关闭窗口，请使用其他组合');
  return [...(event.ctrlKey ? ['Ctrl'] : []), ...(event.altKey ? ['Alt'] : []), ...(event.shiftKey ? ['Shift'] : []), key].join('+');
}

export function useAudioShortcuts(userId: string, options: {
  roomId: () => string | null;
  microphone: () => Promise<void>;
  listening: () => Promise<void>;
  recording: () => Promise<void>;
  modeChanged: (mode: VoiceMode) => void;
  transmissionChanged: (held: boolean) => void;
}, bridge = window.lycanAudioShortcuts, storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage) {
  // 配置按整体替换，保持普通对象才能通过 Electron 的上下文桥。
  const bindings = shallowRef<AudioShortcutBindings>({ microphone: '', listening: '', pushToTalk: '', recording: '' });
  const voiceMode = ref<VoiceMode>('voice');
  const voicePaused = ref(false);
  const held = ref(false);
  const transmitting = computed(() => !voicePaused.value && (voiceMode.value === 'voice' || held.value));
  const error = ref('');
  const ready = ref(false);
  const busy = ref(false);
  const capturing = ref<AudioShortcutAction | null>(null);
  const storageKey = `lycansync.audio-shortcuts.v1.${userId}`;
  let owner: string | undefined;
  let disposed = false;
  let captureVersion = 0;
  let activationVersion = 0;
  const pendingActions = new Set<'audio' | 'recording'>();
  let holdVersion = 0;
  let holdSequence = 0;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  let holdResponseTimer: ReturnType<typeof setTimeout> | undefined;
  const failure = '快捷键无法生效，可能已被其他程序占用，请重新设置快捷键。';
  try {
    const stored = storage.getItem(storageKey);
    if (stored !== null) {
      const parsed = JSON.parse(stored);
      const pattern = /^(?:Ctrl\+)?(?:Alt\+)?(?:Shift\+)?(?:F[1-9]|F10|F11|[A-Z0-9;'",./\\\[\]\x60=-])$/;
      if (!parsed || ['microphone', 'listening'].some(action => typeof parsed[action] !== 'string'
          || (parsed[action] !== '' && !pattern.test(parsed[action])))) throw new Error('invalid shortcut preferences');
      const pushToTalk = parsed.pushToTalk ?? '';
      const recording = parsed.recording ?? '';
      const mode = parsed.voiceMode ?? 'voice';
      const assigned = [parsed.microphone, parsed.listening, pushToTalk, recording].filter(Boolean);
      if ([pushToTalk, recording].some(binding => typeof binding !== 'string' || (binding && !pattern.test(binding)))
          || !['voice', 'pushToTalk'].includes(mode)
          || new Set(assigned).size !== assigned.length) throw new Error('invalid shortcut preferences');
      bindings.value = { microphone: parsed.microphone, listening: parsed.listening, pushToTalk, recording };
      voiceMode.value = mode;
    }
  } catch { voiceMode.value = 'pushToTalk'; error.value = '无法读取发言模式，暂时停止发声。请重新选择发言模式。'; }
  options.modeChanged(voiceMode.value);

  function stopHold() {
    holdVersion++;
    clearTimeout(holdTimer); holdTimer = undefined;
    clearTimeout(holdResponseTimer); holdResponseTimer = undefined;
    held.value = false;
    options.transmissionChanged(false);
  }
  function save() {
    try { storage.setItem(storageKey, JSON.stringify({ ...bindings.value, voiceMode: voiceMode.value })); }
    catch { error.value = '本次设置已生效，但未能保存。'; }
  }
  async function pollHold(sequence: number, version: number) {
    if (!bridge || !owner || disposed || version !== holdVersion) return;
    const roomId = options.roomId();
    if (!roomId) { stopHold(); return; }
    const requestedAt = performance.now();
    let responseTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        responseTimer = setTimeout(() => reject(new Error('pushToTalkTimedOut')), 150);
        holdResponseTimer = responseTimer;
      });
      const pressed = await Promise.race([bridge.readHold(owner, roomId, sequence), timeout]);
      if (disposed || version !== holdVersion || options.roomId() !== roomId) return;
      // 迟到消息须重新确认真实按键；旧回复不能续期已经关闭的音频。
      if (!pressed || performance.now() - requestedAt > 150) { stopHold(); return; }
      held.value = true;
      options.transmissionChanged(true);
      holdTimer = setTimeout(() => { void pollHold(sequence, version); }, 40);
    } catch {
      if (!disposed && version === holdVersion) { stopHold(); error.value = '按键说话响应中断，请松开按键后重试。'; }
    } finally {
      clearTimeout(responseTimer);
      if (holdResponseTimer === responseTimer) holdResponseTimer = undefined;
    }
  }

  async function beginSession() {
    if (!bridge) return;
    const token = await bridge.begin();
    if (disposed) { await bridge.end(token); return; }
    owner = token;
    holdSequence = 0;
    await bridge.activate(token, options.roomId());
  }

  const initialized = (async () => {
    if (!bridge) return;
    try {
      await beginSession();
      if (!disposed && owner) await bridge.configure(owner, bindings.value, voiceMode.value === 'pushToTalk');
    } catch { if (!disposed) error.value = failure; }
    finally { if (!disposed) ready.value = true; }
  })();

  const removeAction = bridge?.onAction(event => {
    if (disposed || event.owner !== owner || !event.roomId || event.roomId !== options.roomId()
        || capturing.value || busy.value || !['microphone', 'listening', 'recording'].includes(event.action)) return;
    const group = event.action === 'recording' ? 'recording' : 'audio';
    if (pendingActions.has(group)) return;
    pendingActions.add(group);
    void options[event.action]().catch(() => { if (!disposed) error.value = '快捷键操作未完成，请查看通话状态后重试。'; })
      .finally(() => { pendingActions.delete(group); });
  });
  const removeHold = bridge?.onHold(event => {
    if (disposed || event.owner !== owner || event.roomId !== options.roomId()
        || !Number.isSafeInteger(event.sequence) || event.sequence <= holdSequence) return;
    holdSequence = event.sequence;
    stopHold();
    if (event.held && voiceMode.value === 'pushToTalk' && !capturing.value && !busy.value) {
      void pollHold(event.sequence, holdVersion);
    }
  });
  const removeError = bridge?.onError(event => { if (!disposed && event.owner === owner) { stopHold(); error.value = event.message; } });

  async function activate() {
    const version = ++activationVersion;
    await initialized;
    if (disposed || !bridge || !owner) return;
    try { await bridge.activate(owner, options.roomId()); }
    catch { if (!disposed && version === activationVersion) error.value = failure; }
  }
  watch(options.roomId, () => { stopHold(); void activate(); }, { flush: 'sync' });

  async function startCapture(action: AudioShortcutAction) {
    if (!bridge || !ready.value || busy.value || disposed) return;
    const version = ++captureVersion;
    stopHold();
    capturing.value = action;
    busy.value = true;
    try {
      if (!owner) await beginSession();
      if (!owner || disposed || version !== captureVersion) return;
      await bridge.capture(owner, true);
      if (!disposed && version === captureVersion) { capturing.value = action; error.value = ''; }
      else await bridge.capture(owner, false);
    } catch { if (!disposed) { capturing.value = null; error.value = failure; } }
    finally { busy.value = false; }
  }

  async function cancelCapture() {
    if (!capturing.value) return;
    captureVersion++;
    capturing.value = null;
    if (!bridge || !owner || disposed) return;
    try { await bridge.capture(owner, false); }
    catch { error.value = failure; }
  }

  async function setBinding(action: AudioShortcutAction, binding: string) {
    if (!bridge || !owner || !ready.value || busy.value) return;
    const next = { ...bindings.value, [action]: binding };
    const used = Object.values(next).filter(Boolean);
    if (new Set(used).size !== used.length) { error.value = '动作不能使用同一快捷键'; return; }
    stopHold();
    busy.value = true;
    try {
      await bridge.configure(owner, next, voiceMode.value === 'pushToTalk');
      if (disposed) return;
      bindings.value = next;
      error.value = '';
      save();
    } catch { if (!disposed) error.value = failure; }
    finally { capturing.value = null; busy.value = false; }
  }

  async function setVoiceMode(mode: VoiceMode) {
    if (disposed || busy.value || !['voice', 'pushToTalk'].includes(mode)) return;
    if (mode === 'pushToTalk' && !bridge) { error.value = '全局按键说话仅支持 Windows 桌面客户端。'; return; }
    if (bridge && (!ready.value || !owner)) { error.value = failure; return; }
    busy.value = true;
    stopHold();
    if (mode === 'pushToTalk' && voiceMode.value === 'voice' && !voicePaused.value) {
      // 先关发送门控；注册失败后也要等用户明确选择，不能自动恢复自由发言。
      voicePaused.value = true;
      options.modeChanged('pushToTalk');
    }
    try {
      if (bridge && owner) await bridge.configure(owner, bindings.value, mode === 'pushToTalk');
      if (disposed) return;
      voiceMode.value = mode;
      options.modeChanged(mode);
      voicePaused.value = false;
      error.value = '';
      save();
    }
    catch { if (!disposed) error.value = failure; }
    finally { busy.value = false; }
  }

  onScopeDispose(() => {
    disposed = true;
    stopHold();
    removeAction?.(); removeError?.(); removeHold?.();
    if (owner) void bridge?.end(owner).catch(() => console.warn('audio shortcut cleanup failed'));
  });
  const visibleError = computed(() => voicePaused.value && !busy.value
    ? [error.value, '麦克风已暂停发声，请重新选择发言模式。'].filter(Boolean).join(' ') : error.value);
  return { supported: Boolean(bridge), bindings, voiceMode, held, transmitting, error: visibleError, ready, busy, capturing,
    startCapture, cancelCapture, setBinding, setVoiceMode };
}
