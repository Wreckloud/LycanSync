const { resolve } = require('node:path');

const ANNOTATION_URL = 'lycan://overlay/annotation-overlay.html';
const RENDERER_READY_MS = 5_500;
const ACTIVE_STROKE_IDLE_MS = 6_000;
const STROKE_FADE_MS = 1_000;
const BRUSH_WIDTHS = [3, 5, 8, 12];
const WINDOW_REFRESH_MS = 80;
const WINDOW_PLACEMENT_LEASE_MS = 160;
const RECT_KEYS = ['x', 'y', 'width', 'height'];

function sameBounds(left, right) {
  return Boolean(left && right && RECT_KEYS.every(key => left[key] === right[key]));
}

function samePath(previous, path) {
  return previous && previous.color === path.color && previous.width === path.width
    && previous.fadeAt === path.fadeAt && previous.active === path.active
    && previous.points.length === path.points.length
    && path.points.every(([x, y], index) => previous.points[index][0] === x && previous.points[index][1] === y);
}

function validPaths(paths) {
  return Array.isArray(paths) && paths.length <= 512 && paths.every(path =>
    typeof path?.id === 'string' && path.id.length >= 1 && path.id.length <= 384
    && typeof path.color === 'string' && /^#[0-9a-f]{6}$/i.test(path.color)
    && (path.width === undefined || BRUSH_WIDTHS.includes(path.width))
    && (path.fadeAt === undefined || (Number.isSafeInteger(path.fadeAt) && path.fadeAt > 0))
    && (path.active === undefined || typeof path.active === 'boolean')
    && Array.isArray(path.points) && path.points.length >= 1 && path.points.length <= 64 && path.points.every(point =>
      Array.isArray(point) && point.length === 2 && point.every(value => Number.isInteger(value) && value >= 0 && value <= 1000)));
}

function displayBounds(screen, captureBounds) {
  const matches = screen.getAllDisplays().filter(display => {
    const physical = screen.dipToScreenRect(null, display.bounds);
    return RECT_KEYS.every(key => Math.abs(physical[key] - captureBounds[key]) <= 1);
  });
  return matches.length === 1 ? matches[0].bounds : undefined;
}

function windowBounds(screen, physical) {
  const displays = screen.getAllDisplays().filter(display => {
    const bounds = screen.dipToScreenRect(null, display.bounds);
    return physical.x >= bounds.x && physical.y >= bounds.y
      && physical.x + physical.width <= bounds.x + bounds.width
      && physical.y + physical.height <= bounds.y + bounds.height;
  });
  if (displays.length !== 1) return undefined;
  const bounds = screen.screenToDipRect(null, physical);
  const converted = screen.dipToScreenRect(null, bounds);
  return RECT_KEYS.every(key => Math.abs(converted[key] - physical[key]) <= 1)
    ? bounds : undefined;
}

