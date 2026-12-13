const { contextBridge, ipcRenderer } = require('electron');

// 不直接安装业务、设备或任意 IPC 接口；同源 opener 仍在同一可信脚本边界内。
contextBridge.exposeInMainWorld('lycanViewerWindow', {
  ready: () => ipcRenderer.invoke('viewer:ready'),
  setPinned: (enabled) => ipcRenderer.invoke('viewer:pin', enabled),
  setEnhancedPin: (enabled) => ipcRenderer.invoke('viewer:enhance-pin', enabled),
  setOpacity: (percent) => ipcRenderer.invoke('viewer:opacity', percent),
  layout: (mode, aspect) => ipcRenderer.invoke('viewer:layout', mode, aspect),
  minimize: () => ipcRenderer.invoke('viewer:minimize'),
  move: (offsetX, offsetY) => ipcRenderer.invoke('viewer:move', offsetX, offsetY),
  toggleMaximize: () => ipcRenderer.invoke('viewer:toggle-maximize'),
  toggleFullscreen: () => ipcRenderer.invoke('viewer:fullscreen'),
  exitFullscreen: () => ipcRenderer.invoke('viewer:fullscreen', false),
  onState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('viewer:state', listener);
    return () => ipcRenderer.removeListener('viewer:state', listener);
  },
  onDisarm: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('viewer:disarm', listener);
    return () => ipcRenderer.removeListener('viewer:disarm', listener);
  },
});
