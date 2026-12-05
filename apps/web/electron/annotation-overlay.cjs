const { resolve } = require('node:path');

const ANNOTATION_URL = 'lycan://overlay/annotation-overlay.html';
const MAX_IDLE_MS = 5_500;

function validPaths(paths) {
  return Array.isArray(paths) && paths.length <= 20 && paths.every(points =>
    Array.isArray(points) && points.length >= 1 && points.length <= 64 && points.every(point =>
      Array.isArray(point) && point.length === 2 && point.every(value => Number.isInteger(value) && value >= 0 && value <= 1000)));
}

function displayBounds(screen, captureBounds) {
  const matches = screen.getAllDisplays().filter(display => {
    const physical = screen.dipToScreenRect(null, display.bounds);
    return ['x', 'y', 'width', 'height'].every(key => Math.abs(physical[key] - captureBounds[key]) <= 1);
  });
  return matches.length === 1 ? matches[0].bounds : undefined;
}

function createAnnotationOverlay({ BrowserWindow, screen, session, getVideo, onFailure }) {
  let current;
  let unavailableSessionId;

  function stop(sessionId) {
    if (!current || current.sessionId !== sessionId) return;
    const previous = current;
    current = undefined;
    clearTimeout(previous.timer);
    if (!previous.window.isDestroyed()) previous.window.destroy();
  }

  function fail(sessionId, reason) {
    unavailableSessionId = sessionId;
    stop(sessionId);
    onFailure(reason);
  }

  function hide(overlay) {
    clearTimeout(overlay.timer);
    overlay.paths = [];
    overlay.window.hide();
    if (overlay.ready) overlay.window.webContents.send('annotation-overlay:paths', []);
  }

  function show(overlay) {
    if (!overlay.ready || !overlay.paths.length) return;
    overlay.window.webContents.send('annotation-overlay:paths', overlay.paths);
    if (!overlay.window.isVisible()) overlay.window.showInactive();
  }

  function update(sessionId, paths) {
    const capture = getVideo();
    if (!capture || capture.sessionId !== sessionId || capture.starting || capture.stopping || capture.sourceKind !== 'monitor'
        || !capture.monitorBounds || unavailableSessionId === sessionId || !validPaths(paths)) return;
    if (current && current.sessionId !== sessionId) stop(current.sessionId);
    if (!paths.length) { if (current) hide(current); return; }
    try {
      if (!current) {
        const bounds = displayBounds(screen, capture.monitorBounds);
        if (!bounds) { fail(sessionId, 'displayMismatch'); return; }
        const window = new BrowserWindow({ ...bounds, show: false, frame: false, thickFrame: false, transparent: true,
          hasShadow: false, resizable: false, movable: false, fullscreenable: false, skipTaskbar: true, focusable: false,
          webPreferences: { session: session.fromPartition('voice-overlay'), preload: resolve(__dirname, 'annotation-overlay-preload.cjs'),
            contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false },
        });
        const overlay = current = { sessionId, window, ready: false, paths: [], timer: undefined };
        // Windows 创建窗体时可能按工作区夹紧，画笔需要覆盖包含任务栏的整块显示器。
        window.setBounds(bounds);
        const content = window.getContentBounds();
        if (['x', 'y', 'width', 'height'].some(key => content[key] !== bounds[key])) {
          fail(sessionId, 'overlayBoundsMismatch');
          return;
        }
        window.setMenu(null);
        window.setContentProtection(true);
        window.setIgnoreMouseEvents(true);
        window.setAlwaysOnTop(true, 'screen-saver');
        window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        window.webContents.on('will-navigate', event => event.preventDefault());
        window.webContents.on('will-attach-webview', event => event.preventDefault());
        const rendererFailed = () => { if (current === overlay) fail(sessionId, 'rendererUnavailable'); };
        window.webContents.on('render-process-gone', rendererFailed);
        window.on('closed', rendererFailed);
        void window.loadURL(ANNOTATION_URL).catch(rendererFailed);
      }
      const overlay = current;
      overlay.paths = paths;
      clearTimeout(overlay.timer);
      overlay.timer = setTimeout(() => {
        if (current !== overlay) return;
        if (overlay.ready) hide(overlay);
        else fail(sessionId, 'rendererTimeout');
      }, MAX_IDLE_MS);
      show(overlay);
    } catch { fail(sessionId, 'windowUnavailable'); }
  }

  function invalidateDisplay() {
    const capture = getVideo();
    if (capture?.sourceKind !== 'monitor') return;
    unavailableSessionId = capture.sessionId;
    stop(capture.sessionId);
  }

  function ready(event) {
    if (!current || event.sender !== current.window.webContents || event.senderFrame !== current.window.webContents.mainFrame
        || event.senderFrame.url !== ANNOTATION_URL) throw new Error('请求来源无效');
    current.ready = true;
    show(current);
  }

  return { update, stop, invalidateDisplay, ready };
}

module.exports = { createAnnotationOverlay };
