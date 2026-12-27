const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tideDesktop', {
  isElectron: true,
  appVersion: '2.3.1',
  webOrigin: (process.env.TIDE_SERVER_URL || 'http://127.0.0.1:8790').replace(/\/$/, ''),
  listSources: () => ipcRenderer.invoke('tide:list-sources'),
  prepareCapture: (id, audio) => ipcRenderer.invoke('tide:prepare-capture', { id, audio }),
  updateOverlay: payload => ipcRenderer.send('tide:overlay-update', payload),
  setCloseBehavior: mode => ipcRenderer.send('tide:set-close-behavior', mode),
  setTitleBarTheme: theme => ipcRenderer.send('tide:set-titlebar-theme', theme === 'dark' ? 'dark' : 'light'),
  setMicHotkey: accel => ipcRenderer.invoke('tide:set-mic-hotkey', accel),
  onMicToggle: cb => {
    const handler = () => cb();
    ipcRenderer.on('mic:toggle', handler);
    return () => ipcRenderer.removeListener('mic:toggle', handler);
  },
  notifyRcRequest: fromName => ipcRenderer.send('tide:rc-notify', fromName),
  stageOverlayReadyAck: true,
  setStageOverlay: payload => ipcRenderer.invoke('tide:stage-overlay-set', payload),
  pushStageOverlayDraw: data => ipcRenderer.send('tide:stage-overlay-draw', data),
  pushStageOverlayDanmaku: text => ipcRenderer.send('tide:stage-overlay-danmaku', text),
  onStageOverlayInvalidated: cb => {
    const handler = (_event, requestId) => cb(requestId);
    ipcRenderer.on('stage-overlay:invalidated', handler);
    return () => ipcRenderer.removeListener('stage-overlay:invalidated', handler);
  },
  getAntiCheatStatus: () => ipcRenderer.invoke('tide:ac-status'),
  onAntiCheatStatus: cb => {
    const handler = (_event, blocked) => cb(Boolean(blocked));
    ipcRenderer.on('ac:status', handler);
    return () => ipcRenderer.removeListener('ac:status', handler);
  },
  rcSetActive: payload => ipcRenderer.invoke('tide:rc-set-active', payload),
  rcSendInput: ev => ipcRenderer.send('tide:rc-input', ev),
  onRcRevoked: cb => {
    const handler = (_event, reason) => cb(reason);
    ipcRenderer.on('rc:revoked', handler);
    return () => ipcRenderer.removeListener('rc:revoked', handler);
  },
  startAudioLoopback: payload => ipcRenderer.invoke('tide:audio-loopback-start', payload),
  stopAudioLoopback: payload => (payload === undefined
    ? ipcRenderer.invoke('tide:audio-loopback-stop')
    : ipcRenderer.invoke('tide:audio-loopback-stop', payload)),
  onAudioLoopbackChunk: cb => {
    const handler = (_event, chunk, sessionId) => cb(chunk, sessionId);
    ipcRenderer.on('audio:chunk', handler);
    return () => ipcRenderer.removeListener('audio:chunk', handler);
  },
  onAudioLoopbackEnded: cb => {
    const handler = (_event, reason, sessionId) => cb(reason, sessionId);
    ipcRenderer.on('audio:ended', handler);
    return () => ipcRenderer.removeListener('audio:ended', handler);
  },
  setPresenceEnabled: on => ipcRenderer.send('tide:set-presence-enabled', Boolean(on)),
  onPresence: cb => {
    const handler = (_event, data) => cb(data || { game: '', afk: false });
    ipcRenderer.on('desktop:presence', handler);
    return () => ipcRenderer.removeListener('desktop:presence', handler);
  },
});
