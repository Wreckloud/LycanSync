const { randomUUID } = require('node:crypto');

const ACTIONS = ['microphone', 'listening', 'pushToTalk', 'recording'];
const WM_HOTKEY = 0x0312;
const FIRST_HOTKEY_ID = 0x4c01;
const SYMBOL_KEYS = { ';': 0xba, '=': 0xbb, ',': 0xbc, '-': 0xbd, '.': 0xbe, '/': 0xbf,
  '`': 0xc0, '[': 0xdb, '\\': 0xdc, ']': 0xdd, "'": 0xde };

function parseBinding(value) {
  if (value === '') return null;
  if (typeof value !== 'string' || value.length > 40) throw new Error('快捷键格式无效');
  const parts = value.split('+');
  const key = parts.pop();
  const modifiers = ['Ctrl', 'Alt', 'Shift'].filter(modifier => parts.includes(modifier));
  if (modifiers.length !== parts.length || [...modifiers, key].join('+') !== value) throw new Error('快捷键格式无效');
  const functionKey = /^F(?:[1-9]|10|11)$/.test(key);
  if (value === 'Alt+F4') throw new Error('Alt+F4 用于关闭窗口，请使用其他组合');
  if (!functionKey && !/^[A-Z0-9]$/.test(key) && !Object.hasOwn(SYMBOL_KEYS, key)) {
    throw new Error('请选择字母、数字、常用符号或 F1–F11，也可搭配 Ctrl、Alt、Shift');
  }
  return { key: functionKey ? 0x6f + Number(key.slice(1)) : SYMBOL_KEYS[key] ?? key.charCodeAt(0),
    modifiers: (parts.includes('Ctrl') ? 2 : 0) | (parts.includes('Alt') ? 1 : 0) | (parts.includes('Shift') ? 4 : 0) };
}

function validateBindings(value) {
  if (!value || Object.keys(value).length !== ACTIONS.length || ACTIONS.some(action => typeof value[action] !== 'string')) throw new Error('快捷键设置无效');
  ACTIONS.forEach(action => parseBinding(value[action]));
  const used = ACTIONS.map(action => value[action]).filter(Boolean);
  if (new Set(used).size !== used.length) throw new Error('动作不能使用同一快捷键');
  return { microphone: value.microphone, listening: value.listening, pushToTalk: value.pushToTalk, recording: value.recording };
}

