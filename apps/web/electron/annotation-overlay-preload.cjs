const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('lycanAnnotationView', {
  ready: () => ipcRenderer.invoke('annotation-overlay:ready'),
  onPaths: (callback) => { ipcRenderer.on('annotation-overlay:paths', (_event, paths) => callback(paths)); },
});
