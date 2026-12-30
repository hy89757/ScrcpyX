import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { autoUpdater } from 'electron-updater';
import { spawn, execFile } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { createConnection, isIP, type Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import https from 'node:https';
import { createReadStream, createWriteStream } from 'node:fs';
import type { AppUpdateInfo, AndroidDevice, DeviceConnection, PortScanMode, RuntimeInfo, ScrcpySettings, ScanResult } from '../shared/types';

const execFileAsync = promisify(execFile);
const PLATFORM_TOOLS_URL = 'https://dl.google.com/android/repository/platform-tools-latest-darwin.zip';
const SCRCPY_RELEASES_API_URL = 'https://api.github.com/repos/Genymobile/scrcpy/releases/latest';
const SCRCPY_DOWNLOAD_HOSTS = ['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'];
const MAX_SCRCPY_ARCHIVE_BYTES = 100 * 1024 * 1024;
const MAX_SCAN_HOSTS = 512;
const MAX_FULL_SCAN_HOSTS = 4;
const ALL_PORTS: number[] = Array.from({ length: 65535 }, (_, index) => index + 1);
const COMMON_PORTS: number[] = [
  5037, 5038, 5044, 5555, 5556, 7555, 8008, 8080, 8710, 8888,
  9555, 9999, 3141, 3214, 4444, 5000, 6666, 8889, 12345, 35000,
];
const MAX_SCRCPY_OUTPUT_LENGTH = 32 * 1024;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const deviceAliases = new Map<string, string>();
const scrcpyProcesses = new Map<string, ReturnType<typeof spawn>>();
const scrcpyExitPromises = new Map<string, Promise<void>>();
const scrcpyRestarts = new Set<string>();
let mainWindow: BrowserWindow | null = null;
let preferencePath = '';
let appUpdateDownloaded = false;
let lastDeviceSummary: string | null = null;
let adbServerRestart: Promise<void> | null = null;
let scrcpySettingsUpdate: Promise<void> = Promise.resolve();

function sendAppUpdate(update: AppUpdateInfo): void {
  mainWindow?.webContents.send('app-update-status', update);
}

function setupAppUpdater(): void {
  autoUpdater.autoDownload = false;
  autoUpdater.allowPrerelease = false;
  autoUpdater.on('checking-for-update', () => {
    sendAppUpdate({ status: 'checking', currentVersion: app.getVersion() });
  });
  autoUpdater.on('update-available', (info) => {
    sendAppUpdate({ status: 'available', currentVersion: app.getVersion(), version: info.version });
  });
  autoUpdater.on('update-not-available', () => {
    sendAppUpdate({ status: 'not-available', currentVersion: app.getVersion() });
  });
  autoUpdater.on('download-progress', (progress) => {
    sendAppUpdate({
      status: 'downloading',
      currentVersion: app.getVersion(),
      progress: progress.percent,
    });
  });
  autoUpdater.on('update-downloaded', (info) => {
    appUpdateDownloaded = true;
    sendAppUpdate({ status: 'downloaded', currentVersion: app.getVersion(), version: info.version });
  });
  autoUpdater.on('error', (error) => {
    sendAppUpdate({ status: 'error', currentVersion: app.getVersion(), message: error.message });
  });
}

function appDataPath(...parts: string[]): string {
  return path.join(app.getPath('userData'), ...parts);
}

function diagnosticLogPath(): string {
  return appDataPath('logs', 'scrcpyx.log');
}

function summarizeDiagnosticError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, (address) => `${address.split('.').slice(0, 3).join('.')}.x`)
    .replace(/\b(?:[a-f\d]{1,4}:){2,}[a-f\d:.%]+\b/gi, '[IPv6]')
    .slice(0, 400);
}

function maskDiagnosticEndpoint(address: string): string {
  const match = address.match(/^\[([^\]]+)\]:(\d+)$/) ?? address.match(/^([^:]+):(\d+)$/);
  if (!match) return '[invalid endpoint]';
  const ip = match[1];
  if (isIP(ip) === 4) return `${ip.split('.').slice(0, 3).join('.')}.x:${match[2]}`;
  if (isIP(ip) === 6) return `[IPv6]:${match[2]}`;
  return '[invalid endpoint]';
}

function writeDiagnosticLog(event: string, details: Record<string, unknown> = {}): void {
  try {
    const file = diagnosticLogPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify({
      time: new Date().toISOString(),
      event,
      ...details,
    })}\n`, 'utf8');
  } catch (error) {
    console.error('Unable to write diagnostic log:', error);
  }
}

function loadPreferences(): void {
  preferencePath = appDataPath('preferences.json');
  try {
    const saved = JSON.parse(fs.readFileSync(preferencePath, 'utf8')) as {
      deviceAliases?: Record<string, string>;
    };
    for (const [serial, alias] of Object.entries(saved.deviceAliases ?? {})) {
      if (typeof alias === 'string') deviceAliases.set(serial, alias);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error('Unable to load preferences:', error);
    }
  }
}

function savePreferences(): void {
  const aliases = Object.fromEntries(deviceAliases);
  const tempPath = `${preferencePath}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify({ deviceAliases: aliases }, null, 2), 'utf8');
  fs.renameSync(tempPath, preferencePath);
}

