/**
 * preload（CommonJS）：只暴露最小 IPC 桥 window.rgraph，渲染进程不接触 Node / 文件系统。
 */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { AnalyzeOutcome, AnalyzeRequest, ElectronState, ProgressEvent, RepoPick } from './types.js';

const api = {
  isElectron: true as const,
  platform: process.platform,
  getState: (): Promise<ElectronState> => ipcRenderer.invoke('rgraph:get-state'),
  pickRepo: (): Promise<RepoPick | null> => ipcRenderer.invoke('rgraph:pick-repo'),
  inspectRepo: (repo: string): Promise<RepoPick> => ipcRenderer.invoke('rgraph:inspect-repo', repo),
  analyze: (req: AnalyzeRequest): Promise<AnalyzeOutcome> => ipcRenderer.invoke('rgraph:analyze', req),
  cancel: (): Promise<void> => ipcRenderer.invoke('rgraph:cancel'),
  reset: (): Promise<void> => ipcRenderer.invoke('rgraph:reset'),
  onProgress: (cb: (ev: ProgressEvent) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, ev: ProgressEvent): void => cb(ev);
    ipcRenderer.on('rgraph:progress', listener);
    return () => ipcRenderer.removeListener('rgraph:progress', listener);
  },
  onState: (cb: (st: ElectronState) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, st: ElectronState): void => cb(st);
    ipcRenderer.on('rgraph:state', listener);
    return () => ipcRenderer.removeListener('rgraph:state', listener);
  },
};

contextBridge.exposeInMainWorld('rgraph', api);
