import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { AndroidDevice, AppUpdateInfo, PortScanMode, ScrcpyXApi, RuntimeInfo, ScrcpySettings, ScanResult } from '../shared/types';
import appIcon from '../../build/icon.svg';
import './styles.css';

type Section =
  | 'devices'
  | 'display'
  | 'video'
  | 'audio'
  | 'control'
  | 'recording'
  | 'windows'
  | 'more'
  | 'runtime'
  | 'settings'
  | 'about';

const SETTINGS_KEY = 'scrcpyx-settings-v2';
const LEGACY_SETTINGS_KEY = 'scrcpyx-settings-v1';
const ADDRESSES_KEY = 'scrcpyx-addresses-v1';
const SCAN_NETWORK_KEY = 'scrcpyx-scan-network-v1';
const DEFAULT_SETTINGS: ScrcpySettings = {
  maxSize: 1920,
  videoBitRate: 8,
  audioForwarding: true,
  keyboard: 'uhid',
  showTouches: false,
  stayAwake: true,
  turnScreenOff: true,
  recordingEnabled: false,
  recordDirectory: '',
};

const isPreview = import.meta.env.DEV && !window.freeControl;

if (isPreview) {
  const previewDevices: AndroidDevice[] = [
    { serial: 'DEMO-USB-0001', model: 'Android Device', product: 'demo-usb', connection: 'usb', state: 'device', alias: 'USB 示例设备', lastSeen: Date.now() },
    { serial: '203.0.113.42:5555', model: 'Android Device', product: 'demo-wifi', connection: 'wifi', state: 'device', alias: 'Wi-Fi 示例设备', lastSeen: Date.now() },
  ];
  window.freeControl = {
    applyScrcpySettings: async () => ({ restarted: 0, failed: 0 }),
    getDiagnosticLogPath: async () => '/tmp/scrcpyx.log',
    openDiagnosticLog: async () => undefined,
    getRuntimeInfo: async () => ({
      adbPath: '/opt/homebrew/bin/adb',
      adbVersion: 'Android Debug Bridge version 1.0.41\nVersion 35.0.2-12147458',
      scrcpyPath: '/opt/homebrew/bin/scrcpy',
      scrcpyVersion: 'scrcpy 3.3.1',
      managedAdbPath: '~/.config/scrcpyx/platform-tools/adb',
      managedScrcpyPath: '~/.config/scrcpyx/platform-tools/scrcpy/scrcpy',
      platform: 'darwin',
    }),
    detectScanNetwork: async () => '203.0.113.0/24',
    listDevices: async () => previewDevices,
    setDeviceAlias: async (serial, alias) => {
      const device = previewDevices.find((item) => item.serial === serial);
      if (device) device.alias = alias;
    },
    connectWifi: async (address) => `connected to ${address}`,
    disconnectDevice: async () => undefined,
    disconnectAll: async () => undefined,
    enableTcpip: async (_serial, port) => `restarting in TCP mode port: ${port}`,
    discoverDevices: async () => [{ ip: '203.0.113.42', port: 5555, open: true, source: 'mdns', label: 'demo' }],
    scanPorts: async () => [{ ip: '203.0.113.42', port: 5555, open: true, source: 'scan' }],
    startScrcpy: async () => 12345,
    stopScrcpy: async () => undefined,
    onScrcpyExit: () => () => undefined,
    installAdbUpdate: async () => 'Android Debug Bridge version 1.0.41\nVersion 36.0.0',
    installScrcpyUpdate: async () => 'scrcpy 5.2',
    checkAppUpdate: async () => undefined,
    installAppUpdate: async () => undefined,
    onAppUpdate: () => () => undefined,
    chooseRecordDirectory: async () => '/Users/you/Movies/ScrcpyX',
    openExternal: async () => undefined,
  } satisfies ScrcpyXApi;
}

const navSections: { id: Section; label: string; icon: string; group?: string }[] = [
  { id: 'devices', label: '设备', icon: '▣' },
  { id: 'display', label: '显示源', icon: '▱', group: 'global' },
  { id: 'video', label: '视频', icon: '▻', group: 'global' },
  { id: 'audio', label: '音频', icon: '◖', group: 'global' },
  { id: 'control', label: '控制', icon: '⌘', group: 'global' },
  { id: 'recording', label: '录制', icon: '◉', group: 'global' },
  { id: 'windows', label: '窗口', icon: '▤', group: 'global' },
  { id: 'more', label: '更多', icon: '···', group: 'global' },
  { id: 'runtime', label: '运行环境', icon: '⬡', group: 'footer' },
  { id: 'settings', label: '设置', icon: '⚙', group: 'footer' },
  { id: 'about', label: '关于', icon: 'ⓘ', group: 'footer' },
];

