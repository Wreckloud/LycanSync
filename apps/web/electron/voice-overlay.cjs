const { resolve, sep } = require('node:path');
const { pathToFileURL } = require('node:url');
const { randomUUID } = require('node:crypto');

const OVERLAY_URL = 'lycan://overlay/overlay.html';
const DEFAULT_SETTINGS = { enabled: false, captureExcluded: false, mode: 'all', scale: 100,
  displayId: null, x: 0, y: 0.75 };

function validateSettings(value) {
  if (!value || typeof value.enabled !== 'boolean' || typeof value.captureExcluded !== 'boolean'
      || !['all', 'speaking'].includes(value.mode)
      || !Number.isInteger(value.scale) || value.scale < 75 || value.scale > 150
      || (value.displayId !== null && !Number.isInteger(value.displayId))
      || !Number.isFinite(value.x) || value.x < 0 || value.x > 1
      || !Number.isFinite(value.y) || value.y < 0 || value.y > 1) throw new Error('屏幕覆盖设置无效');
  return Object.fromEntries(Object.keys(DEFAULT_SETTINGS).map((key) => [key, value[key]]));
}

function validateSnapshot(value) {
  if (!value || !Number.isSafeInteger(value.sequence) || value.sequence < 0
      || (value.roomId !== null && (typeof value.roomId !== 'string' || value.roomId.length > 256))
      || !['connected', 'reconnecting', 'hidden'].includes(value.status)
      || !Array.isArray(value.members)) throw new Error('屏幕覆盖状态无效');
  const identities = new Set();
  const members = value.members.map((member) => {
    if (!member || typeof member.identity !== 'string' || !member.identity || member.identity.length > 256
        || identities.has(member.identity) || typeof member.name !== 'string' || member.name.length > 256
        || !['microphone', 'listening', 'speaking'].every((key) => typeof member[key] === 'boolean')) {
      throw new Error('屏幕覆盖成员无效');
    }
    identities.add(member.identity);
    return { identity: member.identity, name: member.name, microphone: member.microphone,
      listening: member.listening, speaking: member.microphone && member.listening && member.speaking };
  });
  let portraits;
  if (value.portraits !== undefined) {
    if (!Array.isArray(value.portraits) || JSON.stringify(value.portraits).length > 8 * 1024 * 1024) {
      throw new Error('屏幕覆盖头像过大');
    }
    portraits = value.portraits.map((portrait) => {
      if (!portrait || !identities.has(portrait.identity) || typeof portrait.avatar !== 'string'
          || (portrait.avatar !== '' && !/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(portrait.avatar))) {
        throw new Error('屏幕覆盖头像无效');
      }
      return { identity: portrait.identity, avatar: portrait.avatar };
    });
  }
  return { sequence: value.sequence, roomId: value.roomId, status: value.status, members, portraits };
}

