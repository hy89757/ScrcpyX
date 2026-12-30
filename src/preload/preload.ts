import { contextBridge, ipcRenderer } from 'electron';
import type { AppUpdateInfo, ScrcpyXApi, ScrcpySettings } from '../shared/types';

const api: ScrcpyXApi = {
  applyScrcpySettings: (settings) => ipcRenderer.invoke('scrcpy-settings-apply', settings),
  getDiagnosticLogPath: () => ipcRenderer.invoke('diagnostic-log-path'),
  openDiagnosticLog: () => ipcRenderer.invoke('diagnostic-log-open'),
  getRuntimeInfo: () => ipcRenderer.invoke('runtime-info'),
  detectScanNetwork: () => ipcRenderer.invoke('network-detect-scan-cidr'),
  listDevices: () => ipcRenderer.invoke('devices-list'),
  setDeviceAlias: (serial, alias) => ipcRenderer.invoke('device-alias', serial, alias),
  connectWifi: (address) => ipcRenderer.invoke('wifi-connect', address),
  disconnectDevice: (serial) => ipcRenderer.invoke('device-disconnect', serial),
  disconnectAll: () => ipcRenderer.invoke('devices-disconnect-all'),
  enableTcpip: (serial, port) => ipcRenderer.invoke('device-tcpip', serial, port),
  discoverDevices: () => ipcRenderer.invoke('devices-discover'),
  scanPorts: (cidr, mode) => ipcRenderer.invoke('ports-scan', cidr, mode),
  startScrcpy: (serial, settings: ScrcpySettings) => ipcRenderer.invoke('scrcpy-start', serial, settings),
  stopScrcpy: (serial) => ipcRenderer.invoke('scrcpy-stop', serial),
  onScrcpyExit: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, result: { serial: string; error?: string; code?: number }) => {
      callback(result.serial, result.error ?? `scrcpy 已退出（状态 ${result.code ?? '未知'}）`);
    };
    ipcRenderer.on('scrcpy-exit', listener);
    return () => ipcRenderer.removeListener('scrcpy-exit', listener);
  },
  installAdbUpdate: () => ipcRenderer.invoke('adb-update'),
  installScrcpyUpdate: () => ipcRenderer.invoke('scrcpy-update'),
  checkAppUpdate: () => ipcRenderer.invoke('app-update-check'),
  installAppUpdate: () => ipcRenderer.invoke('app-update-install'),
  onAppUpdate: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, update: AppUpdateInfo) => callback(update);
    ipcRenderer.on('app-update-status', listener);
    return () => ipcRenderer.removeListener('app-update-status', listener);
  },
  chooseRecordDirectory: () => ipcRenderer.invoke('record-directory'),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
};

contextBridge.exposeInMainWorld('freeControl', api);