function findBinary(name: string): string | null {
  const extension = process.platform === 'win32' ? '.exe' : '';
  const executable = `${name}${extension}`;
  const managed = name === 'adb'
    ? appDataPath('platform-tools', executable)
    : name === 'scrcpy'
      ? appDataPath('platform-tools', 'scrcpy', executable)
      : '';
  if (managed && fs.existsSync(managed)) return managed;
  if (name === 'adb') {
    const bundled = path.join(process.resourcesPath, 'platform-tools', executable);
    if (fs.existsSync(bundled)) return bundled;
  }

  const searchDirectories = [
    ...(process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : []),
    ...(process.env.PATH ?? '').split(path.delimiter),
  ];
  for (const directory of searchDirectories) {
    if (!directory) continue;
    const candidate = path.join(directory, executable);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

async function run(binary: string, args: string[], timeout = 15_000): Promise<string> {
  try {
    const { stdout, stderr } = await execFileAsync(binary, args, {
      timeout,
      maxBuffer: MAX_OUTPUT_BYTES,
      windowsHide: true,
    });
    return `${stdout}${stderr}`.trim();
  } catch (error) {
    const commandError = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
    const details = `${commandError.stdout ?? ''}${commandError.stderr ?? ''}`.trim();
    throw new Error(details || commandError.message);
  }
}

async function restartAdbServer(binary: string): Promise<void> {
  if (!adbServerRestart) {
    adbServerRestart = (async () => {
      await run(binary, ['kill-server'], 10_000);
      await run(binary, ['start-server'], 15_000);
    })();
  }
  const restart = adbServerRestart;
  try {
    await restart;
  } finally {
    if (adbServerRestart === restart) adbServerRestart = null;
  }
}

function adbPath(): string {
  const binary = findBinary('adb');
  if (!binary) throw new Error('找不到 ADB。请在“运行环境”中下载官方 Platform Tools，或把 adb 加入 PATH。');
  return binary;
}

function validateSerial(serial: string): void {
  if (!/^[a-zA-Z0-9._:[\]-]{1,128}$/.test(serial)) {
    throw new Error('设备标识格式无效。');
  }
}

function validatePort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('端口必须是 1–65535 之间的整数。');
  }
  return port;
}

function validateAddress(address: string): string {
  const trimmed = address.trim();
  const match = trimmed.match(/^\[([0-9a-fA-F:]+)\]:(\d{1,5})$/) ??
    trimmed.match(/^([^:[\]\s]+):(\d{1,5})$/);
  if (!match || isIP(match[1]) === 0) {
    throw new Error('请输入 IP:端口，例如 192.168.1.20:5555。');
  }
  const port = Number(match[2]);
  validatePort(port);
  return `${isIP(match[1]) === 6 ? `[${match[1]}]` : match[1]}:${port}`;
}

async function resolveVersion(binary: string, args: string[]): Promise<string | null> {
  try {
    return await run(binary, args, 5_000);
  } catch {
    return null;
  }
}

async function getRuntimeInfo(): Promise<RuntimeInfo> {
  const adb = findBinary('adb');
  const scrcpy = findBinary('scrcpy');
  const adbVersion = adb ? await resolveVersion(adb, ['version']) : null;
  const scrcpyVersion = scrcpy ? await resolveVersion(scrcpy, ['--version']) : null;
  return {
    adbPath: adb,
    adbVersion,
    scrcpyPath: scrcpy,
    scrcpyVersion,
    managedAdbPath: appDataPath('platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb'),
    managedScrcpyPath: appDataPath('platform-tools', 'scrcpy', 'scrcpy'),
    platform: process.platform,
  };
}

async function listDevices(): Promise<AndroidDevice[]> {
  let output: string;
  try {
    output = await run(adbPath(), ['devices', '-l']);
  } catch (error) {
    writeDiagnosticLog('devices-list-error', { error: summarizeDiagnosticError(error) });
    throw error;
  }
  const devices = output
    .split(/\r?\n/)
    .slice(1)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('*'))
    .map((line) => {
      const [serial, state, ...details] = line.split(/\s+/);
      const attributes = Object.fromEntries(
        details.flatMap((part) => {
          const separator = part.indexOf(':');
          return separator < 1 ? [] : [[part.slice(0, separator), part.slice(separator + 1)]];
        }),
      );
      const isWifi = serial.includes(':') || serial.startsWith('[') || serial.includes('_adb-tls-') || serial.includes('_adbd.');
      const connection: DeviceConnection = isWifi ? 'wifi' : 'usb';
      return {
        serial,
        state,
        model: attributes.model?.replaceAll('_', ' ') ?? attributes.device ?? 'Android device',
        product: attributes.product ?? '',
        connection,
        alias: deviceAliases.get(serial) ?? '',
        lastSeen: Date.now(),
      };
    });
  const states = devices.reduce<Record<string, number>>((counts, device) => {
    counts[device.state] = (counts[device.state] ?? 0) + 1;
    return counts;
  }, {});
  const details = {
    usbCount: devices.filter((device) => device.connection === 'usb').length,
    wifiCount: devices.filter((device) => device.connection === 'wifi').length,
    states,
  };
  const summary = JSON.stringify(details);
  if (summary !== lastDeviceSummary) {
    writeDiagnosticLog('devices-list-changed', details);
    lastDeviceSummary = summary;
  }
  return devices;
}

async function assertConnected(serial: string): Promise<void> {
  validateSerial(serial);
  const output = await run(adbPath(), ['-s', serial, 'get-state']);
  if (output !== 'device') throw new Error(`设备 ${serial} 当前不可用：${output || '未知状态'}`);
}