function createAnnotationOverlay({ BrowserWindow, screen, session, getVideo, readWindowPlacement, onFailure, onDiagnostic, onMonitorVisibility }) {
  let current;
  let unavailableSessionId;

  function reportLifecycle(overlay, stage) {
    onDiagnostic?.({ stage, sourceKind: overlay.mode, captureExcluded: false });
  }

  function stop(sessionId) {
    if (!current || current.sessionId !== sessionId) return;
    const previous = current;
    current = undefined;
    clearTimeout(previous.timer);
    clearTimeout(previous.readyTimer);
    clearTimeout(previous.refresh);
    clearTimeout(previous.lease);
    if (previous.mode === 'monitor' && previous.sentPaths) onMonitorVisibility?.(sessionId, false);
    if (previous.window) reportLifecycle(previous, 'annotationOverlayDestroyed');
    if (previous.window && !previous.window.isDestroyed()) previous.window.destroy();
  }

  function fail(sessionId, reason) {
    unavailableSessionId = sessionId;
    stop(sessionId);
    onFailure(reason);
  }

  function conceal(overlay) {
    if (!overlay.window) return;
    if (overlay.window.isVisible()) {
      overlay.window.hide();
      if (overlay.mode === 'monitor') onMonitorVisibility?.(overlay.sessionId, false);
      reportLifecycle(overlay, 'annotationOverlayHidden');
    }
    overlay.sentPaths = undefined;
    if (overlay.ready) overlay.window.webContents.send('annotation-overlay:paths', []);
  }

  function hide(overlay) {
    clearTimeout(overlay.timer);
    clearTimeout(overlay.refresh);
    clearTimeout(overlay.lease);
    overlay.refresh = undefined;
    overlay.paths = [];
    overlay.discardedIds?.clear();
    overlay.placementValid = false;
    overlay.sample = undefined;
    overlay.placementVersion += 1;
    conceal(overlay);
  }

  function hasWindowPaths(overlay) {
    return overlay.paths.some(path => !overlay.discardedIds.has(path.id));
  }

  function resetWindowPlacement(overlay) {
    clearTimeout(overlay.refresh);
    clearTimeout(overlay.lease);
    overlay.refresh = undefined;
    overlay.sample = undefined;
    overlay.placementValid = false;
    overlay.placementVersion += 1;
    conceal(overlay);
  }

  function pruneTransientPaths(overlay) {
    clearTimeout(overlay.timer);
    const now = Date.now();
    let nextExpiry = Infinity;
    overlay.paths = overlay.paths.filter(path => {
      const expiry = path.fadeAt !== undefined ? path.fadeAt + STROKE_FADE_MS
        : path.active ? overlay.activeUntil : Infinity;
      if (expiry <= now) return false;
      nextExpiry = Math.min(nextExpiry, expiry);
      return true;
    });
    if (!overlay.paths.length) { hide(overlay); return; }
    if (overlay.mode === 'window' && !hasWindowPaths(overlay)) resetWindowPlacement(overlay);
    if (Number.isFinite(nextExpiry)) {
      overlay.timer = setTimeout(() => {
        if (current !== overlay) return;
        pruneTransientPaths(overlay);
        show(overlay);
      }, Math.min(nextExpiry - now, 2_147_483_647));
    }
  }

  function show(overlay) {
    if (!overlay.ready || !overlay.placementValid || !overlay.paths.length) return;
    const paths = overlay.mode === 'window'
      ? overlay.paths.filter(path => !overlay.discardedIds.has(path.id))
      : overlay.paths;
    if (!paths.length) { conceal(overlay); return; }
    // 保留当前绘制顺序和删除语义，已发送且未变化的笔迹只传 ID。
    const entries = paths.map(path => samePath(overlay.sentPaths?.get(path.id), path) ? path.id : path);
    overlay.window.webContents.send('annotation-overlay:paths', entries);
    overlay.sentPaths = new Map(paths.map(path => [path.id, path]));
    if (!overlay.window.isVisible()) {
      overlay.window.showInactive();
      if (overlay.mode === 'monitor') onMonitorVisibility?.(overlay.sessionId, true);
      reportLifecycle(overlay, 'annotationOverlayShown');
    }
  }

  function place(overlay, bounds) {
    const creating = !overlay.window;
    if (creating) {
      const window = overlay.window = new BrowserWindow({ ...bounds, show: false, frame: false, thickFrame: false, transparent: true,
        hasShadow: false, resizable: false, movable: false, fullscreenable: false, skipTaskbar: true, focusable: false,
        webPreferences: { session: session.fromPartition('voice-overlay'), preload: resolve(__dirname, 'annotation-overlay-preload.cjs'),
          contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false },
      });
      window.setMenu(null);
      window.setIgnoreMouseEvents(true);
      // 非激活窗口也须盖住宿主。窗口共享仍由前台和遮挡检查决定何时显示。
      window.setAlwaysOnTop(true, overlay.mode === 'monitor' ? 'screen-saver' : 'floating');
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      window.webContents.on('will-navigate', event => event.preventDefault());
      window.webContents.on('will-attach-webview', event => event.preventDefault());
      const rendererFailed = () => { if (current === overlay) fail(overlay.sessionId, 'rendererUnavailable'); };
      window.webContents.on('render-process-gone', rendererFailed);
      window.on('closed', rendererFailed);
      overlay.readyTimer = setTimeout(() => {
        if (current === overlay && !overlay.ready) fail(overlay.sessionId, 'rendererTimeout');
      }, RENDERER_READY_MS);
      void window.loadURL(ANNOTATION_URL).catch(rendererFailed);
      reportLifecycle(overlay, 'annotationOverlayCreated');
    }
    // Windows 创建窗体时可能按工作区夹紧。
    if (creating || !sameBounds(overlay.window.getContentBounds(), bounds)) overlay.window.setBounds(bounds);
    if (!sameBounds(overlay.window.getContentBounds(), bounds)) throw new Error('overlayBoundsMismatch');
    overlay.placementValid = true;
  }

  async function refreshWindow(overlay) {
    if (overlay.reading || overlay.refresh || !hasWindowPaths(overlay)) return;
    overlay.reading = true;
    const requestedAt = performance.now();
    const placementVersion = overlay.placementVersion;
    try {
      const handle = overlay.window?.getNativeWindowHandle();
      const windowId = handle && (handle.length === 8 ? handle.readBigUInt64LE() : handle.readUInt32LE()).toString();
      const placement = await readWindowPlacement(overlay.sessionId, windowId);
      if (current !== overlay || placementVersion !== overlay.placementVersion || !hasWindowPaths(overlay)) return;
      const capture = getVideo();
      const physical = placement?.bounds;
      const frame = capture?.annotationFrameSize;
      const timely = performance.now() - requestedAt < WINDOW_PLACEMENT_LEASE_MS;
      const matching = timely && capture?.sessionId === overlay.sessionId && !capture.stopping && !capture.suspended
        && physical && frame?.width === physical.width && frame.height === physical.height;
      const bounds = matching ? windowBounds(screen, physical) : undefined;
      const previous = overlay.sample;
      if (previous && (!bounds || placement.dpi !== previous.dpi || physical.width !== previous.bounds.width
          || physical.height !== previous.bounds.height)) {
        for (const path of overlay.paths) overlay.discardedIds.add(path.id);
        resetWindowPlacement(overlay);
        return;
      }
      overlay.sample = bounds ? placement : null;
      clearTimeout(overlay.lease);
      // 等两次采样都在同一位置才显示，拖动窗口期间不把笔迹留在上一处。
      if (bounds && previous && placement.dpi === previous.dpi && sameBounds(physical, previous.bounds)) {
        place(overlay, bounds);
        overlay.lease = setTimeout(() => {
          overlay.placementValid = false;
          conceal(overlay);
        }, WINDOW_PLACEMENT_LEASE_MS - (performance.now() - requestedAt));
        if (!overlay.window.isVisible()) show(overlay);
      } else {
        overlay.placementValid = false;
        conceal(overlay);
      }
    } catch (error) {
      if (current === overlay) fail(overlay.sessionId, error.message === 'overlayBoundsMismatch' ? error.message : 'windowPlacementUnavailable');
    } finally {
      overlay.reading = false;
      if (current === overlay && hasWindowPaths(overlay)) {
        overlay.refresh = setTimeout(() => {
          overlay.refresh = undefined;
          void refreshWindow(overlay);
        }, WINDOW_REFRESH_MS);
      }
    }
  }

  function update(sessionId, paths) {
    const capture = getVideo();
    if (!capture || capture.sessionId !== sessionId || capture.starting || capture.stopping
        || unavailableSessionId === sessionId || !validPaths(paths)) return;
    if (!paths.length) { if (current?.sessionId === sessionId) hide(current); return; }
    const mode = capture.sourceKind;
    const monitor = mode === 'monitor' && capture.monitorBounds;
    const window = mode === 'window' && readWindowPlacement && capture.annotationFrameSize;
    if (!monitor && !window) return;
    if (current && current.sessionId !== sessionId) stop(current.sessionId);
    try {
      const overlay = current ??= { sessionId, mode, paths: [], placementVersion: 0,
        discardedIds: window ? new Set() : undefined };
      if (window) {
        const ids = new Set(paths.map(path => path.id));
        for (const id of overlay.discardedIds) {
          if (!ids.has(id)) overlay.discardedIds.delete(id);
        }
      } else if (!overlay.window) {
        const bounds = displayBounds(screen, capture.monitorBounds);
        if (!bounds) { fail(sessionId, 'displayMismatch'); return; }
        place(overlay, bounds);
      }
      overlay.activeUntil = Date.now() + ACTIVE_STROKE_IDLE_MS;
      // 桌面笔迹会进入录屏，只向浮层传绘制所需字段。
      overlay.paths = paths.map(({ id, points, color, width, fadeAt, active }) => ({
        id, points, color, ...(width !== undefined && { width }), ...(fadeAt !== undefined && { fadeAt }), ...(active && { active }),
      }));
      pruneTransientPaths(overlay);
      if (!overlay.paths.length) return;
      if (window) void refreshWindow(overlay);
      else overlay.placementValid = true;
      show(overlay);
    } catch (error) {
      fail(sessionId, error.message === 'overlayBoundsMismatch' ? error.message : 'windowUnavailable');
    }
  }

  function invalidateDisplay() {
    const capture = getVideo();
    if (!capture) return;
    if (capture.sourceKind === 'window') {
      const overlay = current;
      if (!overlay || overlay.sessionId !== capture.sessionId) return;
      // 窗口可以重新测量。旧桌面笔迹和已发出的测量必须同时失效。
      for (const path of overlay.paths) overlay.discardedIds.add(path.id);
      resetWindowPlacement(overlay);
      return;
    }
    unavailableSessionId = capture.sessionId;
    stop(capture.sessionId);
  }

  function ready(event) {
    if (!current?.window || event.sender !== current.window.webContents || event.senderFrame !== current.window.webContents.mainFrame
        || event.senderFrame.url !== ANNOTATION_URL) throw new Error('请求来源无效');
    current.ready = true;
    current.sentPaths = undefined;
    clearTimeout(current.readyTimer);
    show(current);
  }

  return { update, stop, invalidateDisplay, ready };
}

module.exports = { createAnnotationOverlay };