function readSettings(): ScrcpySettings {
  try {
    const currentSettings = localStorage.getItem(SETTINGS_KEY);
    const legacySettings = localStorage.getItem(LEGACY_SETTINGS_KEY);
    const saved = JSON.parse(currentSettings ?? legacySettings ?? '{}');
    return {
      ...DEFAULT_SETTINGS,
      ...saved,
      turnScreenOff: currentSettings === null && legacySettings !== null
        ? true
        : saved.turnScreenOff ?? DEFAULT_SETTINGS.turnScreenOff,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function getAddress(): string {
  try {
    const saved = localStorage.getItem(SCAN_NETWORK_KEY);
    if (saved && !saved.startsWith('203.0.113.')) return saved;
  } catch {
    // 忽略读取失败，稍后由本机网卡检测填充。
  }
  return '';
}

function readSavedAddresses(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(ADDRESSES_KEY) ?? '[]');
    return Array.isArray(saved) ? saved.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function formatLastSeen(timestamp: number): string {
  const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60_000));
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  return `${Math.floor(minutes / 60)} 小时前`;
}

function Icon({ children }: { children: React.ReactNode }) {
  return <span className="nav-icon" aria-hidden="true">{children}</span>;
}

function App() {
  const [activeSection, setActiveSection] = useState<Section>('devices');
  const [devices, setDevices] = useState<AndroidDevice[]>([]);
  const [runtime, setRuntime] = useState<RuntimeInfo | null>(null);
  const [settings, setSettings] = useState<ScrcpySettings>(readSettings);
  const [selectedSerial, setSelectedSerial] = useState<string | null>(null);
  const [running, setRunning] = useState<string[]>([]);
  const [address, setAddress] = useState('');
  const [scanNetwork, setScanNetwork] = useState(getAddress);
  const [scanResults, setScanResults] = useState<ScanResult[]>([]);
  const [scanMode, setScanMode] = useState<PortScanMode>('common');
  const [discoverNote, setDiscoverNote] = useState('');
  const [savedAddresses, setSavedAddresses] = useState<string[]>(readSavedAddresses);
  const [showAdd, setShowAdd] = useState(false);
  const [showScan, setShowScan] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sortBy, setSortBy] = useState<'connection' | 'name'>('connection');
  const [toast, setToast] = useState('');
  const [logs, setLogs] = useState<string[]>([]);
  const [diagnosticLogPath, setDiagnosticLogPath] = useState('');
  const previousSettings = useRef(settings);
  const [adbMessage, setAdbMessage] = useState('');
  const [scrcpyMessage, setScrcpyMessage] = useState('');
  const [appUpdate, setAppUpdate] = useState<AppUpdateInfo>({
    status: 'not-available',
    currentVersion: '',
  });

  const selectedDevice = devices.find((device) => device.serial === selectedSerial) ?? devices[0] ?? null;
  const sortedDevices = useMemo(() => {
    const items = [...devices];
    return sortBy === 'name'
      ? items.sort((a, b) => (a.alias || a.model).localeCompare(b.alias || b.model))
      : items.sort((a, b) => (a.connection === b.connection ? a.serial.localeCompare(b.serial) : a.connection === 'usb' ? -1 : 1));
  }, [devices, sortBy]);

  const notify = useCallback((message: string) => {
    setToast(message);
    setLogs((current) => [`${new Date().toLocaleTimeString()}  ${message}`, ...current].slice(0, 8));
    window.setTimeout(() => setToast(''), 4000);
  }, []);

  const refresh = useCallback(async (quiet = false) => {
    if (!window.freeControl) return;
    try {
      const [nextDevices, nextRuntime] = await Promise.all([
        window.freeControl.listDevices(),
        window.freeControl.getRuntimeInfo(),
      ]);
      setDevices(nextDevices);
      setRuntime(nextRuntime);
      setSelectedSerial((current) => current && nextDevices.some((device) => device.serial === current)
        ? current
        : nextDevices[0]?.serial ?? null);
    } catch (error) {
      if (!quiet) notify((error as Error).message);
    }
  }, [notify]);

  useEffect(() => {
    let interval: number | undefined;
    if (!busy) {
      void refresh(true);
      interval = window.setInterval(() => void refresh(true), 3000);
    }
    return () => {
      if (interval !== undefined) window.clearInterval(interval);
    };
  }, [busy, refresh]);

  useEffect(() => {
    const unsubscribe = window.freeControl?.onScrcpyExit((serial, message) => {
      setRunning((items) => items.filter((item) => item !== serial));
      notify(message);
    });
    const unsubscribeUpdate = window.freeControl?.onAppUpdate((update) => setAppUpdate(update));
    return () => {
      unsubscribe?.();
      unsubscribeUpdate?.();
    };
  }, [notify]);

  useEffect(() => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  }, [settings]);

  useEffect(() => {
    const changed = JSON.stringify(previousSettings.current) !== JSON.stringify(settings);
    previousSettings.current = settings;
    if (!changed || running.length === 0) return;

    let cancelled = false;
    const timer = window.setTimeout(() => {
      void window.freeControl.applyScrcpySettings(settings).then((result) => {
        if (cancelled || result.restarted === 0) return;
        notify(`已将新设置应用到 ${result.restarted} 个镜像会话（会话已重启）`);
      }).catch((error) => {
        if (!cancelled) notify((error as Error).message);
      });
    }, 200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [settings, running.length, notify]);

  useEffect(() => {
    localStorage.setItem(ADDRESSES_KEY, JSON.stringify(savedAddresses));
  }, [savedAddresses]);

  useEffect(() => {
    if (activeSection !== 'more') return;
    void window.freeControl.getDiagnosticLogPath()
      .then(setDiagnosticLogPath)
      .catch((error) => notify((error as Error).message));
  }, [activeSection, notify]);

  useEffect(() => {
    if (scanNetwork) return;
    let cancelled = false;
    void (async () => {
      try {
        const detected = await window.freeControl?.detectScanNetwork();
        if (!cancelled && detected) setScanNetwork(detected);
      } catch {
        // 检测失败时保持为空，由用户手动填写。
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [scanNetwork]);

  useEffect(() => {
    if (scanNetwork) localStorage.setItem(SCAN_NETWORK_KEY, scanNetwork);
  }, [scanNetwork]);

  const updateSetting = <K extends keyof ScrcpySettings>(key: K, value: ScrcpySettings[K]) => {
    setSettings((current) => ({ ...current, [key]: value }));
  };

  const connectWifi = async (value: string) => {
    setBusy(true);
    try {
      const result = await window.freeControl.connectWifi(value);
      setSavedAddresses((items) => [...new Set([...items, value.trim()])]);
      setAddress('');
      setShowAdd(false);
      notify(result || `已连接 ${value}`);
      await refresh(true);
    } catch (error) {
      notify((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const connectAll = async () => {
    if (!savedAddresses.length) {
      setShowAdd(true);
      notify('先添加一个无线设备地址。');
      return;
    }
    setBusy(true);
    const failures: string[] = [];
    for (const saved of savedAddresses) {
      try {
        await window.freeControl.connectWifi(saved);
      } catch (error) {
        failures.push(`${saved}: ${(error as Error).message}`);
      }
    }
    await refresh(true);
    setBusy(false);
    notify(failures.length ? `部分设备连接失败：${failures.join('；')}` : '已连接所有已保存设备。');
  };

  const disconnectAll = async () => {
    setBusy(true);
    try {
      await window.freeControl.disconnectAll();
      await refresh(true);
      notify('已断开所有无线 ADB 设备。');
    } catch (error) {
      notify((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const resolveScanNetwork = async (): Promise<string> => {
    if (scanNetwork.trim()) return scanNetwork.trim();
    const detected = await window.freeControl.detectScanNetwork();
    if (!detected) throw new Error('未能自动识别本机网段，请手动填写，例如 192.168.1.0/24。');
    setScanNetwork(detected);
    return detected;
  };

  const runPortScan = async () => {
    setBusy(true);
    setScanResults([]);
    setDiscoverNote('正在通过无线调试广播发现设备…');
    const merged = new Map<string, ScanResult>();
    const collect = (items: ScanResult[]) => {
      for (const item of items) {
        const key = `${item.ip}:${item.port}`;
        if (!merged.has(key)) merged.set(key, item);
      }
    };
    try {
      let discovered: ScanResult[] = [];
      try {
        discovered = await window.freeControl.discoverDevices();
      } catch {
        discovered = [];
      }
      collect(discovered);
      setScanResults(Array.from(merged.values()));
      setDiscoverNote(
        discovered.length > 0
          ? `已通过无线调试广播发现 ${discovered.length} 台设备，可直接点击连接。`
          : '未发现广播中的设备，将继续端口扫描。',
      );
      const network = await resolveScanNetwork();
      const results = await window.freeControl.scanPorts(network, scanMode);
      collect(results);
      const list = Array.from(merged.values());
      setScanResults(list);
      notify(list.length > 0 ? `扫描完成，发现 ${list.length} 个可连接端口。` : '未发现可连接端口，请确认设备已开启无线调试。');
    } catch (error) {
      notify((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const discoverOnly = async () => {
    setBusy(true);
    setScanResults([]);
    setDiscoverNote('正在通过无线调试广播发现设备…');
    try {
      const discovered = await window.freeControl.discoverDevices();
      setScanResults(discovered);
      setDiscoverNote(
        discovered.length > 0
          ? `已发现 ${discovered.length} 台开启无线调试的设备，点击即可连接。`
          : '未发现设备。请确认手机与本机在同一 Wi‑Fi，且“开发者选项 → 无线调试”处于开启状态；部分机型需在路由器开启 mDNS 组播。',
      );
    } catch (error) {
      setDiscoverNote('');
      notify((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const setTcpip = async (device: AndroidDevice) => {
    const port = window.prompt('开启无线 ADB 端口', '5555');
    if (port === null) return;
    setBusy(true);
    try {
      const result = await window.freeControl.enableTcpip(device.serial, Number(port));
      notify(`${device.model}：${result || `已开启端口 ${port}`}`);
    } catch (error) {
      notify((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const toggleScrcpy = async (device: AndroidDevice) => {
    try {
      if (running.includes(device.serial)) {
        await window.freeControl.stopScrcpy(device.serial);
        setRunning((items) => items.filter((serial) => serial !== device.serial));
        notify(`已停止 ${device.alias || device.model}`);
      } else {
        const pid = await window.freeControl.startScrcpy(device.serial, settings);
        setRunning((items) => [...items, device.serial]);
        notify(`镜像已启动（PID ${pid || '—'}）`);
      }
    } catch (error) {
      notify((error as Error).message);
    }
  };

  const updateAdb = async () => {
    setBusy(true);
    setAdbMessage('正在从 Google 下载最新 Platform Tools…');
    try {
      const version = await window.freeControl.installAdbUpdate();
      setAdbMessage(version);
      notify('ADB 已更新到最新版。');
      await refresh(true);
    } catch (error) {
      setAdbMessage((error as Error).message);
      notify((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const updateScrcpy = async () => {
    setBusy(true);
    setScrcpyMessage('正在从 GitHub 下载官方最新版 scrcpy…');
    try {
      const version = await window.freeControl.installScrcpyUpdate();
      setScrcpyMessage(version);
      setRuntime((current) => current
        ? {
            ...current,
            scrcpyPath: current.managedScrcpyPath,
            scrcpyVersion: version,
          }
        : current);
      notify('scrcpy 已更新到最新版。');
    } catch (error) {
      setScrcpyMessage((error as Error).message);
      notify((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const renameDevice = async (device: AndroidDevice) => {
    const alias = window.prompt('设备别名（留空恢复默认）', device.alias || device.model);
    if (alias === null) return;
    try {
      await window.freeControl.setDeviceAlias(device.serial, alias);
      await refresh(true);
    } catch (error) {
      notify((error as Error).message);
    }
  };

  const disconnectDevice = async (device: AndroidDevice) => {
    try {
      await window.freeControl.disconnectDevice(device.serial);
      await refresh(true);
      notify(`已断开 ${device.alias || device.model}`);
    } catch (error) {
      notify((error as Error).message);
    }
  };

  const navButton = (section: Section, label: string, icon: string) => (
    <button
      className={`nav-item ${activeSection === section ? 'active' : ''}`}
      key={section}
      onClick={() => setActiveSection(section)}
    >
      <Icon>{icon}</Icon><span>{label}</span>
    </button>
  );

  const pageTitle = navSections.find((item) => item.id === activeSection)?.label ?? '设备';
  const sectionDescription: Partial<Record<Section, string>> = {
    devices: '管理 USB 与 Wi‑Fi Android 设备，查看实时连接状态。',
    display: '选择镜像方向、画面尺寸与设备屏幕行为。',
    video: '调整 scrcpy 视频分辨率与码率。',
    audio: '控制音频转发与录制行为。',
    control: '设置默认键盘后端与触控反馈。',
    recording: '管理屏幕录制输出位置。',
    windows: '控制 scrcpy 窗口行为和设备屏幕。',
    more: '常用 ADB 操作、网络扫描和诊断记录。',
    runtime: '检查本机 ADB / scrcpy 环境并更新 Platform Tools。',
    settings: '应用外观和常用连接选项。',
    about: 'ScrcpyX 是 ADB 与 scrcpy 的本地可视化控制台。',
  };

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <img className="brand-mark" src={appIcon} alt="" aria-hidden="true" />
          <div><strong>ScrcpyX</strong><small>Android 控制台</small></div>
        </div>
        <nav className="primary-nav">
          {navButton('devices', '设备', '▣')}
          <div className="nav-heading"><span>全局参数</span><span className="chevron">⌄</span></div>
          {navSections.filter((item) => item.group === 'global').map((item) => navButton(item.id, item.label, item.icon))}
        </nav>
        <div className="sidebar-footer">
          <div className="sidebar-rule" />
          {navSections.filter((item) => item.group === 'footer').map((item) => navButton(item.id, item.label, item.icon))}
          <div className="sidebar-version">ADB + scrcpy · 本机运行</div>
        </div>
      </aside>

      <main className="main-area">
        <header className="topbar">
          <span>{pageTitle}</span>
          <div className="topbar-right">
            <span className={`runtime-dot ${runtime?.adbPath ? 'online' : 'offline'}`} />
            <span>{runtime?.adbPath ? 'ADB 就绪' : 'ADB 未配置'}{isPreview ? ' · 预览' : ''}</span>
            <button className="icon-button" title="刷新设备" onClick={() => void refresh()} disabled={busy}>⟳</button>
          </div>
        </header>
        <div className="content">
          <section className="page-heading">
            <div>
              <h1>{pageTitle}</h1>
              <p>{sectionDescription[activeSection]}</p>
            </div>
            {activeSection === 'devices' && <span className="device-count">{devices.length} 台设备</span>}
          </section>

          {activeSection === 'devices' && (
            <>
              <div className="toolbar">
                <button className="button primary" onClick={() => setShowAdd((value) => !value)}>＋ <span>添加设备</span></button>
                <button className="button" onClick={() => void connectAll()} disabled={busy}>ϟ <span>全部连接</span></button>
                <button className="button" onClick={() => void disconnectAll()} disabled={busy}>⤫ <span>全部断开</span></button>
                <button className="button" onClick={() => setShowScan((value) => !value)}>⌕ <span>扫描端口</span></button>
                <select className="sort-select" value={sortBy} onChange={(event) => setSortBy(event.target.value as 'connection' | 'name')}>
                  <option value="connection">连接类型排序</option>
                  <option value="name">名称排序</option>
                </select>
                <button className="button compact" onClick={() => void refresh()} title="刷新设备">⟳</button>
              </div>

              {showAdd && (
                <form className="inline-panel" onSubmit={(event) => { event.preventDefault(); void connectWifi(address); }}>
                  <div className="panel-title">通过 TCP/IP 添加设备</div>
                  <p>先用 USB 设备卡片上的“开启 5555”，再填设备 IP；也可以直接连接已开启无线调试的设备。</p>
                  <div className="inline-form">
                    <input autoFocus value={address} onChange={(event) => setAddress(event.target.value)} placeholder="192.168.1.20:5555" />
                    <button className="button primary" disabled={busy || !address.trim()}>连接</button>
                    <button className="button" type="button" onClick={() => setShowAdd(false)}>取消</button>
                  </div>
                  {savedAddresses.length > 0 && <small>已保存：{savedAddresses.join(' · ')}</small>}
                </form>
              )}

              {showScan && (
                <div className="inline-panel">
                  <div className="panel-title">扫描局域网端口</div>
                  <p>Android 11 及以上的“无线调试”使用随机端口，不会开在 5555，因此优先用无线调试广播发现；端口扫描仅作为兜底。</p>
                  <div className="inline-form">
                    <input value={scanNetwork} onChange={(event) => setScanNetwork(event.target.value)} aria-label="IPv4 网段或末段范围" placeholder="192.168.1.190-210" />
                    <select value={scanMode} onChange={(event) => setScanMode(event.target.value as PortScanMode)} aria-label="端口扫描模式">
                      <option value="common">常用端口</option>
                      <option value="full">全部 1–65535</option>
                    </select>
                    <button className="button" disabled={busy} onClick={() => void discoverOnly()}>仅发现设备</button>
                    <button className="button primary" disabled={busy} onClick={() => void runPortScan()}>{busy ? '扫描中…' : '开始扫描'}</button>
                  </div>
                  {discoverNote && <small>{discoverNote}</small>}
                  {scanResults.length > 0 && <div className="scan-results">{scanResults.map((result) => (
                    <button key={`${result.ip}:${result.port}`} className="scan-result" onClick={() => void connectWifi(`${result.ip}:${result.port}`)}>
                      <span>{result.label ? `${result.label} · ` : ''}{result.ip}:{result.port}</span>
                      <span>{result.source === 'mdns' ? '无线调试广播' : '端口开放'} · 连接 →</span>
                    </button>
                  ))}</div>}
                </div>
              )}

              <div className="device-list">
                {sortedDevices.map((device) => (
                  <article
                    className={`device-card ${selectedDevice?.serial === device.serial ? 'selected' : ''} ${device.state === 'device' ? 'is-online' : 'is-offline'}`}
                    key={device.serial}
                    onClick={() => setSelectedSerial(device.serial)}
                  >
                    <span className="drag-handle">⠿</span>
                    <span className={`status-dot ${device.state === 'device' ? 'online' : 'offline'}`} />
                    <div className="device-main">
                      <div className="device-title">
                        <strong>{device.alias || device.model}</strong>
                        <button className="tiny-icon" title="修改别名" onClick={(event) => { event.stopPropagation(); void renameDevice(device); }}>✎</button>
                        <code>{device.serial}</code>
                      </div>
                      <div className="device-subtitle">
                        <span className={`connection-pill ${device.connection}`}>{device.connection === 'usb' ? '⌁ USB' : '⌁ Wi‑Fi'}</span>
                        <span className={`state-label ${device.state === 'device' ? 'good' : 'bad'}`}>{device.state === 'device' ? (device.connection === 'usb' ? '在线' : '已连接') : device.state}</span>
                        <span className="last-seen">· 最近检测 {formatLastSeen(device.lastSeen)}</span>
                      </div>
                    </div>
                    <div className="device-actions" onClick={(event) => event.stopPropagation()}>
                      <button className="mini-action" disabled={device.state !== 'device'} onClick={() => void toggleScrcpy(device)}>
                        {running.includes(device.serial) ? '停止镜像' : '开始镜像'}
                      </button>
                      {device.connection === 'usb'
                        ? <button className="mini-action" disabled={device.state !== 'device'} onClick={() => void setTcpip(device)}>开启 5555</button>
                        : <button className="mini-action danger" onClick={() => void disconnectDevice(device)}>断开</button>}
                    </div>
                  </article>
                ))}
                {devices.length === 0 && (
                  <div className="empty-state">
                    <div className="empty-icon">▣</div>
                    <strong>{runtime?.adbPath ? '还没有连接设备' : '先配置 ADB 环境'}</strong>
                    <p>{runtime?.adbPath ? '连接 USB 设备，或使用无线调试添加 IP:端口。' : '前往“运行环境”下载 Google 官方 Platform Tools。'}</p>
                    <button className="button" onClick={() => setActiveSection(runtime?.adbPath ? 'devices' : 'runtime')}>{runtime?.adbPath ? '添加 Wi‑Fi 设备' : '打开运行环境'}</button>
                  </div>
                )}
              </div>

              {selectedDevice && (
                <section className="selected-panel">
                  <div className="section-head"><div><h2>快速镜像</h2><p>当前设备：{selectedDevice.alias || selectedDevice.model}</p></div><span className="subtle-tag">默认键盘 · UHID</span></div>
                  <div className="quick-settings">
                    <label>最大尺寸<select value={settings.maxSize} onChange={(event) => updateSetting('maxSize', Number(event.target.value))}>
                      <option value={720}>720 px</option><option value={1080}>1080 px</option><option value={1440}>1440 px</option><option value={1920}>1920 px</option><option value={2560}>2560 px</option>
                    </select></label>
                    <label>视频码率<select value={settings.videoBitRate} onChange={(event) => updateSetting('videoBitRate', Number(event.target.value))}>
                      <option value={2}>2 Mbps</option><option value={4}>4 Mbps</option><option value={8}>8 Mbps</option><option value={12}>12 Mbps</option><option value={16}>16 Mbps</option>
                    </select></label>
                    <label className="toggle-row"><input type="checkbox" checked={settings.audioForwarding} onChange={(event) => updateSetting('audioForwarding', event.target.checked)} />转发音频</label>
                    <button className="button primary" disabled={selectedDevice.state !== 'device'} onClick={() => void toggleScrcpy(selectedDevice)}>
                      {running.includes(selectedDevice.serial) ? '停止镜像' : '▶ 启动 scrcpy'}
                    </button>
                  </div>
                  {!runtime?.scrcpyPath && <div className="hint">未检测到 scrcpy。请前往“运行环境”下载官方版本。</div>}
                </section>
              )}
            </>
          )}

          {activeSection !== 'devices' && (
            <SettingsPage
              section={activeSection}
              runtime={runtime}
              settings={settings}
              busy={busy}
              adbMessage={adbMessage}
              scrcpyMessage={scrcpyMessage}
              logs={logs}
              diagnosticLogPath={diagnosticLogPath}
              openDiagnosticLog={() => void window.freeControl.openDiagnosticLog().catch((error) => notify((error as Error).message))}
              updateSetting={updateSetting}
              updateAdb={() => void updateAdb()}
              updateScrcpy={() => void updateScrcpy()}
              appUpdate={appUpdate}
              checkAppUpdate={() => void window.freeControl.checkAppUpdate().catch((error) => setAppUpdate((current) => ({ ...current, status: 'error', message: (error as Error).message })))}
              installAppUpdate={() => void window.freeControl.installAppUpdate()}
              chooseRecordDirectory={async () => {
                const directory = await window.freeControl.chooseRecordDirectory();
                if (directory) updateSetting('recordDirectory', directory);
              }}
              openDocs={(url) => void window.freeControl.openExternal(url)}
            />
          )}
        </div>
      </main>
      {toast && <div className="toast" role="status">{toast}</div>}
    </div>
  );
}

interface SettingsPageProps {
  section: Section;
  runtime: RuntimeInfo | null;
  settings: ScrcpySettings;
  busy: boolean;
  adbMessage: string;
  scrcpyMessage: string;
  logs: string[];
  diagnosticLogPath: string;
  openDiagnosticLog: () => void;
  updateSetting: <K extends keyof ScrcpySettings>(key: K, value: ScrcpySettings[K]) => void;
  updateAdb: () => void;
  updateScrcpy: () => void;
  appUpdate: AppUpdateInfo;
  checkAppUpdate: () => void;
  installAppUpdate: () => void;
  chooseRecordDirectory: () => Promise<void>;
  openDocs: (url: string) => void;
}

function SettingsPage({
  section,
  runtime,
  settings,
  busy,
  adbMessage,
  scrcpyMessage,
  logs,
  diagnosticLogPath,
  openDiagnosticLog,
  updateSetting,
  updateAdb,
  updateScrcpy,
  appUpdate,
  checkAppUpdate,
  installAppUpdate,
  chooseRecordDirectory,
  openDocs,
}: SettingsPageProps) {
  if (section === 'runtime') {
    return (
      <div className="settings-stack">
        <section className="settings-card">
          <div className="section-head"><div><h2>ADB · Android Debug Bridge</h2><p>通过 USB 或 Wi‑Fi 与 Android 设备通信。</p></div><span className={`badge ${runtime?.adbPath ? 'success' : 'warning'}`}>{runtime?.adbPath ? '已就绪' : '未找到'}</span></div>
          <div className="runtime-row"><span>ADB 路径</span><code>{runtime?.adbPath ?? '未安装'}</code></div>
          <div className="runtime-row"><span>ADB 版本</span><code>{runtime?.adbVersion?.split('\n')[0] ?? '—'}</code></div>
          <div className="runtime-row"><span>scrcpy</span><code>{runtime?.scrcpyPath ? `${runtime.scrcpyPath} · ${runtime.scrcpyVersion?.split('\n')[0] ?? ''}` : '未找到'}</code></div>
          <div className="runtime-actions">
            <button className="button primary" disabled={busy || runtime?.platform !== 'darwin'} onClick={updateAdb}>{busy ? '更新中…' : '↓ 下载 / 更新最新 ADB'}</button>
            <button className="button" onClick={() => openDocs('https://developer.android.com/tools/releases/platform-tools')}>官方更新说明 ↗</button>
          </div>
          {runtime?.platform !== 'darwin' && <div className="hint">当前更新器仅提供 macOS 官方 Platform Tools。Windows / Linux 可将 adb 加入系统 PATH。</div>}
          {adbMessage && <pre className="command-output">{adbMessage}</pre>}
        </section>
        <section className="settings-card">
          <h2>scrcpy</h2>
          <p>从 scrcpy 官方 GitHub Releases 下载最新版，保存在与 ADB 相同的托管工具目录中。</p>
          <div className="runtime-row"><span>scrcpy 路径</span><code>{runtime?.scrcpyPath ?? `未安装 · ${runtime?.managedScrcpyPath ?? ''}`}</code></div>
          <div className="runtime-row"><span>scrcpy 版本</span><code>{runtime?.scrcpyVersion?.split('\n')[0] ?? '—'}</code></div>
          <button className="button primary" disabled={busy || runtime?.platform !== 'darwin'} onClick={updateScrcpy}>
            {busy ? '更新中…' : '↓ 下载 / 更新最新 scrcpy'}
          </button>
          {runtime?.platform !== 'darwin' && <div className="hint">官方安装包更新目前仅支持 macOS。</div>}
          {scrcpyMessage && <pre className="command-output">{scrcpyMessage}</pre>}
          <button className="button" onClick={() => openDocs('https://github.com/Genymobile/scrcpy')}>scrcpy 项目文档 ↗</button>
        </section>
        <section className="settings-card">
          <h2>应用更新</h2>
          <p>当前版本：{appUpdate.currentVersion || '未知'}{appUpdate.version ? ` · 发现新版本 ${appUpdate.version}` : ''}</p>
          {appUpdate.status === 'downloading' && <div className="hint">下载中：{Math.round(appUpdate.progress ?? 0)}%</div>}
          {appUpdate.status === 'downloaded' && <div className="hint">更新已下载，重启后即可安装。</div>}
          {appUpdate.status === 'error' && <div className="hint">{appUpdate.message}</div>}
          <div className="runtime-actions">
            {appUpdate.status === 'downloaded'
              ? <button className="button primary" onClick={installAppUpdate}>重启并更新</button>
              : appUpdate.status === 'available'
                ? <button className="button primary" onClick={installAppUpdate}>下载更新</button>
                : <button className="button" disabled={busy} onClick={checkAppUpdate}>检查应用更新</button>}
          </div>
        </section>
      </div>
    );
  }

  if (section === 'about') {
    return (
      <div className="settings-card about-card">
        <img className="about-logo" src={appIcon} alt="" aria-hidden="true" /><h2>ScrcpyX</h2><p>本机 Android 设备控制台</p>
        <p>以 ADB 管理 USB / Wi‑Fi 连接，以 scrcpy 提供画面、声音与 UHID 键盘控制。设备命令在本机执行，不经过云端。</p>
        <button className="button" onClick={() => openDocs('https://github.com/Genymobile/scrcpy')}>了解 scrcpy ↗</button>
      </div>
    );
  }

  if (section === 'settings') {
    return (
      <div className="settings-card">
        <h2>设备扫描与连接</h2>
        <div className="setting-row"><div><strong>默认无线调试端口</strong><p>设备需先通过 USB 执行“开启 5555”；部分 Android 11+ 设备请在系统中开启无线调试。</p></div><span className="fixed-value">5555</span></div>
        <div className="setting-row"><div><strong>设备状态刷新</strong><p>每 3 秒查询一次 ADB 连接状态。</p></div><span className="fixed-value">3 秒</span></div>
        <div className="setting-row"><div><strong>扫描范围保护</strong><p>全端口扫描限 IPv4 CIDR、每次不超过 512 个地址。</p></div><span className="fixed-value">已启用</span></div>
        <div className="setting-row"><div><strong>默认键盘模式</strong><p>UHID 会把 Android 设备模拟为实体键盘；旧设备可改用 SDK。</p></div><strong>UHID</strong></div>
      </div>
    );
  }

  if (section === 'more') {
    return (
      <div className="settings-stack">
        <section className="settings-card">
          <div className="section-head">
            <div><h2>诊断日志</h2><p>仅保存在本机；记录连接阶段与错误，IP 仅保留网段，设备名称和序列号不会写入。遇到“无路由”时会自动重启 ADB 并重试一次，期间设备连接会短暂刷新。</p></div>
            <button className="button" onClick={openDiagnosticLog}>打开日志</button>
          </div>
          <code className="code-block">{diagnosticLogPath || '正在获取日志路径…'}</code>
        </section>
        <section className="settings-card">
          <h2>最近操作</h2>
          {logs.length ? <div className="log-list">{logs.map((line) => <code key={line}>{line}</code>)}</div> : <p>暂无操作记录。</p>}
        </section>
        <section className="settings-card">
          <h2>ADB 快速参考</h2>
          <p>无线调试默认端口：5555。只扫描你有权管理的本地网络。</p>
          <button className="button" onClick={() => openDocs('https://developer.android.com/tools/adb')}>ADB 官方文档 ↗</button>
        </section>
      </div>
    );
  }

  return (
    <div className="settings-stack">
      {(section === 'display' || section === 'windows') && (
        <section className="settings-card">
          <h2>显示与窗口</h2>
          <div className="setting-row"><div><strong>最大尺寸</strong><p>缩小画面可降低传输带宽与编码负载。</p></div>
            <select value={settings.maxSize} onChange={(event) => updateSetting('maxSize', Number(event.target.value))}><option value={720}>720 px</option><option value={1080}>1080 px</option><option value={1440}>1440 px</option><option value={1920}>1920 px</option><option value={2560}>2560 px</option><option value={3840}>3840 px</option></select>
          </div>
          <Toggle label="关闭设备屏幕" detail="镜像时关闭手机物理屏幕以节省电量。" checked={settings.turnScreenOff} onChange={(value) => updateSetting('turnScreenOff', value)} />
          <Toggle label="保持设备唤醒" detail="连接时阻止屏幕自动休眠。" checked={settings.stayAwake} onChange={(value) => updateSetting('stayAwake', value)} />
        </section>
      )}
      {(section === 'video' || section === 'display') && (
        <section className="settings-card">
          <h2>视频传输</h2>
          <div className="setting-row"><div><strong>视频码率</strong><p>码率越高画质越清晰，同时占用更多网络带宽。</p></div>
            <select value={settings.videoBitRate} onChange={(event) => updateSetting('videoBitRate', Number(event.target.value))}><option value={2}>2 Mbps</option><option value={4}>4 Mbps</option><option value={6}>6 Mbps</option><option value={8}>8 Mbps</option><option value={12}>12 Mbps</option><option value={16}>16 Mbps</option><option value={24}>24 Mbps</option><option value={32}>32 Mbps</option></select>
          </div>
          <div className="hint">当前通过 scrcpy 默认 H.264 编码器传输。高级参数可在“更多”中继续扩展。</div>
        </section>
      )}
      {(section === 'audio' || section === 'display') && (
        <section className="settings-card">
          <h2>音频转发</h2>
          <Toggle label="转发设备音频" detail="使用 scrcpy 将 Android 音频传输到本机；需要 Android 11 或更高版本。" checked={settings.audioForwarding} onChange={(value) => updateSetting('audioForwarding', value)} />
          <div className="hint">设置会立即保存；正在运行的镜像会自动重启以应用变更，画面会短暂中断。</div>
          {!settings.audioForwarding && <div className="hint">启动镜像时将使用 --no-audio，不传输设备声音。</div>}
        </section>
      )}
      {(section === 'control' || section === 'display') && (
        <section className="settings-card">
          <h2>键盘与控制</h2>
          <div className="setting-row"><div><strong>默认键盘模式</strong><p>UHID 模拟硬件键盘，兼容性通常较好；SDK 模式适合无法使用 UHID 的设备。</p></div>
            <select value={settings.keyboard} onChange={(event) => updateSetting('keyboard', event.target.value as ScrcpySettings['keyboard'])}><option value="uhid">UHID（默认）</option><option value="sdk">SDK</option><option value="aoa">AOA</option></select>
          </div>
          <Toggle label="显示触摸位置" detail="在设备屏幕上显示触摸反馈。" checked={settings.showTouches} onChange={(value) => updateSetting('showTouches', value)} />
        </section>
      )}
      {(section === 'recording' || section === 'display') && (
        <section className="settings-card">
          <h2>屏幕录制</h2>
          <Toggle label="启动镜像时录制" detail="将画面保存为 MP4；音频是否包含取决于上方音频转发开关。" checked={settings.recordingEnabled} onChange={(value) => updateSetting('recordingEnabled', value)} />
          <div className="record-directory"><code>{settings.recordDirectory || '未选择录制目录'}</code><button className="button" onClick={() => void chooseRecordDirectory()}>选择目录</button></div>
          {settings.recordingEnabled && !settings.recordDirectory && <div className="hint">启用录制前请先选择保存目录。</div>}
        </section>
      )}
    </div>
  );
}

function Toggle({ label, detail, checked, onChange }: { label: string; detail: string; checked: boolean; onChange: (value: boolean) => void }) {
  return (
    <label className="setting-row toggle-setting">
      <div><strong>{label}</strong><p>{detail}</p></div>
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
    </label>
  );
}

const root = createRoot(document.getElementById('root')!);
root.render(
  <React.StrictMode><App /></React.StrictMode>,
);
if (import.meta.hot) import.meta.hot.dispose(() => root.unmount());
