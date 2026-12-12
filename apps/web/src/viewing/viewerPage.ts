export type ViewerWindowState = { visible: boolean; focused: boolean; pinned: boolean; maximized?: boolean };

async function loadOpenerStyles(view: Window) {
  const { document, location } = view;
  const openerDocument = (view.opener as Window).document;
  const loaded = new Set([...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].map(link => link.href));
  const pending: Promise<void>[] = [];
  // Teleport 只搬运组件节点，组件的作用域样式仍由主页面加载。
  for (const source of openerDocument.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')) {
    const url = new URL(source.href);
    if (url.protocol !== location.protocol || url.host !== location.host || loaded.has(source.href)) continue;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = source.href;
    loaded.add(link.href);
    pending.push(new Promise((resolve, reject) => {
      link.onload = () => resolve();
      link.onerror = () => reject(new Error('观看窗口样式未能加载'));
    }));
    document.head.append(link);
  }
  if (import.meta.env.DEV) {
    const loadedDev = new Set([...document.querySelectorAll('style[data-vite-dev-id]')].map(style => style.getAttribute('data-vite-dev-id')));
    for (const source of openerDocument.querySelectorAll('style[data-vite-dev-id]')) {
      if (!loadedDev.has(source.getAttribute('data-vite-dev-id'))) document.head.append(document.importNode(source, true));
    }
  }
  await Promise.all(pending);
}

export async function initializeViewerPage(view: Window) {
  const root = view.document.getElementById('viewer-root');
  const id = view.location.hash.slice(1);
  if (!root || !view.opener || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) {
    if (root) root.textContent = '观看窗口来源无效，请回到应用重新打开。';
    return;
  }
  let disposed = false;
  let receivedState = false;
  const bridge = view.lycanViewerWindow;
  const disarm = () => view.dispatchEvent(new Event('lycan-viewer-disarm'));
  const update = (state: ViewerWindowState) => {
    if (disposed) return;
    // 同进程页面信号不够精确，原生窗口独立控制自己的观看根节点。
    root.hidden = !state.visible;
    if (!state.visible || !state.focused) disarm();
    view.dispatchEvent(new CustomEvent('lycan-viewer-state', { detail: state }));
  };
  const stopState = bridge?.onState((state) => { receivedState = true; update(state); });
  const stopDisarm = bridge?.onDisarm(disarm);
  function dispose() {
    if (disposed) return;
    disposed = true;
    stopState?.();
    stopDisarm?.();
  }
  view.addEventListener('pagehide', dispose, { once: true });
  try {
    const styles = loadOpenerStyles(view);
    if (bridge) {
      const [initial] = await Promise.all([bridge.ready(), styles]);
      if (!receivedState) update(initial);
    } else await styles;
    if (!disposed) view.opener.postMessage({ type: 'lycan-viewer-ready', id }, view.location.origin);
  } catch {
    if (!disposed) {
      dispose();
      root.textContent = '观看窗口未能打开，请关闭后重试。';
    }
  }
}
