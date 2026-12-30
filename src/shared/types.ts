export type DeviceConnection = 'usb' | 'wifi';

export interface AndroidDevice {
  serial: string;
  model: string;
  product: string;
  connection: DeviceConnection;
  state: string;
  alias: string;
  lastSeen: number;
}

export interface ScrcpySettings {
  maxSize: number;
  videoBitRate: number;
  audioForwarding: boolean;
  keyboard: 'uhid' | 'sdk' | 'aoa';
  showTouches: boolean;
  stayAwake: boolean;
  turnScreenOff: boolean;
  recordingEnabled: boolean;
  recordDirectory: string;
}

export interface ScrcpySettingsApplyResult {
  restarted: number;
  failed: number;
}

export interface RuntimeInfo {
  adbPath: string | null;
  adbVersion: string | null;
  scrcpyPath: string | null;
  scrcpyVersion: string | null;
  managedAdbPath: string;
  managedScrcpyPath: string;
  platform: string;
}

export type DeviceSource = 'mdns' | 'scan';

export type PortScanMode = 'common' | 'full';

export interface ScanResult {
  ip: string;
  port: number;
  open: boolean;
  source?: DeviceSource;
  label?: string;
}

export interface AppUpdateInfo {
  status: 'checking' | 'available' | 'not-available' | 'downloading' | 'downloaded' | 'error';
  currentVersion: string;
  version?: string;
  progress?: number;
  message?: string;
}

export interface ScrcpyXApi {
  applyScrcpySettings(settings: ScrcpySettings): Promise<ScrcpySettingsApplyResult>;
  getDiagnosticLogPath(): Promise<string>;
  openDiagnosticLog(): Promise<void>;
  getRuntimeInfo(): Promise<RuntimeInfo>;
  detectScanNetwork(): Promise<string>;
  listDevices(): Promise<AndroidDevice[]>;
  setDeviceAlias(serial: string, alias: string): Promise<void>;
  connectWifi(address: string): Promise<string>;
  disconnectDevice(serial: string): Promise<void>;
  disconnectAll(): Promise<void>;
  enableTcpip(serial: string, port: number): Promise<string>;
  discoverDevices(): Promise<ScanResult[]>;
  scanPorts(cidr: string, mode: PortScanMode): Promise<ScanResult[]>;
  startScrcpy(serial: string, settings: ScrcpySettings): Promise<number>;
  stopScrcpy(serial: string): Promise<void>;
  onScrcpyExit(callback: (serial: string, message: string) => void): () => void;
  installAdbUpdate(): Promise<string>;
  installScrcpyUpdate(): Promise<string>;
  checkAppUpdate(): Promise<void>;
  installAppUpdate(): Promise<void>;
  onAppUpdate(callback: (update: AppUpdateInfo) => void): () => void;
  chooseRecordDirectory(): Promise<string | null>;
  openExternal(url: string): Promise<void>;
}

declare global {
  interface Window {
    freeControl: ScrcpyXApi;
  }
}