// 独立 session 只提供覆盖页静态资源，不注册业务代理，也不接收登录凭据。
function createOverlayPage({ rendererRoot, devRendererUrl, fetch }) {
  return async (request) => {
    const url = new URL(request.url);
    if (url.protocol !== 'lycan:' || url.host !== 'overlay' || request.method !== 'GET') return new Response(null, { status: 403 });
    let path;
    try { path = decodeURIComponent(url.pathname); }
    catch { return new Response(null, { status: 400 }); }
    if (path.split(/[\\/]/).includes('..')) return new Response(null, { status: 403 });
    const allowed = path === '/overlay.html' || path === '/annotation-overlay.html' || /^\/assets\/[\w.-]+$/.test(path)
      || (devRendererUrl && (path.startsWith('/src/overlay/') || path === '/src/components/Avatar.vue'
        || path === '/src/rtc/annotationGeometry.ts'
        || path.startsWith('/node_modules/.vite/')
        || path === '/@vite/client' || path === '/@id/__x00__plugin-vue:export-helper'
        || path === '/node_modules/vite/dist/client/env.mjs'));
    if (!allowed) return new Response(null, { status: 404 });
    const file = resolve(rendererRoot, `.${path}`);
    if (!file.startsWith(rendererRoot + sep)) return new Response(null, { status: 403 });
    try {
      const target = devRendererUrl ? new URL(url.pathname + url.search, devRendererUrl).href : pathToFileURL(file).href;
      const response = await fetch(target);
      const headers = new Headers(response.headers);
      headers.set('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'");
      headers.set('Cache-Control', 'no-store');
      return new Response(response.body, { status: response.status, headers });
    } catch { return new Response(null, { status: 404 }); }
  };
}

function createVoiceOverlay({ BrowserWindow, screen, session, net, rendererRoot, devRendererUrl, defaultDisplay,
  onError, onPlacement, onEditingChange, onDiagnostic }) {
  let owner = null;
  let initialized = false;
  let overlay;
  let ready = false;
  let failed = false;
  let editing = false;
  let settings = { ...DEFAULT_SETTINGS };
  let snapshot = { sequence: -1, roomId: null, status: 'hidden', members: [] };
  let portraits = new Map();
  let lastView;
  let portraitRevision = 0;
  let appliedSettings;
  let overlaySession;
  let appliedBounds;
  let editDisplay;
  let userMoving = false;
  let automaticDisplay;
  let holdTimer;
  let readyTimer;
  const speakingUntil = new Map();

  function reportFailure(stage) {
    if (failed) return;
    failed = true;
    editing = false;
    onDiagnostic({ stage });
    destroyWindow();
    onError(settings.enabled ? '屏幕覆盖不可用，请在设置中关闭后重新开启；语音不受影响。'
      : '屏幕覆盖不可用，请重新开启；语音不受影响。');
  }

  function display() {
    return screen.getAllDisplays().find((item) => item.id === (settings.displayId ?? automaticDisplay))
      ?? screen.getPrimaryDisplay();
  }

  function view() {
    const connected = snapshot.status === 'connected';
    const members = (snapshot.status === 'hidden' ? [] : snapshot.members).map((member) => ({
      ...member, speaking: connected && member.speaking,
      visible: settings.mode === 'all' || (connected && (member.speaking || (speakingUntil.get(member.identity) ?? 0) > Date.now())),
      avatar: portraits.get(member.identity) ?? '',
    }));
    if (editing && snapshot.status === 'hidden') [
      { name: '狼', microphone: true, listening: true },
      { name: 'wolf', microphone: false, listening: true },
      { name: '非常个性的昵称用户', microphone: false, listening: false },
    ].forEach((member, index) => members.push({
      identity: `overlay-preview-${index}`, ...member, speaking: false, visible: true, avatar: '',
    }));
    // 按完整名单估算最长昵称宽度，说话状态切换不反复改变窗口宽度。
    const nameWidth = Math.max(15, ...members.map((member) => Array.from(member.name).reduce((width, character) =>
      width + (/[^\u0000-\u00ff]/.test(character) ? 15 : 9), 0)));
    const columnWidth = Math.min(display().workArea.width - 4, Math.ceil((28 + 6 + nameWidth + 2) * settings.scale / 100));
    return { settings, editing, columnWidth, status: snapshot.status, members };
  }

  function place(count, columnWidth, preservePlacement) {
    if (!overlay) return;
    const area = display().workArea;
    const rowHeight = Math.ceil(34 * settings.scale / 100);
    const maxRows = Math.max(1, Math.floor((area.height - 4) / rowHeight));
    const rows = Math.max(1, Math.min(count, maxRows));
    const columns = Math.max(1, Math.ceil(count / rows));
    const width = Math.min(area.width, columnWidth * columns + 4);
    const height = Math.min(area.height, rows * rowHeight + 4);
    if (preservePlacement && appliedBounds && (appliedBounds.width !== width || appliedBounds.height !== height)) {
      const left = settings.x > 0.5 ? appliedBounds.x + appliedBounds.width - width : appliedBounds.x;
      const x = settings.x === 0 || settings.x === 1 ? settings.x
        : Math.max(0, Math.min(1, (left - area.x) / Math.max(1, area.width - width)));
      const y = Math.max(0, Math.min(1, (appliedBounds.y - area.y) / Math.max(1, area.height - height)));
      if (settings.x !== x || settings.y !== y) {
        settings = { ...settings, x, y };
        onPlacement(settings);
      }
    }
    const bounds = { x: area.x + Math.round((area.width - width) * settings.x),
      y: area.y + Math.round((area.height - height) * settings.y), width, height };
    if (!appliedBounds || Object.keys(bounds).some((key) => appliedBounds[key] !== bounds[key])) {
      appliedBounds = bounds;
      overlay.setBounds(bounds);
    }
  }

  function destroyWindow() {
    const previous = overlay;
    overlay = undefined;
    ready = false;
    userMoving = false;
    clearTimeout(readyTimer);
    lastView = undefined;
    appliedSettings = undefined;
    appliedBounds = undefined;
    if (previous && !previous.isDestroyed()) previous.destroy();
  }

  function refreshWindow(preservePlacement = false) {
    const visible = owner && settings.enabled && (editing || (snapshot.roomId && snapshot.status !== 'hidden'));
    if (!visible || failed) { destroyWindow(); return; }
    if (!overlay) {
      overlay = new BrowserWindow({ width: 100, height: 64, show: false,
        frame: false, thickFrame: false, transparent: true, hasShadow: false, resizable: false, maximizable: false,
        fullscreenable: false, skipTaskbar: true, focusable: editing, title: 'LycanSync 屏幕覆盖',
        webPreferences: { session: overlaySession, preload: resolve(__dirname, 'voice-overlay-preload.cjs'),
          contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false },
      });
      const current = overlay;
      readyTimer = setTimeout(() => {
        if (overlay === current && !ready) reportFailure('voiceOverlayReadyTimeout');
      }, 10_000);
      // 开启排除捕获时，在第一次显示前设定保护，避免暴露首帧。
      if (settings.captureExcluded) current.setContentProtection(true);
      current.setAlwaysOnTop(true, 'screen-saver');
      current.setIgnoreMouseEvents(!editing);
      appliedSettings = { editing, captureExcluded: settings.captureExcluded };
      onDiagnostic({ stage: 'voiceOverlayCreated', ...appliedSettings });
      current.setMenu(null);
      current.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      current.webContents.on('will-navigate', (event) => event.preventDefault());
      current.webContents.on('will-attach-webview', (event) => event.preventDefault());
      current.webContents.on('render-process-gone', () => { if (overlay === current) reportFailure('voiceOverlayRendererGone'); });
      current.webContents.on('did-fail-load', () => { if (overlay === current) reportFailure('voiceOverlayLoadFailed'); });
      current.on('closed', () => {
        if (overlay === current) reportFailure('voiceOverlayClosedUnexpectedly');
      });
      current.on('will-move', () => { if (overlay === current && editing) userMoving = true; });
      current.on('moved', () => {
        if (overlay !== current || !editing || !userMoving) return;
        userMoving = false;
        if (!screen.getAllDisplays().some((item) => item.id === editDisplay)) {
          correctPlacement();
          return;
        }
        const bounds = current.getBounds();
        // 系统校正与程序布局不保存为用户拖动，断屏时仍保留原显示器偏好。
        if (appliedBounds && Object.keys(bounds).every((key) => Math.abs(bounds[key] - appliedBounds[key]) <= 1)) {
          refresh();
          return;
        }
        const target = screen.getDisplayMatching(bounds);
        const area = target.workArea;
        const freeWidth = Math.max(1, area.width - bounds.width);
        const left = bounds.x - area.x;
        // 离开边缘的小幅拖动也要生效，只有朝边缘移动时才吸附。
        const deltaX = bounds.x - (appliedBounds?.x ?? bounds.x);
        const changedDisplay = target.id !== editDisplay;
        const x = left <= 24 && (changedDisplay || deltaX < 0) ? 0
          : freeWidth - left <= 24 && (changedDisplay || deltaX > 0) ? 1
            : Math.max(0, Math.min(1, left / freeWidth));
        const placement = { ...settings, displayId: settings.displayId === null && !changedDisplay ? null : target.id,
          x,
          y: Math.max(0, Math.min(1, (bounds.y - area.y) / Math.max(1, area.height - bounds.height))) };
        settings = placement;
        editDisplay = target.id;
        appliedBounds = bounds;
        refresh(true);
        if (settings === placement) onPlacement(settings);
      });
      void current.loadURL(OVERLAY_URL).catch(() => { if (overlay === current) reportFailure('voiceOverlayLoadFailed'); });
    }
    if (appliedSettings.editing !== editing) {
      overlay.setFocusable(editing);
      overlay.setIgnoreMouseEvents(!editing);
    }
    if (appliedSettings.captureExcluded !== settings.captureExcluded) overlay.setContentProtection(settings.captureExcluded);
    appliedSettings = { editing, captureExcluded: settings.captureExcluded };
    // 等原生拖动结束再更新尺寸，避免名单变化时把窗口拉回上次保存的位置。
    if (userMoving) return;
    const nextView = view();
    const count = nextView.members.filter((member) => editing || member.visible).length;
    place(count, nextView.columnWidth, preservePlacement);
    nextView.settings = settings;
    if (ready) {
      // 头像仅随资料变化发送，说话事件只携带轻量成员状态。
      const roster = `${portraitRevision}:${JSON.stringify(nextView.members.map(member => member.identity))}`;
      const message = { ...nextView, members: nextView.members.map(({ avatar, ...member }) => member) };
      if (lastView !== roster) message.portraits = nextView.members.map(({ identity, avatar }) => ({ identity, avatar }));
      lastView = roster;
      overlay.webContents.send('voice-overlay:view', message);
      if ((count || editing) && !overlay.isVisible()) overlay.showInactive();
      else if (!count && !editing && overlay.isVisible()) overlay.hide();
    }
  }

  function refresh(preservePlacement = false) {
    try { refreshWindow(preservePlacement); }
    catch { reportFailure('voiceOverlayWindowFailed'); }
  }

  function initialize() {
    try {
      overlaySession = session.fromPartition('voice-overlay');
      overlaySession.protocol.handle('lycan', createOverlayPage({ rendererRoot, devRendererUrl, fetch: (url) => net.fetch(url) }));
      overlaySession.setPermissionCheckHandler(() => false);
      overlaySession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
      overlaySession.setDisplayMediaRequestHandler((_request, callback) => callback({}));
      overlaySession.on('will-download', (event) => event.preventDefault());
      overlaySession.webRequest.onBeforeRequest((details, callback) => {
        callback({ cancel: !details.url.startsWith('lycan://overlay/') && !details.url.startsWith('data:image/') });
      });
      initialized = true;
    } catch { reportFailure('voiceOverlayInitializationFailed'); }
  }

  function clear() {
    if (!owner) return;
    owner = null;
    editing = false;
    failed = false;
    snapshot = { sequence: -1, roomId: null, status: 'hidden', members: [] };
    portraits.clear();
    speakingUntil.clear();
    clearTimeout(holdTimer);
    destroyWindow();
  }

  function requireOwner(token) {
    if (!owner || token !== owner) throw new Error('屏幕覆盖会话已结束');
  }

  function scheduleSpeakingExpiry() {
    clearTimeout(holdTimer);
    const now = Date.now();
    const expiry = [...speakingUntil.values()].filter((until) => Number.isFinite(until) && until > now);
    if (expiry.length) holdTimer = setTimeout(() => {
      refresh();
      scheduleSpeakingExpiry();
    }, Math.min(...expiry) - now);
  }

  function correctPlacement() {
    if (!overlay) return;
    if (editing && !screen.getAllDisplays().some((item) => item.id === editDisplay)) {
      editing = false;
      userMoving = false;
      onEditingChange(false);
    }
    if (userMoving) return;
    appliedBounds = undefined;
    refresh();
  }

  return {
    initialize,
    begin() {
      if (!initialized) throw new Error('屏幕覆盖初始化失败');
      clear(); automaticDisplay = defaultDisplay(); owner = randomUUID(); return owner;
    },
    end(token) { if (token === owner) clear(); },
    clear,
    configure(token, value) {
      requireOwner(token);
      const next = validateSettings(value);
      if (failed && settings.enabled && next.enabled) throw new Error('请先关闭覆盖再重新开启');
      const previous = settings;
      const previousAutomaticDisplay = automaticDisplay;
      if (!previous.enabled) failed = false;
      try {
        if (next.displayId === null && (!previous.enabled || previous.displayId !== null)) automaticDisplay = defaultDisplay();
        settings = next;
        if (editing && previous.displayId !== next.displayId) editDisplay = display().id;
        refreshWindow();
      } catch {
        // 配置回包由原生应用结果决定，失败时保留上次确认的设置。
        settings = previous;
        automaticDisplay = previousAutomaticDisplay;
        reportFailure('voiceOverlayWindowFailed');
        throw new Error('覆盖设置未能应用');
      }
      if (!next.enabled) {
        editing = false;
        failed = false;
        snapshot = { ...snapshot, roomId: null, status: 'hidden', members: [] };
        portraits.clear();
        speakingUntil.clear();
        clearTimeout(holdTimer);
      }
      onDiagnostic({ stage: 'voiceOverlayConfigured', enabled: settings.enabled, mode: settings.mode,
        captureExcluded: settings.captureExcluded, scale: settings.scale });
      return settings;
    },
    update(token, value) {
      requireOwner(token);
      if (!settings.enabled) return;
      const next = validateSnapshot(value);
      if (next.sequence <= snapshot.sequence) return;
      if (snapshot.roomId !== next.roomId) {
        if (next.roomId && !editing && settings.displayId === null) automaticDisplay = defaultDisplay();
        portraits.clear(); speakingUntil.clear(); lastView = undefined;
      }
      if (next.portraits) {
        portraits = new Map(next.portraits.map((item) => [item.identity, item.avatar]));
        portraitRevision++;
      }
      const identities = new Set(next.members.map((member) => member.identity));
      for (const identity of portraits.keys()) if (!identities.has(identity)) portraits.delete(identity);
      const now = Date.now();
      for (const member of next.members) {
        if (next.status !== 'connected' || !member.microphone || !member.listening) speakingUntil.delete(member.identity);
        else if (member.speaking) speakingUntil.set(member.identity, Infinity);
        else if (speakingUntil.get(member.identity) === Infinity) speakingUntil.set(member.identity, now + 500);
      }
      for (const identity of speakingUntil.keys()) if (!identities.has(identity)) speakingUntil.delete(identity);
      snapshot = next;
      scheduleSpeakingExpiry();
      refresh();
    },
    edit(token, enabled) {
      requireOwner(token);
      if (typeof enabled !== 'boolean') throw new Error('编辑状态无效');
      if (failed && enabled) throw new Error('请先关闭覆盖再重新开启');
      const entering = !editing && settings.enabled && enabled;
      if (entering && settings.displayId === null) {
        const previousDisplay = display().id;
        automaticDisplay = defaultDisplay();
        if (display().id !== previousDisplay) appliedBounds = undefined;
      }
      editing = settings.enabled && enabled;
      if (editing) editDisplay = display().id;
      else userMoving = false;
      // 去掉编辑或测试名单后保留内容顶部和所靠边缘，不按新窗口高度重新居中。
      refresh(true);
      return editing;
    },
    ready(event) {
      if (!overlay || event.sender !== overlay.webContents || event.senderFrame !== overlay.webContents.mainFrame
          || event.senderFrame.url !== OVERLAY_URL) throw new Error('请求来源无效');
      ready = true;
      clearTimeout(readyTimer);
      refresh();
    },
    correctPlacement,
    displays() { return screen.getAllDisplays().map(({ id, label }, index) => ({ id, label: `屏幕 ${index + 1}${label ? ` · ${label}` : ''}` })); },
  };
}

module.exports = { createVoiceOverlay, createOverlayPage, validateSettings, validateSnapshot, DEFAULT_SETTINGS };
