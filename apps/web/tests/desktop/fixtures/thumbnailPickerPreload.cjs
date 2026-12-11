const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('lycanDesktop', {
  listNativeVideoSources: () => ipcRenderer.invoke('thumbnail-test:sources'),
  getNativeVideoSourceThumbnails: (sources, pickerId) => ipcRenderer.invoke('thumbnail-test:images', sources, pickerId),
  cancelNativeVideoSourceThumbnails: pickerId => ipcRenderer.send('thumbnail-test:cancel', pickerId),
  prepareNativeVideoSource: async () => ({ prepared: false }),
  getCurrentActivity: async () => null,
  getScreenShareSupport: async () => ({ hideBorder: false }),
});
