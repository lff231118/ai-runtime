// P5 Step 1 — preload：仅暴露最小安全 API 给渲染层（contextIsolation: true）。
// 只转发 ipc 通道，不暴露 node/electron 内部对象给页面。

import { contextBridge, ipcRenderer } from 'electron';

const api = {
  onCoreStatus(callback: (payload: unknown) => void): void {
    ipcRenderer.on('core:status', (_event, payload) => callback(payload));
  },
  pingCore(): void {
    ipcRenderer.send('core:ping');
  },
  // P7：把 GUI 操作/状态事件发给主进程落盘（验收日志，免人工贴报告）。
  logGuiEvent(entry: unknown): void {
    ipcRenderer.send('gui:log-event', entry);
  },
};

contextBridge.exposeInMainWorld('airuntime', api);
