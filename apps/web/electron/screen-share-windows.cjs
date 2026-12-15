const { resolve } = require('node:path');

const VIEWER_PAGE = 'lycan://app/viewer.html';
const VIEWER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const READY_TIMEOUT_MS = 8000;
const WATCHING_MIN_WIDTH = 480;
const WATCHING_MIN_HEIGHT = 240;
const MINI_LONG_SIDE = 320;
const MINI_SHORT_SIDE = 180;

function viewerId(url, frameName) {
  if (typeof url !== 'string' || !url.startsWith(`${VIEWER_PAGE}#`)) return undefined;
  const id = url.slice(VIEWER_PAGE.length + 1);
  return VIEWER_ID.test(id) && (frameName === `lycan-viewer-${id}`
    || frameName === `lycan-watching-${id}`) ? id : undefined;
}

function windowVisible(window) {
  return !window.isDestroyed() && window.isVisible() && !window.isMinimized();
}

function isMini(bounds) {
  return bounds.width < WATCHING_MIN_WIDTH || bounds.height < WATCHING_MIN_HEIGHT;
}

function createScreenShareWindows(workAreaFor) {
  const viewers = new Map();
  let mainWindow;
  let detachMain;

  function sendMain(channel, value) {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send(channel, value);
    }
  }

  function state(entry) {
    const window = entry.window;
    const current = { visible: windowVisible(window), focused: window.isFocused(), pinned: window.isAlwaysOnTop() };
    if (entry.watching) current.maximized = window.isMaximized();
    return current;
  }

  function publishState(entry, snapshot) {
    if (!entry.ready || entry.window.isDestroyed()) return;
    const current = snapshot ?? state(entry);
    const previous = entry.lastState;
    if (previous && previous.visible === current.visible && previous.focused === current.focused
        && previous.pinned === current.pinned && previous.maximized === current.maximized) return;
    entry.window.webContents.send('viewer:state', current);
    entry.lastState = current;
  }

  function applyPin(entry, enabled, enhanced) {
    const window = entry.window;
    if (enabled && enhanced) {
      window.setAlwaysOnTop(true, 'screen-saver');
      // Windows 切换层级后可能通知已置顶但实际仍未置顶，仅在读回失败时清除旧状态再申请一次。
      if (!window.isAlwaysOnTop()) {
        window.setAlwaysOnTop(false);
        window.setAlwaysOnTop(true, 'screen-saver');
      }
      if (window.isAlwaysOnTop() && windowVisible(window)) window.moveTop();
    } else {
      window.setAlwaysOnTop(enabled);
    }
    return state(entry);
  }

  function forget(entry, failed) {
    if (viewers.get(entry.id) !== entry) return;
    // 先撤销登记，销毁和迟到的就绪通知都不能再接回旧窗口。
    viewers.delete(entry.id);
    clearTimeout(entry.timer);
    sendMain('viewer:closed', { id: entry.id, failed });
  }

  function destroy(entry, failed = false) {
    forget(entry, failed);
    if (entry.window && !entry.window.isDestroyed()) entry.window.destroy();
  }

  function closeAll() {
    for (const entry of [...viewers.values()]) destroy(entry);
  }

  function trustedEntry(event) {
    const entry = [...viewers.values()].find((candidate) => candidate.window?.webContents === event.sender);
    if (!entry || entry.window.isDestroyed() || event.senderFrame !== event.sender.mainFrame
        || event.senderFrame.url !== `${VIEWER_PAGE}#${entry.id}`) throw new Error('观看窗口请求来源无效。');
    return entry;
  }

  function watchingEntry(event) {
    const entry = trustedEntry(event);
    if (!entry.ready || !entry.watching) throw new Error('观看窗口不可用。');
    return entry;
  }

  // 从屏幕角落切到大窗时向工作区内展开，保留原小窗的位置供返回。
  function place(window, bounds, area = workAreaFor(bounds)) {
    const width = Math.min(bounds.width, area.width);
    const height = Math.min(bounds.height, area.height);
    window.setBounds({
      width, height,
      x: Math.max(area.x, Math.min(bounds.x, area.x + area.width - width)),
      y: Math.max(area.y, Math.min(bounds.y, area.y + area.height - height)),
    });
  }

  function fitMini(entry, bounds, edge = '') {
    const area = workAreaFor(bounds);
    const portrait = entry.aspect < 1;
    const minWidth = portrait ? MINI_SHORT_SIDE : MINI_LONG_SIDE;
    const minHeight = portrait ? MINI_LONG_SIDE : MINI_SHORT_SIDE;
    // 极窄或极宽的来源无法同时贴边和容纳工具栏，优先让窗口完整留在屏幕内。
    const aspect = Math.max(minWidth / area.height, Math.min(entry.aspect, area.width / minHeight));
    let targetWidth = Math.min(bounds.width, bounds.height * aspect);
    // 拖动单边时按该边定尺寸，拖角或到达旧下限时让完整画面落在框内。
    if (isMini(bounds)) {
      if (edge === 'left' || edge === 'right') targetWidth = bounds.width;
      if (edge === 'top' || edge === 'bottom') targetWidth = bounds.height * aspect;
    }
    const width = Math.round(Math.min(area.width, area.height * aspect, Math.max(targetWidth, minWidth, minHeight * aspect)));
    const height = Math.round(width / aspect);
    place(entry.window, {
      width, height,
      x: bounds.x + (edge.includes('left') ? bounds.width - width : 0),
      y: bounds.y + (edge.includes('top') ? bounds.height - height : 0),
    }, area);
  }

  function watchResize(entry) {
    const window = entry.window;
    let start, edge;
    window.on('will-resize', (_event, _bounds, details) => {
      entry.returnToMini = false;
      start ??= window.getBounds();
      edge = details.edge;
    });
    window.on('resized', () => {
      const previous = start;
      start = undefined;
      if (!previous || !entry.aspect || window.isMaximized() || window.isFullScreen()) return;
      const bounds = window.getBounds();
      if (!isMini(previous)) entry.normalBounds = previous;
      else entry.miniBounds = previous;
      // 松手后只校正一次，普通尺寸仍可自由缩放。
      if (isMini(bounds) || (bounds.width === WATCHING_MIN_WIDTH && bounds.height === WATCHING_MIN_HEIGHT)) {
        fitMini(entry, bounds, edge);
      }
    });
  }

  function attach(window) {
    closeAll();
    detachMain?.();
    mainWindow = window;
    const contents = window.webContents;
    let lastVisible;
    const visibility = () => {
      const visible = windowVisible(window);
      if (lastVisible === visible) return;
      sendMain('window:visibility', visible);
      lastVisible = visible;
    };
    const onLoaded = () => {
      lastVisible = undefined;
      visibility();
    };
    const onClosed = () => { closeAll(); detachMain?.(); mainWindow = undefined; };
    const onCreated = (child, details) => {
      const id = viewerId(details.url, details.frameName);
      const entry = viewers.get(id);
      if (!entry || entry.window) { child.destroy(); return; }
      entry.window = child;
      if (entry.watching) watchResize(entry);
      child.setMenu(null);
      child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      child.webContents.on('will-navigate', (event, url) => {
        if (entry.ready || url !== `${VIEWER_PAGE}#${id}`) event.preventDefault();
      });
      child.webContents.on('will-redirect', (event) => event.preventDefault());
      child.webContents.on('will-attach-webview', (event) => event.preventDefault());
      child.webContents.on('render-process-gone', () => destroy(entry, true));
      child.webContents.on('did-fail-load', (_event, _code, _description, _url, isMainFrame) => {
        if (isMainFrame) destroy(entry, true);
      });
      child.on('closed', () => forget(entry, false));
      const stateEvents = ['show', 'hide', 'minimize', 'restore', 'focus', 'blur', 'always-on-top-changed'];
      if (entry.watching) stateEvents.push('maximize', 'unmaximize');
      for (const name of stateEvents) {
        child.on(name, () => publishState(entry));
      }
      // 移动／缩放也要释放按键；恢复焦点只恢复显示，输入须由用户重新点击激活。
      for (const name of ['blur', 'hide', 'minimize', 'will-move', 'will-resize']) {
        child.on(name, () => { if (entry.ready && !child.isDestroyed()) child.webContents.send('viewer:disarm'); });
      }
    };
    contents.setWindowOpenHandler(({ url, frameName, disposition, postBody }) => {
      const id = viewerId(url, frameName);
      if (!id || viewers.has(id) || window.isDestroyed() || postBody || disposition === 'background-tab') return { action: 'deny' };
      const watching = frameName === `lycan-watching-${id}`;
      const entry = { id, window: undefined, ready: false, watching, pinRequested: watching };
      entry.timer = setTimeout(() => destroy(entry, true), READY_TIMEOUT_MS);
      entry.timer.unref?.();
      viewers.set(id, entry);
      return { action: 'allow', outlivesOpener: false, overrideBrowserWindowOptions: {
        // 观看窗沿用 window.open 按画面比例计算的尺寸，远控窗保持原尺寸。
        ...(watching ? { minWidth: WATCHING_MIN_WIDTH } : { width: 960, height: 600, minWidth: 320 }), minHeight: WATCHING_MIN_HEIGHT,
        frame: !watching, show: false, backgroundColor: '#10151a', title: 'LycanSync · 观看共享', icon: resolve(__dirname, 'app-windows.ico'),
        autoHideMenuBar: true, alwaysOnTop: watching, resizable: true, maximizable: true, minimizable: true,
        // 与主窗口保持同进程安全设置，复用轨道；观看页只直接安装自己的固定窗口桥。
        webPreferences: { preload: resolve(__dirname, 'viewer-preload.cjs'), sandbox: true,
          contextIsolation: true, nodeIntegration: false, webSecurity: true },
      } };
    });
    contents.on('did-create-window', onCreated);
    contents.on('did-finish-load', onLoaded);
    for (const name of ['show', 'hide', 'minimize', 'restore']) window.on(name, visibility);
    window.once('closed', onClosed);
    detachMain = () => {
      contents.removeListener('did-create-window', onCreated);
      contents.removeListener('did-finish-load', onLoaded);
      for (const name of ['show', 'hide', 'minimize', 'restore']) window.removeListener(name, visibility);
      window.removeListener('closed', onClosed);
      detachMain = undefined;
    };
  }

  return {
    attach, closeAll,
    mainVisible: () => Boolean(mainWindow && windowVisible(mainWindow)),
    focus(id) {
      const entry = viewers.get(id);
      if (!entry?.window || entry.window.isDestroyed()) throw new Error('观看窗口已失效。');
      if (!entry.ready) return;
      if (entry.window.isMinimized()) entry.window.restore();
      // 已显示的窗口只唤回焦点，避免重复 show 引起窗口重绘闪烁。
      if (!entry.window.isVisible()) entry.window.show();
      if (!entry.window.isFocused()) entry.window.focus();
      // 只在用户主动唤回时重新提到前面，避免和其他置顶窗口反复争抢。
      if (entry.pinRequested && entry.enhancedPin && entry.window.isAlwaysOnTop()) entry.window.moveTop();
    },
    ready(event) {
      const entry = trustedEntry(event);
      if (!entry.ready) {
        entry.ready = true;
        clearTimeout(entry.timer);
        entry.window.show();
      }
      return state(entry);
    },
    pin(event, enabled) {
      const entry = trustedEntry(event);
      if (!entry.ready || typeof enabled !== 'boolean') throw new Error('置顶设置无效。');
      entry.pinRequested = enabled;
      const current = applyPin(entry, enabled, entry.enhancedPin);
      if (current.pinned !== enabled) throw new Error('系统未能确认窗口置顶。');
      publishState(entry, current);
      return current;
    },
    enhancePin(event, enabled) {
      const entry = watchingEntry(event);
      if (typeof enabled !== 'boolean') throw new Error('增强置顶设置无效。');
      // 系统可能没有落实默认置顶。只有用户主动取消图钉才跳过重新申请。
      if (entry.pinRequested) applyPin(entry, true, enabled);
      entry.enhancedPin = enabled;
      publishState(entry);
      return { requested: entry.pinRequested, pinned: entry.window.isAlwaysOnTop() };
    },
    opacity(event, percent) {
      const { window } = watchingEntry(event);
      if (!Number.isInteger(percent) || percent < 40 || percent > 100) throw new Error('窗口不透明度无效。');
      window.setOpacity(percent / 100);
    },
    layout(event, mode, aspect) {
      const entry = watchingEntry(event);
      const window = entry.window;
      if (mode === 'toggle') {
        if (!entry.aspect || window.isMaximized() || window.isFullScreen()) return;
        const bounds = window.getBounds();
        if (isMini(bounds)) {
          entry.miniBounds = bounds;
          place(window, entry.normalBounds ?? { ...bounds, width: 960, height: 540 });
        } else {
          entry.normalBounds = bounds;
          fitMini(entry, entry.miniBounds ?? { ...bounds, width: MINI_LONG_SIDE, height: MINI_SHORT_SIDE });
        }
        return;
      }
      if (mode === 'single') {
        if (!Number.isFinite(aspect) || aspect <= 0) throw new Error('共享画面比例无效。');
        const bounds = window.getBounds();
        entry.aspect = aspect;
        window.setMinimumSize(...(aspect < 1 ? [MINI_SHORT_SIDE, MINI_LONG_SIDE] : [MINI_LONG_SIDE, MINI_SHORT_SIDE]));
        if (!window.isMaximized() && !window.isFullScreen()) {
          if (entry.returnToMini) fitMini(entry, entry.miniBounds);
          else if (isMini(bounds)) fitMini(entry, bounds);
        }
        entry.returnToMini = false;
        return;
      }
      if (mode !== 'cards' && mode !== 'regular') throw new Error('观看布局无效。');
      if (mode === 'cards' && window.isMaximized()) window.unmaximize();
      const bounds = window.getBounds();
      if (isMini(bounds)) entry.miniBounds = bounds;
      entry.returnToMini = mode === 'cards' && isMini(bounds);
      entry.aspect = undefined;
      window.setMinimumSize(WATCHING_MIN_WIDTH, WATCHING_MIN_HEIGHT);
      if (mode === 'cards') {
        place(window, { ...bounds, width: Math.max(WATCHING_MIN_WIDTH, bounds.width), height: WATCHING_MIN_HEIGHT }, workAreaFor(bounds));
      } else if (isMini(bounds)) {
        place(window, entry.normalBounds ?? { ...bounds, width: 960, height: 540 });
      }
    },
    minimize(event) {
      watchingEntry(event).window.minimize();
    },
    toggleMaximize(event) {
      const { window } = watchingEntry(event);
      if (window.isMaximized()) window.unmaximize();
      else window.maximize();
    },
    move(event, offsetX, offsetY, cursor) {
      const { window } = watchingEntry(event);
      if (window.isMaximized() || window.isFullScreen() || !windowVisible(window)) return;
      // 只接受窗内按下的位置，跨屏时以系统光标坐标为准。
      const [width, height] = window.getSize();
      if (!Number.isInteger(offsetX) || !Number.isInteger(offsetY)
          || offsetX < 0 || offsetX >= width || offsetY < 0 || offsetY >= height) throw new Error('拖动位置无效。');
      window.setPosition(cursor.x - offsetX, cursor.y - offsetY);
    },
    fullscreen(event, enabled) {
      const entry = trustedEntry(event);
      if (!entry.ready || (enabled !== undefined && typeof enabled !== 'boolean')) throw new Error('全屏操作无效。');
      entry.window.webContents.send('viewer:disarm');
      entry.window.setFullScreen(enabled ?? !entry.window.isFullScreen());
    },
  };
}

module.exports = { createScreenShareWindows };