async function probePort(ip: string, port: number, timeout = 650): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let socket: Socket;
    const finish = (open: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    socket = createConnection({ host: ip, port });
    socket.setTimeout(timeout);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function ipv4ToNumber(address: string): number {
  return address.split('.').reduce((number, part) => ((number << 8) | Number(part)) >>> 0, 0);
}

function numberToIpv4(number: number): string {
  return [24, 16, 8, 0].map((shift) => (number >>> shift) & 255).join('.');
}

function scanTargets(cidr: string): string[] {
  const input = cidr.trim();
  const lastOctetRange = input.match(/^((?:\d{1,3}\.){3})(\d{1,3})-(\d{1,3})$/);
  if (lastOctetRange) {
    const [, prefix, startText, endText] = lastOctetRange;
    const start = Number(startText);
    const end = Number(endText);
    if (isIP(`${prefix}${start}`) !== 4 || isIP(`${prefix}${end}`) !== 4 || start > end) {
      throw new Error('末段 IP 范围无效，请使用例如 192.168.1.10-30 的格式。');
    }
    const count = end - start + 1;
    if (count > MAX_SCAN_HOSTS) {
      throw new Error(`全端口扫描每次最多扫描 ${MAX_SCAN_HOSTS} 个地址。`);
    }
    return Array.from({ length: count }, (_, offset) => `${prefix}${start + offset}`);
  }

  const [address, prefixText, extra] = input.split('/');
  if (extra !== undefined || isIP(address) !== 4) {
    throw new Error('请输入 IPv4 CIDR（如 192.168.1.0/24）或末段范围（如 192.168.1.10-30）。');
  }
  const prefix = prefixText === undefined ? 32 : Number(prefixText);
  if (!Number.isInteger(prefix) || prefix < 16 || prefix > 32) {
    throw new Error('扫描网段掩码须在 /16 到 /32 之间。');
  }
  const count = 2 ** (32 - prefix);
  if (count > MAX_SCAN_HOSTS) {
    throw new Error(`全端口扫描每次最多扫描 ${MAX_SCAN_HOSTS} 个地址，请缩小网段（例如 /23）。`);
  }

  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  const network = (ipv4ToNumber(address) & mask) >>> 0;
  return Array.from({ length: count }, (_, offset) => numberToIpv4((network + offset) >>> 0));
}

async function scanPorts(cidr: string, mode: PortScanMode = 'common'): Promise<ScanResult[]> {
  const targets = scanTargets(cidr);
  const ports = mode === 'full' ? ALL_PORTS : COMMON_PORTS;
  if (mode === 'full' && targets.length > MAX_FULL_SCAN_HOSTS) {
    throw new Error(
      `全端口扫描每次最多 ${MAX_FULL_SCAN_HOSTS} 个地址，请缩小网段（例如 192.168.1.190-210）或改用常用端口模式。`,
    );
  }
  const portsPerHost = ports.length;
  const totalProbes = targets.length * portsPerHost;
  const results: ScanResult[] = [];
  const concurrency = Math.min(128, totalProbes);
  let nextProbe = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (nextProbe < totalProbes) {
      const probe = nextProbe++;
      const result = {
        ip: targets[Math.floor(probe / portsPerHost)],
        port: ports[probe % portsPerHost],
        open: false,
      };
      result.open = await probePort(result.ip, result.port, mode === 'full' ? 150 : 400);
      if (result.open) results.push({ ...result, source: 'scan' as const });
    }
  }));
  results.sort((left, right) => left.ip.localeCompare(right.ip) || left.port - right.port);
  return results;
}

function parseMdnsServices(output: string): ScanResult[] {
  const found = new Map<string, ScanResult>();
  for (const line of output.split(/\r?\n/)) {
    // 兼容两类广播：Android 11+ 无线调试的 _adb-tls-connect._tcp，以及传统 5555 端口调试的 _adb._tcp。
    // _adb-tls-pairing._tcp 是配对端口，不能用于连接，需要排除。
    if (!/(?:^|[.\s])_adb(?:-tls-connect)?\._tcp(?:[.\s]|$)/.test(line)) continue;
    const columns = line.trim().split(/\s+/);
    if (columns.length < 2) continue;
    const endpoint = columns[columns.length - 1];
    const match = endpoint.match(/^(\[[0-9a-fA-F:.]+\]|[\d.]+):(\d{1,5})$/);
    if (!match || isIP(match[1].replace(/^\[|\]$/g, '')) === 0) continue;
    const port = Number(match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    const ip = match[1].startsWith('[') ? match[1].slice(1, -1) : match[1];
    const serial = columns[0];
    const label = serial.replace(/^adb-/, '').replace(/-[A-Za-z0-9]{6,}$/, '');
    found.set(`${ip}:${port}`, { ip, port, open: true, source: 'mdns', label });
  }
  return Array.from(found.values());
}

function captureForDuration(binary: string, args: string[], duration: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { windowsHide: true });
    let output = '';
    let timedOut = false;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { output += chunk; });
    child.stderr.on('data', (chunk: string) => { output += chunk; });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, duration);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        resolve(output.trim());
      } else if (code === 0) {
        resolve(output.trim());
      } else {
        reject(new Error(output.trim() || `${binary} exited with ${signal ?? `code ${code}`}`));
      }
    });
  });
}

function parseDnsSdInstances(output: string, serviceType: string): string[] {
  const found = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const columns = line.trim().split(/\s+/);
    const addIndex = columns.indexOf('Add');
    if (addIndex < 0 || columns[addIndex + 4]?.replace(/\.$/, '') !== serviceType) continue;
    const instance = columns.slice(addIndex + 5).join(' ');
    if (instance) found.add(instance);
  }
  return Array.from(found);
}

