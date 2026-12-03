// Marine Monitor for Windows: the only bridge from the page to the PC - start/stop the bundled station helper.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('mmStation', {
  status: () => ipcRenderer.invoke('station:status'),
  start: (opts) => ipcRenderer.invoke('station:start', opts || {}),
  stop: () => ipcRenderer.invoke('station:stop'),
});