function createAudioShortcuts({ getWindow, bridge, onRelease = () => {}, onActivityChanged = () => {} }) {
  let owner;
  let roomId = null;
  let suspended = false;
  let bindings = { microphone: '', listening: '', pushToTalk: '', recording: '' };
  let pushToTalk = false;
  let held = false;
  let holdSequence = 0;
  let needsRelease = false;
  let releaseTimer;
  const blockers = new Set();
  const registered = new Map();
  let hookedWindow;

  function requireOwner(token) { if (!owner || owner !== token) throw new Error('快捷键会话已失效，请重新打开客户端。'); }
  function updateActivity() { onActivityChanged(Boolean(owner && roomId && pushToTalk && bindings.pushToTalk && !suspended && !blockers.size)); }
  function releaseHold() {
    if (!held) return;
    held = false;
    holdSequence++;
    onRelease();
    if (owner && roomId) getWindow()?.webContents.send('audio-shortcuts:hold', { owner, roomId, sequence: holdSequence, held: false });
  }
  function pressed() {
    const binding = parseBinding(bindings.pushToTalk);
    const window = getWindow();
    return Boolean(binding && window && !window.isDestroyed()
      && bridge().audioHotkeyPressed(window.getNativeWindowHandle(), binding.modifiers, binding.key));
  }
  function unregister() {
    needsRelease ||= held;
    onActivityChanged(false);
    releaseHold();
    clearInterval(releaseTimer); releaseTimer = undefined;
    let failure;
    for (const [id, window] of registered) {
      try {
        if (!window.isDestroyed()) bridge().unregisterAudioHotkey(window.getNativeWindowHandle(), id);
        registered.delete(id);
      } catch (error) { failure ??= error; }
    }
    if (failure) throw new Error('停止快捷键时发生问题，请重启应用。');
  }
  function register(next, retain) {
    const window = getWindow();
    if (!window || window.isDestroyed()) throw new Error('快捷键窗口不可用');
    try {
      ACTIONS.forEach((action, index) => {
        if (action === 'pushToTalk' && !pushToTalk) return;
        if (retain && !roomId) return;
        const binding = parseBinding(next[action]);
        if (!binding) return;
        const id = FIRST_HOTKEY_ID + index;
        bridge().registerAudioHotkey(window.getNativeWindowHandle(), id, binding.modifiers, binding.key);
        registered.set(id, window);
      });
    } catch {
      unregister();
      throw new Error('快捷键已被占用或无法使用，请更换组合后重试。');
    }
    if (!retain) unregister();
  }
  function notifyError(error) {
    getWindow()?.webContents.send('audio-shortcuts:error', { owner, message: error.message });
  }
  function begin() {
    end(owner);
    // 上次注销失败的组合仍由当前窗口持有，重新开始前必须释放。
    if (registered.size) unregister();
    owner = randomUUID();
    hookedWindow = getWindow();
    hookedWindow.hookWindowMessage(WM_HOTKEY, wParam => {
      const id = wParam.readUInt32LE(0);
      const action = ACTIONS[id - FIRST_HOTKEY_ID];
      if (owner && roomId && !suspended && !blockers.size && registered.has(id) && action) {
        if (action === 'pushToTalk') {
          try { if (needsRelease || !pressed()) return; }
          catch { releaseHold(); notifyError(new Error('无法读取按键状态，请重新设置快捷键。')); return; }
          held = true;
          hookedWindow.webContents.send('audio-shortcuts:hold', { owner, roomId, sequence: ++holdSequence, held: true });
        } else hookedWindow.webContents.send('audio-shortcuts:action', { owner, roomId, action });
      }
    });
    return owner;
  }
  function configure(token, value, nextPushToTalk = false) {
    requireOwner(token);
    const next = validateBindings(value);
    if (typeof nextPushToTalk !== 'boolean') throw new Error('发言模式无效');
    const window = getWindow();
    // 录入或恢复失败可能已经清掉绑定，只有当前窗口仍持有所有所需注册才可复用。
    if (roomId && !suspended && window && window === hookedWindow && !window.isDestroyed()
        && nextPushToTalk === pushToTalk && ACTIONS.every((action, index) => {
          if (next[action] !== bindings[action]) return false;
          const id = FIRST_HOTKEY_ID + index;
          return next[action] && (action !== 'pushToTalk' || pushToTalk)
            ? registered.get(id) === window : !registered.has(id);
        })) return;
    const previous = bindings;
    const previousMode = pushToTalk;
    unregister();
    suspended = false;
    pushToTalk = nextPushToTalk;
    try { register(next, Boolean(roomId)); }
    catch (error) {
      pushToTalk = previousMode;
      try { register(previous, true); waitForRelease(); } catch (restoreError) { notifyError(restoreError); }
      throw error;
    }
    bindings = next;
    waitForRelease();
  }
  function activate(token, nextRoom) {
    requireOwner(token);
    if (nextRoom !== null && (typeof nextRoom !== 'string' || nextRoom.length > 200 || !nextRoom)) throw new Error('快捷键房间无效');
    unregister();
    roomId = nextRoom;
    if (!suspended) register(bindings, true);
    waitForRelease();
  }
  function capture(token, enabled) {
    requireOwner(token);
    if (typeof enabled !== 'boolean') throw new Error('快捷键录入状态无效');
    unregister();
    suspended = enabled;
    if (!suspended) register(bindings, true);
    waitForRelease();
  }
  function end(token) {
    if (!owner || token !== owner) return;
    releaseHold();
    roomId = null;
    suspended = true;
    try { unregister(); }
    finally {
      hookedWindow?.unhookWindowMessage(WM_HOTKEY);
      hookedWindow = undefined;
      owner = undefined;
      bindings = { microphone: '', listening: '', pushToTalk: '', recording: '' };
      pushToTalk = false;
    }
  }
  function readHold(token, currentRoom, sequence) {
    requireOwner(token);
    if (typeof currentRoom !== 'string' || !Number.isSafeInteger(sequence) || sequence < 0) throw new Error('按键说话会话无效');
    if (!pushToTalk || !held || blockers.size || suspended || currentRoom !== roomId || sequence !== holdSequence) return false;
    if (!pressed()) { releaseHold(); return false; }
    return true;
  }
  function transmissionAllowed() {
    if (!owner || !roomId || !pushToTalk || !held || suspended || blockers.size) return false;
    try { if (pressed()) return true; }
    catch { notifyError(new Error('无法读取按键状态，请重新设置快捷键。')); }
    releaseHold();
    return false;
  }
  function waitForRelease() {
    updateActivity();
    clearInterval(releaseTimer); releaseTimer = undefined;
    if (!blockers.size && !suspended && owner && roomId && pushToTalk && bindings.pushToTalk) {
      try { needsRelease ||= pressed(); }
      catch { needsRelease = true; notifyError(new Error('无法读取按键状态，请重新设置快捷键。')); return; }
      if (!needsRelease) return;
      // 锁屏／休眠后必须先见到组合松开，旧的排队消息不能重新开口。
      releaseTimer = setInterval(() => {
        try { if (pressed()) return; needsRelease = false; }
        catch { notifyError(new Error('无法读取按键状态，请重新设置快捷键。')); }
        clearInterval(releaseTimer); releaseTimer = undefined;
      }, 50);
      releaseTimer.unref?.();
    }
  }
  function block(reason, enabled) {
    if (enabled) { blockers.add(reason); needsRelease ||= held; releaseHold(); }
    else blockers.delete(reason);
    waitForRelease();
  }
  return { begin, configure, activate, capture, end, readHold, block, transmissionAllowed, clear: () => end(owner) };
}

module.exports = { createAudioShortcuts, parseBinding, validateBindings };