async function discoverWithBonjour(): Promise<ScanResult[]> {
  if (process.platform !== 'darwin') {
    writeDiagnosticLog('bonjour-skipped', { reason: 'unsupported-platform' });
    return [];
  }
  const serviceTypes = ['_adb-tls-connect._tcp', '_adb._tcp'];
  const browseStarted = Date.now();
  const browseResults = await Promise.all(serviceTypes.map(async (serviceType) => ({
    serviceType,
    instances: parseDnsSdInstances(
      await captureForDuration('/usr/bin/dns-sd', ['-B', serviceType, 'local.'], 1_200),
      serviceType,
    ),
  })));
  for (const { serviceType, instances } of browseResults) {
    writeDiagnosticLog('bonjour-browse-complete', {
      serviceType,
      serviceCount: instances.length,
      durationMs: Date.now() - browseStarted,
    });
  }
  const services = browseResults.flatMap(({ serviceType, instances }) =>
    instances.map((instance) => ({ serviceType, instance })));
  const results = await Promise.all(services.map(async ({ serviceType, instance }) => {
    const resolveStarted = Date.now();
    let output: string;
    try {
      output = await captureForDuration(
        '/usr/bin/dns-sd',
        ['-L', instance, serviceType, 'local.'],
        1_200,
      );
    } catch (error) {
      writeDiagnosticLog('bonjour-resolve-error', {
        serviceType,
        durationMs: Date.now() - resolveStarted,
        error: summarizeDiagnosticError(error),
      });
      throw error;
    }
    const endpoint = output.match(/can be reached at\s+(\S+):(\d+)\b/);
    if (!endpoint) {
      writeDiagnosticLog('bonjour-resolve-empty', {
        serviceType,
        durationMs: Date.now() - resolveStarted,
      });
      return [];
    }
    const port = Number(endpoint[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      writeDiagnosticLog('bonjour-resolve-invalid-port', { serviceType });
      return [];
    }
    const addresses = await lookup(endpoint[1].replace(/\.$/, ''), { all: true, family: 4 })
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOTFOUND' || error.code === 'EAI_AGAIN') {
          writeDiagnosticLog('bonjour-address-unresolved', {
            serviceType,
            durationMs: Date.now() - resolveStarted,
            errorCode: error.code,
          });
          return [];
        }
        throw error;
      });
    const label = instance.replace(/^adb-/, '').replace(/-[A-Za-z0-9]{6,}$/, '');
    const resolved = addresses.map(({ address }) => ({
      ip: address,
      port,
      open: true,
      source: 'mdns' as const,
      label,
    }));
    writeDiagnosticLog('bonjour-resolve-complete', {
      serviceType,
      addressCount: resolved.length,
      port,
      durationMs: Date.now() - resolveStarted,
    });
    return resolved;
  }));
  const unique = new Map<string, ScanResult>();
  for (const result of results.flat()) unique.set(`${result.ip}:${result.port}`, result);
  writeDiagnosticLog('bonjour-discovery-complete', {
    serviceCount: services.length,
    resultCount: unique.size,
    durationMs: Date.now() - browseStarted,
  });
  return Array.from(unique.values());
}

const PRIVATE_LAN_PREFIX = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

function detectLanCidr(): string {
  const interfaces = networkInterfaces();
  const candidates: Array<{ cidr: string; score: number }> = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || !entry.address || !entry.netmask) continue;
      if (entry.address.startsWith('127.') || entry.address.startsWith('169.254.')) continue;
      const mask = ipv4ToNumber(entry.netmask);
      let prefix = 0;
      for (let bit = 31; bit >= 0; bit -= 1) {
        if (((mask >>> bit) & 1) === 1) prefix += 1;
        else break;
      }
      // 高位连续为 1、低位全为 0 才是合法网段掩码，否则跳过该接口。
      const expectedMask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
      if (prefix === 0 || expectedMask !== mask) continue;
      // 扫描上限 512 个地址，掩码不足 /23 时收敛到 /23，避免超出单次扫描规模。
      const clamped = Math.max(prefix, 23);
      const clampedMask = (0xffffffff << (32 - clamped)) >>> 0;
      const network = numberToIpv4((ipv4ToNumber(entry.address) & clampedMask) >>> 0);
      const score = PRIVATE_LAN_PREFIX.test(entry.address) ? 100 : 1;
      candidates.push({ cidr: `${network}/${clamped}`, score: score - (/^(en|eth)/.test(name) ? 0 : 10) });
    }
  }
  candidates.sort((left, right) => right.score - left.score);
  return candidates[0]?.cidr ?? '';
}

async function discoverDevices(): Promise<ScanResult[]> {
  const started = Date.now();
  writeDiagnosticLog('wireless-discovery-start', { platform: process.platform });
  let adb: string;
  try {
    adb = adbPath();
  } catch (error) {
    writeDiagnosticLog('wireless-discovery-adb-unavailable', { error: summarizeDiagnosticError(error) });
    throw error;
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let output = '';
    const attemptStarted = Date.now();
    try {
      output = await run(adb, ['mdns', 'services'], 6_000);
    } catch (error) {
      writeDiagnosticLog('adb-mdns-error', {
        attempt: attempt + 1,
        durationMs: Date.now() - attemptStarted,
        error: summarizeDiagnosticError(error),
      });
      if (attempt === 1) throw new Error(`无线调试发现不可用：${(error as Error).message}`);
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      continue;
    }
    const results = parseMdnsServices(output);
    writeDiagnosticLog('adb-mdns-complete', {
      attempt: attempt + 1,
      resultCount: results.length,
      durationMs: Date.now() - attemptStarted,
    });
    if (results.length > 0) {
      writeDiagnosticLog('wireless-discovery-complete', {
        source: 'adb-mdns',
        resultCount: results.length,
        durationMs: Date.now() - started,
      });
      return results;
    }
    await new Promise((resolve) => setTimeout(resolve, 2_500));
  }
  const fallbackStarted = Date.now();
  writeDiagnosticLog('bonjour-fallback-start');
  try {
    const results = await discoverWithBonjour();
    writeDiagnosticLog('wireless-discovery-complete', {
      source: 'bonjour',
      resultCount: results.length,
      fallbackDurationMs: Date.now() - fallbackStarted,
      durationMs: Date.now() - started,
    });
    return results;
  } catch (error) {
    writeDiagnosticLog('wireless-discovery-error', {
      source: 'bonjour',
      durationMs: Date.now() - started,
      error: summarizeDiagnosticError(error),
    });
    throw error;
  }
}

