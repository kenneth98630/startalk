const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('stageOverlayApi', {
  onDraw: cb => {
    const h = (_e, data) => cb(data);
    ipcRenderer.on('stage-overlay:draw', h);
    return () => ipcRenderer.removeListener('stage-overlay:draw', h);
  },
  onDanmaku: cb => {
    const h = (_e, data) => cb(data);
    ipcRenderer.on('stage-overlay:danmaku', h);
    return () => ipcRenderer.removeListener('stage-overlay:danmaku', h);
  },
  notifyReady: () => ipcRenderer.send('tide:stage-overlay-ready'),
});
