const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('starOverlay', {
  onUpdate(cb) {
    ipcRenderer.on('overlay:data', (_event, data) => cb(data));
  },
});