function validateScrcpySettings(settings: ScrcpySettings): ScrcpySettings {
  if (!settings || typeof settings !== 'object') {
    throw new Error('镜像设置无效。');
  }
  if (!Number.isInteger(settings.maxSize) || settings.maxSize < 480 || settings.maxSize > 8192) {
    throw new Error('画面最大边长须在 480–8192 之间。');
  }
  if (!Number.isInteger(settings.videoBitRate) || settings.videoBitRate < 1 || settings.videoBitRate > 100) {
    throw new Error('视频码率须在 1–100 Mbps 之间。');
  }
  if (!['uhid', 'sdk', 'aoa'].includes(settings.keyboard)) {
    throw new Error('不支持的键盘模式。');
  }
  for (const key of ['audioForwarding', 'showTouches', 'stayAwake', 'turnScreenOff', 'recordingEnabled'] as const) {
    if (typeof settings[key] !== 'boolean') throw new Error(`镜像设置 ${key} 无效。`);
  }
  if (typeof settings.recordDirectory !== 'string' || settings.recordDirectory.length > 2048) {
    throw new Error('录制保存目录无效。');
  }
  return settings;
}

async function startScrcpy(serial: string, input: ScrcpySettings): Promise<number> {
  validateSerial(serial);
  const settings = validateScrcpySettings(input);
  const scrcpy = findBinary('scrcpy');
  if (!scrcpy) throw new Error('找不到 scrcpy。请在“运行环境”中下载官方版本，或将 scrcpy 加入 PATH。');
  if (scrcpyProcesses.has(serial)) throw new Error('该设备的 scrcpy 已经在运行。');

  const args = [
    '--serial',
    serial,
    `--max-size=${settings.maxSize}`,
    `--video-bit-rate=${settings.videoBitRate}M`,
    `--keyboard=${settings.keyboard}`,
  ];
  if (!settings.audioForwarding) args.push('--no-audio');
  if (settings.showTouches) args.push('--show-touches');
  if (settings.stayAwake) args.push('--stay-awake');
  if (settings.turnScreenOff) args.push('--turn-screen-off');

  if (settings.recordingEnabled) {
    if (!settings.recordDirectory) throw new Error('请先在“录制”页面选择保存目录。');
    fs.mkdirSync(settings.recordDirectory, { recursive: true });
    const safeSerial = serial.replace(/[^a-zA-Z0-9._-]/g, '_');
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    args.push('--record', path.join(settings.recordDirectory, `${safeSerial}-${timestamp}.mp4`));
  }

  const child = spawn(scrcpy, args, {
    cwd: path.dirname(scrcpy),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ADB: adbPath() },
    windowsHide: true,
  });
  let processOutput = '';
  let didSpawn = false;
  let resolveExitCleanup!: () => void;
  const exitCleanup = new Promise<void>((resolve) => {
    resolveExitCleanup = resolve;
  });
  const captureOutput = (chunk: Buffer) => {
    processOutput = `${processOutput}${chunk.toString('utf8')}`.slice(-MAX_SCRCPY_OUTPUT_LENGTH);
  };
  scrcpyExitPromises.set(serial, exitCleanup);
  child.once('spawn', () => {
    didSpawn = true;
  });
  child.stdout?.on('data', captureOutput);
  child.stderr?.on('data', captureOutput);
  child.once('error', (error) => {
    scrcpyProcesses.delete(serial);
    if (didSpawn) {
      mainWindow?.webContents.send('scrcpy-exit', { serial, error: error.message });
    } else {
      scrcpyExitPromises.delete(serial);
      resolveExitCleanup();
    }
  });
  child.once('exit', (code, signal) => {
    const restarting = scrcpyRestarts.delete(serial);
    void (async () => {
      const cleanupErrors: string[] = [];
      if (!restarting) {
        for (const keyCode of ['KEYCODE_HOME', 'KEYCODE_SLEEP']) {
          try {
            await run(adbPath(), ['-s', serial, 'shell', 'input', 'keyevent', keyCode]);
          } catch (error) {
            cleanupErrors.push(`${keyCode} 失败：${(error as Error).message}`);
          }
        }
      }
      const output = [
        code !== 0 || signal ? processOutput.trim() : '',
        ...cleanupErrors,
      ].filter(Boolean).join('\n');
      if (!restarting) {
        mainWindow?.webContents.send('scrcpy-exit', {
          serial,
          code,
          signal,
          error: output || undefined,
        });
      }
      scrcpyProcesses.delete(serial);
      scrcpyExitPromises.delete(serial);
      resolveExitCleanup();
    })();
  });
  scrcpyProcesses.set(serial, child);
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
  } catch (error) {
    scrcpyProcesses.delete(serial);
    throw error;
  }
  return child.pid ?? 0;
}

async function stopScrcpy(serial: string, restarting = false): Promise<void> {
  validateSerial(serial);
  const child = scrcpyProcesses.get(serial);
  if (!child) return;
  if (restarting) scrcpyRestarts.add(serial);
  child.kill();
  await scrcpyExitPromises.get(serial);
}

async function applyScrcpySettings(input: ScrcpySettings): Promise<{ restarted: number; failed: number }> {
  const settings = validateScrcpySettings(input);
  const operation = scrcpySettingsUpdate.then(async () => {
    let restarted = 0;
    let failed = 0;
    const serials = Array.from(scrcpyProcesses.keys());
    for (const serial of serials) {
      try {
        await stopScrcpy(serial, true);
        await assertConnected(serial);
        await startScrcpy(serial, settings);
        restarted += 1;
      } catch (error) {
        failed += 1;
        mainWindow?.webContents.send('scrcpy-exit', {
          serial,
          error: `设置已保存，但镜像未能应用新设置：${(error as Error).message}`,
        });
      }
    }
    writeDiagnosticLog('scrcpy-settings-applied', { restarted, failed });
    return { restarted, failed };
  });
  scrcpySettingsUpdate = operation.then(() => undefined, () => undefined);
  return operation;
}

