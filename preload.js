const { contextBridge, ipcRenderer } = require('electron');
const api = {};
['status', 'connect', 'refresh', 'disconnect', 'upload', 'download', 'meta'].forEach(m => { api[m] = a => ipcRenderer.invoke('drive', m, a || {}); });
api.refocus = () => ipcRenderer.send('refocus');
contextBridge.exposeInMainWorld('DesktopDrive', api);
