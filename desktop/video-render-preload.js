/* 离屏视频录制窗口专用 preload：仅暴露极简 IPC 桥给 render.js。
   contextIsolation 开启，录制页面拿不到 Node。 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('__vexpBridge', {
  onJob(cb) {
    if (typeof cb !== 'function') return () => {};
    const fn = (_e, job) => cb(job);
    ipcRenderer.on('vexp:job', fn);
    return () => ipcRenderer.removeListener('vexp:job', fn);
  },
  sendReady() {
    ipcRenderer.send('vexp:render-ready');
  },
  sendStart(info) {
    ipcRenderer.send('vexp:render-start', info || {});
  },
  sendEnd(info) {
    ipcRenderer.send('vexp:render-end', info || {});
  },
  sendError(msg) {
    ipcRenderer.send('vexp:render-error', String(msg || '未知渲染错误'));
  },
});