function download(
  url: string,
  output: string,
  allowedHosts: string[] = ['dl.google.com'],
  maxBytes = 300 * 1024 * 1024,
  redirects = 0,
): Promise<void> {
  if (redirects > 5) return Promise.reject(new Error('下载服务器重定向次数过多。'));
  const parsedUrl = new URL(url);
  if (parsedUrl.protocol !== 'https:' || !allowedHosts.includes(parsedUrl.hostname)) {
    return Promise.reject(new Error('下载地址不是允许的官方 HTTPS 站点。'));
  }
  return new Promise((resolve, reject) => {
    const request = https.get(url, (response) => {
      if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400) {
        response.resume();
        const location = response.headers.location;
        if (!location) return reject(new Error('下载服务器返回了无效重定向。'));
        const nextUrl = new URL(location, url);
        if (nextUrl.protocol !== 'https:' || !allowedHosts.includes(nextUrl.hostname)) {
          return reject(new Error('下载被重定向到非官方地址。'));
        }
        return download(nextUrl.toString(), output, allowedHosts, maxBytes, redirects + 1).then(resolve, reject);
      }
      if (response.statusCode !== 200) {
        response.resume();
        return reject(new Error(`下载失败，HTTP ${response.statusCode ?? 'unknown'}。`));
      }
      const contentLength = Number(response.headers['content-length'] ?? 0);
      if (contentLength > maxBytes) {
        response.resume();
        return reject(new Error(`下载文件超过 ${Math.round(maxBytes / (1024 * 1024))} MB 安全上限。`));
      }
      const file = createWriteStream(output, { mode: 0o600 });
      let downloaded = 0;
      response.on('data', (chunk: Buffer) => {
        downloaded += chunk.length;
        if (downloaded > maxBytes) {
          response.destroy(new Error(`下载文件超过 ${Math.round(maxBytes / (1024 * 1024))} MB 安全上限。`));
        }
      });
      void pipeline(response, file).then(() => resolve(), reject);
    });
    request.setTimeout(60_000, () => request.destroy(new Error('下载超时。')));
    request.once('error', reject);
  });
}

function fetchGithubJson(url: string): Promise<unknown> {
  const parsedUrl = new URL(url);
  if (parsedUrl.protocol !== 'https:' || parsedUrl.hostname !== 'api.github.com') {
    return Promise.reject(new Error('scrcpy 版本信息必须来自 GitHub 官方 API。'));
  }
  return new Promise((resolve, reject) => {
    const request = https.get(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'ScrcpyX',
      },
    }, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        return reject(new Error(`获取 scrcpy 版本失败，HTTP ${response.statusCode ?? 'unknown'}。`));
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 5 * 1024 * 1024) {
          response.destroy(new Error('GitHub 版本信息超过 5 MB。'));
        } else {
          chunks.push(chunk);
        }
      });
      response.once('error', reject);
      response.once('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown);
        } catch (error) {
          reject(new Error(`无法解析 GitHub 返回的版本信息：${(error as Error).message}`));
        }
      });
    });
    request.setTimeout(15_000, () => request.destroy(new Error('获取 scrcpy 版本信息超时。')));
    request.once('error', reject);
  });
}

function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk: string | Buffer) => hash.update(chunk));
    stream.once('error', reject);
    stream.once('end', () => resolve(hash.digest('hex')));
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateExtractedScrcpyTree(root: string): void {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const entryPath = path.join(root, entry.name);
    if (entry.isSymbolicLink()) {
      const target = fs.readlinkSync(entryPath);
      if (path.isAbsolute(target)) throw new Error('scrcpy 压缩包包含指向目录外的符号链接。');
      const resolved = path.resolve(path.dirname(entryPath), target);
      const relative = path.relative(root, resolved);
      if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error('scrcpy 压缩包包含越界符号链接。');
      }
    } else if (entry.isDirectory()) {
      validateExtractedScrcpyTree(entryPath);
    } else if (!entry.isFile()) {
      throw new Error('scrcpy 压缩包包含不支持的文件类型。');
    }
  }
}

