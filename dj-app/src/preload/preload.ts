// Sandboxed preload: exposes the typed DjApi as window.projxDj. No Node APIs reach the renderer.

import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { IPC, type DjApi, type PartyStatus } from '../shared/ipc.ts';

const api: DjApi = {
  app: {
    info: () => ipcRenderer.invoke(IPC.appInfo),
  },
  clock: {
    probe: () => ipcRenderer.invoke(IPC.clockProbe),
  },
  party: {
    start: (mode) => ipcRenderer.invoke(IPC.partyStart, mode),
    stop: () => ipcRenderer.invoke(IPC.partyStop),
    status: () => ipcRenderer.invoke(IPC.partyStatus),
    onStatus(listener) {
      const handler = (_event: IpcRendererEvent, status: PartyStatus) => listener(status);
      ipcRenderer.on(IPC.partyStatusChanged, handler);
      return () => ipcRenderer.removeListener(IPC.partyStatusChanged, handler);
    },
  },
  program: {
    announceStream: (hostPeerId, firstSequence, opusHead, paLatencyNanos) =>
      ipcRenderer.invoke(IPC.programStream, hostPeerId, firstSequence, opusHead, paLatencyNanos),
    send: (hostPeerId, datagram) => ipcRenderer.send(IPC.programFrame, hostPeerId, datagram),
  },
  smoke: {
    report: (report) => ipcRenderer.send(IPC.smokeReport, report),
    listen: (frames) => ipcRenderer.invoke(IPC.smokeListen, frames),
  },
};

contextBridge.exposeInMainWorld('projxDj', api);
