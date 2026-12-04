const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tideDesktop', {
  isElectron: true,
  webOrigin: process.env.TIDE_SERVER_URL || 'http://127.0.0.1:8790',
  listSources: () => ipcRenderer.invoke('tide:list-sources'),
  prepareCapture: (id, audio) => ipcRenderer.invoke('tide:prepare-capture', { id, audio }),
  updateOverlay: payload => ipcRenderer.send('tide:overlay-update', payload),
  setCloseBehavior: mode => ipcRenderer.send('tide:set-close-behavior', mode),
});