async function installScrcpyUpdate(): Promise<string> {
  if (process.platform !== 'darwin') {
    throw new Error('当前更新器仅支持官方 macOS scrcpy。');
  }
  if (scrcpyProcesses.size > 0) {
    throw new Error('请先关闭正在运行的 scrcpy，再进行更新。');
  }
  const releaseArch = process.arch === 'arm64' ? 'aarch64' : process.arch === 'x64' ? 'x86_64' : null;
  if (!releaseArch) throw new Error(`当前处理器架构 ${process.arch} 暂无官方 scrcpy 安装包。`);

  const release = await fetchGithubJson(SCRCPY_RELEASES_API_URL);
  if (!isRecord(release) || typeof release.tag_name !== 'string' || !Array.isArray(release.assets)) {
    throw new Error('GitHub 返回的 scrcpy 版本信息格式无效。');
  }
  const tag = release.tag_name;
  if (!/^v\d+(?:\.\d+)+$/.test(tag)) throw new Error('GitHub 返回了无效的 scrcpy 版本号。');
  const assetName = `scrcpy-macos-${releaseArch}-${tag}.tar.gz`;
  const asset = release.assets.find((item) => isRecord(item) && item.name === assetName);
  if (!isRecord(asset) || typeof asset.browser_download_url !== 'string' ||
      typeof asset.size !== 'number' || typeof asset.digest !== 'string') {
    throw new Error(`官方发布中没有适用于当前架构的 scrcpy 安装包（${assetName}）。`);
  }
  const expectedUrl = `https://github.com/Genymobile/scrcpy/releases/download/${tag}/${assetName}`;
  if (asset.browser_download_url !== expectedUrl) {
    throw new Error('GitHub 返回的 scrcpy 下载地址与官方发布路径不符。');
  }
  const digest = asset.digest.match(/^sha256:([a-f0-9]{64})$/i)?.[1]?.toLowerCase();
  if (!digest || asset.size < 1 || asset.size > MAX_SCRCPY_ARCHIVE_BYTES) {
    throw new Error('官方 scrcpy 安装包缺少有效的 SHA-256 校验值或超出大小限制。');
  }

  const dataDirectory = appDataPath();
  const tempDirectory = fs.mkdtempSync(path.join(dataDirectory, 'scrcpy-update-'));
  const archivePath = path.join(tempDirectory, assetName);
  const extractedPath = path.join(tempDirectory, 'extracted');
  const targetDirectory = appDataPath('platform-tools', 'scrcpy');
  const previousDirectory = path.join(tempDirectory, 'previous');
  try {
    await download(asset.browser_download_url, archivePath, SCRCPY_DOWNLOAD_HOSTS, MAX_SCRCPY_ARCHIVE_BYTES);
    if (fs.statSync(archivePath).size !== asset.size || await sha256File(archivePath) !== digest) {
      throw new Error('scrcpy 安装包的大小或 SHA-256 校验不匹配。');
    }

    const entries = (await run('/usr/bin/tar', ['-tzf', archivePath])).split(/\r?\n/).filter(Boolean);
    if (entries.some((entry) => entry.startsWith('/') || entry.includes('\\') ||
        entry.split('/').includes('..') || path.posix.normalize(entry).startsWith('../'))) {
      throw new Error('scrcpy 压缩包包含无效路径。');
    }
    const paths = entries.map((entry) => entry.replace(/\/$/, '')).filter(Boolean);
    const firstComponent = paths[0]?.split('/')[0];
    const hasSingleRootDirectory = Boolean(firstComponent) &&
      paths.some((entry) => entry.split('/').length > 1) &&
      paths.every((entry) => entry === firstComponent || entry.startsWith(`${firstComponent}/`));

    fs.mkdirSync(extractedPath);
    await run('/usr/bin/tar', [
      '-xzf',
      archivePath,
      '-C',
      extractedPath,
      ...(hasSingleRootDirectory ? ['--strip-components=1'] : []),
    ], 60_000);
    validateExtractedScrcpyTree(extractedPath);
    const extractedScrcpy = path.join(extractedPath, 'scrcpy');
    if (!fs.existsSync(extractedScrcpy) || !fs.statSync(extractedScrcpy).isFile()) {
      throw new Error('scrcpy 压缩包中没有预期的 scrcpy 可执行文件。');
    }
    if (!fs.existsSync(path.join(extractedPath, 'scrcpy-server'))) {
      throw new Error('scrcpy 压缩包中没有配套的 scrcpy-server。');
    }
    fs.chmodSync(extractedScrcpy, 0o700);
    const version = await run(extractedScrcpy, ['--version']);

    const platformToolsDirectory = path.dirname(targetDirectory);
    fs.mkdirSync(platformToolsDirectory, { recursive: true });
    if (fs.existsSync(targetDirectory)) fs.renameSync(targetDirectory, previousDirectory);
    try {
      fs.renameSync(extractedPath, targetDirectory);
    } catch (error) {
      if (fs.existsSync(previousDirectory)) fs.renameSync(previousDirectory, targetDirectory);
      throw error;
    }
    fs.rmSync(previousDirectory, { recursive: true, force: true });
    return version;
  } finally {
    fs.rmSync(tempDirectory, { recursive: true, force: true });
  }
}

async function installAdbUpdate(): Promise<string> {
  if (process.platform !== 'darwin') {
    throw new Error('当前 ADB 更新器下载的是官方 macOS Platform Tools。');
  }
  const dataDirectory = appDataPath();
  const tempDirectory = fs.mkdtempSync(path.join(dataDirectory, 'adb-update-'));
  const archivePath = path.join(tempDirectory, 'platform-tools.zip');
  const extractedPath = path.join(tempDirectory, 'extracted');
  const targetDirectory = appDataPath('platform-tools');
  const previousDirectory = `${targetDirectory}.previous`;
  try {
    await download(PLATFORM_TOOLS_URL, archivePath);
    const contents = (await run(findBinary('unzip') ?? '/usr/bin/unzip', ['-Z1', archivePath])).split(/\r?\n/);
    if (
      !contents.includes('platform-tools/adb') ||
      contents.some((name) => name.startsWith('/') || name.split('/').includes('..'))
    ) {
      throw new Error('下载的 Platform Tools 压缩包结构无效。');
    }
    fs.mkdirSync(extractedPath);
    await run(findBinary('unzip') ?? '/usr/bin/unzip', ['-q', archivePath, '-d', extractedPath]);
    const downloadedPlatformTools = path.join(extractedPath, 'platform-tools');
    const downloadedAdb = path.join(downloadedPlatformTools, 'adb');
    if (!fs.existsSync(downloadedAdb)) throw new Error('压缩包中没有 adb 可执行文件。');
    fs.chmodSync(downloadedAdb, 0o700);
    const managedScrcpyDirectory = path.join(targetDirectory, 'scrcpy');
    if (fs.existsSync(managedScrcpyDirectory)) {
      fs.cpSync(managedScrcpyDirectory, path.join(downloadedPlatformTools, 'scrcpy'), { recursive: true });
    }

    fs.rmSync(previousDirectory, { recursive: true, force: true });
    if (fs.existsSync(targetDirectory)) fs.renameSync(targetDirectory, previousDirectory);
    try {
      fs.renameSync(downloadedPlatformTools, targetDirectory);
    } catch (error) {
      if (fs.existsSync(previousDirectory)) fs.renameSync(previousDirectory, targetDirectory);
      throw error;
    }
    fs.rmSync(previousDirectory, { recursive: true, force: true });
    return await run(path.join(targetDirectory, 'adb'), ['version']);
  } finally {
    fs.rmSync(tempDirectory, { recursive: true, force: true });
  }
}

function registerIpc(): void {
  ipcMain.handle('diagnostic-log-path', () => diagnosticLogPath());
  ipcMain.handle('diagnostic-log-open', async () => {
    writeDiagnosticLog('diagnostic-log-open');
    const error = await shell.openPath(diagnosticLogPath());
    if (error) throw new Error(error);
  });
  ipcMain.handle('runtime-info', getRuntimeInfo);
  ipcMain.handle('network-detect-scan-cidr', () => detectLanCidr());
  ipcMain.handle('devices-list', listDevices);
  ipcMain.handle('device-alias', async (_event, serial: string, alias: string) => {
    validateSerial(serial);
    if (typeof alias !== 'string' || alias.length > 60) throw new Error('设备别名最长 60 个字符。');
    if (alias.trim()) deviceAliases.set(serial, alias.trim());
    else deviceAliases.delete(serial);
    savePreferences();
  });
  ipcMain.handle('wifi-connect', async (_event, address: string) => {
    const started = Date.now();
    let endpoint = '[invalid endpoint]';
    try {
      const safeAddress = validateAddress(address);
      const adb = adbPath();
      endpoint = maskDiagnosticEndpoint(safeAddress);
      writeDiagnosticLog('wifi-connect-start', { endpoint });
      const connect = async () => {
        const output = await run(adb, ['connect', safeAddress]);
        if (/unable to connect|failed|cannot connect/i.test(output)) throw new Error(output);
        return output;
      };
      let output: string;
      let recoveredAdbServer = false;
      try {
        output = await connect();
      } catch (error) {
        if (!/no route to host/i.test(summarizeDiagnosticError(error))) throw error;
        const recoveryStarted = Date.now();
        writeDiagnosticLog('wifi-connect-adb-recovery-start', { endpoint });
        try {
          await restartAdbServer(adb);
          writeDiagnosticLog('wifi-connect-adb-restarted', { durationMs: Date.now() - recoveryStarted });
          output = await connect();
          recoveredAdbServer = true;
          writeDiagnosticLog('wifi-connect-adb-recovery-complete', {
            endpoint,
            durationMs: Date.now() - recoveryStarted,
          });
        } catch (recoveryError) {
          writeDiagnosticLog('wifi-connect-adb-recovery-error', {
            endpoint,
            durationMs: Date.now() - recoveryStarted,
            error: summarizeDiagnosticError(recoveryError),
          });
          throw recoveryError;
        }
      }
      writeDiagnosticLog('wifi-connect-complete', { endpoint, durationMs: Date.now() - started });
      return recoveredAdbServer ? `已自动重启 ADB 服务并重试。${output}` : output;
    } catch (error) {
      writeDiagnosticLog('wifi-connect-error', {
        endpoint,
        durationMs: Date.now() - started,
        error: summarizeDiagnosticError(error),
      });
      throw error;
    }
  });
  ipcMain.handle('device-disconnect', async (_event, serial: string) => {
    validateSerial(serial);
    if (!serial.includes(':') && !serial.startsWith('[')) {
      throw new Error('USB 设备不能通过“断开 Wi‑Fi”操作断开。');
    }
    await run(adbPath(), ['disconnect', serial]);
  });
  ipcMain.handle('devices-disconnect-all', async () => {
    await run(adbPath(), ['disconnect']);
  });
  ipcMain.handle('device-tcpip', async (_event, serial: string, port: number) => {
    validateSerial(serial);
    const checkedPort = validatePort(port);
    const device = (await listDevices()).find((item) => item.serial === serial);
    if (!device || device.connection !== 'usb') {
      throw new Error('开启 5555 无线调试需要先通过 USB 连接设备。');
    }
    return run(adbPath(), ['-s', serial, 'tcpip', String(checkedPort)], 20_000);
  });
  ipcMain.handle('devices-discover', () => discoverDevices());
  ipcMain.handle('ports-scan', async (_event, cidr: string, mode?: string) => {
    const started = Date.now();
    const scanMode = mode === 'full' ? 'full' : 'common';
    writeDiagnosticLog('port-scan-start', {
      mode: scanMode,
      inputType: cidr.includes('/') ? 'cidr' : 'address-range',
    });
    try {
      const results = await scanPorts(cidr, scanMode);
      writeDiagnosticLog('port-scan-complete', {
        mode: scanMode,
        resultCount: results.length,
        durationMs: Date.now() - started,
      });
      return results;
    } catch (error) {
      writeDiagnosticLog('port-scan-error', {
        mode: scanMode,
        durationMs: Date.now() - started,
        error: summarizeDiagnosticError(error),
      });
      throw error;
    }
  });
  ipcMain.handle('scrcpy-start', async (_event, serial: string, settings: ScrcpySettings) => {
    await assertConnected(serial);
    return startScrcpy(serial, settings);
  });
  ipcMain.handle('scrcpy-settings-apply', (_event, settings: ScrcpySettings) => applyScrcpySettings(settings));
  ipcMain.handle('scrcpy-stop', (_event, serial: string) => stopScrcpy(serial));
  ipcMain.handle('adb-update', installAdbUpdate);
  ipcMain.handle('scrcpy-update', installScrcpyUpdate);
  ipcMain.handle('app-update-check', async () => {
    if (!app.isPackaged) throw new Error('应用更新检查仅在打包后的应用中可用。');
    await autoUpdater.checkForUpdates();
  });
  ipcMain.handle('app-update-install', async () => {
    if (!app.isPackaged) throw new Error('应用更新仅在打包后的应用中可用。');
    if (appUpdateDownloaded) {
      autoUpdater.quitAndInstall();
    } else {
      await autoUpdater.downloadUpdate();
    }
  });
  ipcMain.handle('record-directory', async () => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      title: '选择录制保存目录',
      properties: ['openDirectory', 'createDirectory'],
    });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  ipcMain.handle('open-external', async (_event, url: string) => {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || !['github.com', 'developer.android.com'].includes(parsed.hostname)) {
      throw new Error('只允许打开官方 HTTPS 文档或下载页。');
    }
    await shell.openExternal(parsed.toString());
  });
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 900,
    minHeight: 620,
    backgroundColor: '#0b0d10',
    title: 'ScrcpyX',
    webPreferences: {
      preload: path.join(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow.removeMenu();
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  writeDiagnosticLog('app-start', { version: app.getVersion(), platform: process.platform });
  loadPreferences();
  registerIpc();
  setupAppUpdater();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  for (const child of scrcpyProcesses.values()) child.kill();
  scrcpyProcesses.clear();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
