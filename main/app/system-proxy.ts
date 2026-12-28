import { session } from 'electron';
import { execFile } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import {
  BUILTIN_PROXY_BYPASS_RULES,
  normalizeBypassList,
  normalizeProxyPort,
  type NetworkProxyProtocol,
  type SystemProxyDetection,
} from '../../contracts/network-proxy-settings';

export type ExecCommand = (file: string, args: string[]) => Promise<string>;

const defaultExec: ExecCommand = (file, args) =>
  new Promise(resolve => {
    execFile(file, args, { windowsHide: true, timeout: 2500 }, (error, stdout) => {
      if (error) {
        resolve('');
        return;
      }
      resolve(String(stdout ?? ''));
    });
  });

/**
 * Parse macOS `scutil --proxy` output into protocol, host, port, and bypass list.
 */
export function parseMacOsScutilProxy(stdout: string): Omit<SystemProxyDetection, 'tunActive' | 'tunInterfaces'> {
  const fields: Record<string, string> = {};
  const bypass: string[] = [];
  let inExceptions = false;

  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (inExceptions) {
      if (line === '}') {
        inExceptions = false;
        continue;
      }
      const sep = line.indexOf(':');
      if (sep >= 0) {
        const entry = line.slice(sep + 1).trim();
        if (entry && !bypass.includes(entry)) bypass.push(entry);
      }
      continue;
    }
    if (line.startsWith('ExceptionsList') && line.endsWith('{')) {
      inExceptions = true;
      continue;
    }
    const sep = line.indexOf(':');
    if (sep >= 0) {
      const key = line.slice(0, sep).trim();
      const val = line.slice(sep + 1).trim();
      fields[key] = val;
    }
  }

  const pick = (enableKey: string, hostKey: string, portKey: string, protocol: NetworkProxyProtocol) => {
    if (fields[enableKey] !== '1') return null;
    const host = (fields[hostKey] ?? '').trim();
    const port = normalizeProxyPort(fields[portKey]);
    if (!host || !port) return null;
    const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    return {
      detected: true as const,
      protocol,
      host,
      port,
      proxyUrl: `${protocol}://${formattedHost}:${port}`,
      bypass,
    };
  };

  const pacEnabled = fields.ProxyAutoConfigEnable === '1' || fields.ProxyAutoDiscoveryEnable === '1';
  return { ...(
    pick('HTTPSEnable', 'HTTPSProxy', 'HTTPSPort', 'http') ??
    pick('HTTPEnable', 'HTTPProxy', 'HTTPPort', 'http') ??
    pick('SOCKSEnable', 'SOCKSProxy', 'SOCKSPort', 'socks5') ?? {
      detected: false,
      bypass,
    }
  ), ...(pacEnabled ? { pacEnabled } : {}) };
}

/**
 * Detect whether macOS routes IPv4 default traffic through a TUN/PPP interface.
 * Idle `utun*` interfaces exist on every macOS system for system control channels,
 * so only an active default route or IPv4 primary `utun`/`ppp`/`tun` interface counts.
 */
export function parseMacOsTunState(routeStdout: string, nwiStdout: string): { tunActive: boolean; tunInterfaces: string[] } {
  const found = new Set<string>();
  for (const rawLine of routeStdout.split(/\r?\n/u)) {
    const match = /^interface:\s*((?:utun|tun|tap|ppp)\d+)\b/iu.exec(rawLine.trim());
    if (match?.[1]) found.add(match[1]);
  }
  let inIpv4Section = false;
  for (const rawLine of nwiStdout.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('IPv4 network interface information')) {
      inIpv4Section = true;
      continue;
    }
    if (trimmed.startsWith('IPv6 network interface information')) {
      inIpv4Section = false;
      continue;
    }
    if (inIpv4Section) {
      const match = /^((?:utun|tun|tap|ppp)\d+)\s*:/iu.exec(trimmed);
      if (match?.[1]) found.add(match[1]);
    }
  }
  const tunInterfaces = [...found];
  return { tunActive: tunInterfaces.length > 0, tunInterfaces };
}

/**
 * Parse Windows `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings` values.
 */
export function parseWindowsRegistryProxy(values: {
  proxyEnable: string;
  proxyServer: string;
  proxyOverride?: string;
  autoConfigUrl?: string;
}): Omit<SystemProxyDetection, 'tunActive' | 'tunInterfaces'> {
  const bypass = normalizeBypassList(values.proxyOverride ?? '');
  const rawPac = (values.autoConfigUrl ?? '').trim();
  const pacEnabled = rawPac.length > 0 && /^(?:https?|file):\/\//iu.test(rawPac);
  const pacFlag = pacEnabled ? { pacEnabled: true } : {};
  if (!/0x1\b|^1$/iu.test(values.proxyEnable.trim())) {
    return { detected: false, ...pacFlag, bypass };
  }
  const rawServer = values.proxyServer.trim();
  if (!rawServer) return { detected: false, ...pacFlag, bypass };

  let chosen = '';
  let protocol: NetworkProxyProtocol = 'http';
  if (rawServer.includes('=')) {
    const map: Record<string, string> = {};
    for (const part of rawServer.split(';')) {
      const eq = part.indexOf('=');
      if (eq > 0) {
        map[part.slice(0, eq).trim().toLowerCase()] = part.slice(eq + 1).trim();
      }
    }
    if (map.https) {
      chosen = map.https;
      protocol = 'http';
    } else if (map.http) {
      chosen = map.http;
      protocol = 'http';
    } else if (map.socks || map.socks5) {
      chosen = (map.socks5 ?? map.socks)!;
      protocol = 'socks5';
    }
  } else {
    chosen = rawServer;
  }

  if (!chosen) return { detected: false, ...pacFlag, bypass };
  const stripped = chosen.replace(/^[a-z0-9+.-]+:\/\//iu, '');
  if (/^socks/iu.test(chosen)) protocol = 'socks5';
  const lastColon = stripped.lastIndexOf(':');
  if (lastColon <= 0) return { detected: false, ...pacFlag, bypass };
  const host = stripped.slice(0, lastColon).trim();
  const port = normalizeProxyPort(stripped.slice(lastColon + 1));
  if (!host || !port) return { detected: false, ...pacFlag, bypass };
  return {
    detected: true,
    protocol,
    host,
    port,
    proxyUrl: `${protocol}://${host}:${port}`,
    ...pacFlag,
    bypass,
  };
}

const WINDOWS_TUN_NAME_RE =
  /(?:wintun|sing-?box|mihomo|clash|v2ray|nekoray|nekobox|hiddify|tailscale|wireguard|openvpn)|(?:^|[^a-z0-9])(?:u?tun|tap)\d*(?:$|[^a-z0-9])|(?:^|[_-])(?:u?tun|tap)\d*(?:$|[_-])/iu;

const WINDOWS_NETSH_CONNECTED_RE =
  /(?:\bconnected\b|已连接|已連線|接続済み|연결됨|\bverbunden\b|\bconnect[eé]\b|\bconectado\b|подключен)/iu;

const WINDOWS_NETSH_DISCONNECTED_RE =
  /(?:\bdisconnected\b|已断开|已中斷|切断|연결\s*끊김|\bgetrennt\b|\bd[eé]connect[eé]\b|\bdesconectado\b|отключен)/iu;

export function isWindowsTunInterfaceName(name: string): boolean {
  return WINDOWS_TUN_NAME_RE.test(name.trim());
}

function isFakeIpBenchmarkIpv4(address: string): boolean {
  return /^198\.1[89]\.\d{1,3}\.\d{1,3}$/u.test(address.trim());
}

/**
 * Locale- and codepage-independent TUN adapter detection from active OS network
 * interfaces. `os.networkInterfaces()` only returns UP interfaces with assigned
 * addresses, avoiding `netsh.exe` localized state words and GBK/CP936 decoding issues.
 */
export function parseNodeNetworkTunInterfaces(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>,
): { tunActive: boolean; tunInterfaces: string[] } {
  const found: string[] = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    if (!entries || entries.length === 0) continue;
    const activeIpv4 = entries.filter(
      entry => !entry.internal && (entry.family === 'IPv4' || (entry.family as unknown) === 4),
    );
    if (activeIpv4.length === 0) continue;
    if (isWindowsTunInterfaceName(name) || activeIpv4.some(entry => isFakeIpBenchmarkIpv4(entry.address))) {
      if (!found.includes(name)) found.push(name);
    }
  }
  return { tunActive: found.length > 0, tunInterfaces: found };
}

export function parseWindowsTunInterfaces(netshStdout: string): { tunActive: boolean; tunInterfaces: string[] } {
  const found: string[] = [];
  for (const rawLine of netshStdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || WINDOWS_NETSH_DISCONNECTED_RE.test(line)) continue;
    if (!WINDOWS_NETSH_CONNECTED_RE.test(line)) continue;
    const cols = line.split(/\s{2,}/u);
    const name = cols.at(-1)?.trim();
    if (name && isWindowsTunInterfaceName(name) && !found.includes(name)) {
      found.push(name);
    }
  }
  return { tunActive: found.length > 0, tunInterfaces: found };
}

export function isLoopbackProxyHost(host: string): boolean {
  const clean = host.trim().replace(/^\[|\]$/gu, '').toLowerCase();
  return clean === '127.0.0.1' || clean === 'localhost' || clean === '::1';
}

export function probeLoopbackProxyPort(
  host: string,
  port: number,
  timeoutMs = 250,
): Promise<boolean> {
  const clean = host.trim().replace(/^\[|\]$/gu, '');
  const connectHost = clean.toLowerCase() === 'localhost' ? '127.0.0.1' : clean;
  return new Promise(resolve => {
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    const socket = net.createConnection({ host: connectHost, port });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function parseAmbientEnvProxy(
  env: NodeJS.ProcessEnv,
): Omit<SystemProxyDetection, 'tunActive' | 'tunInterfaces'> {
  const envUrl =
    env.HTTPS_PROXY ||
    env.https_proxy ||
    env.HTTP_PROXY ||
    env.http_proxy ||
    env.ALL_PROXY ||
    env.all_proxy ||
    '';
  const bypass = normalizeBypassList(env.NO_PROXY || env.no_proxy || '');
  if (envUrl.trim()) {
    try {
      const parsed = new URL(envUrl.includes('://') ? envUrl : `http://${envUrl}`);
      const protocol: NetworkProxyProtocol = parsed.protocol.startsWith('socks') ? 'socks5' : 'http';
      const port = normalizeProxyPort(parsed.port);
      if (parsed.hostname && port) {
        const formattedHost =
          parsed.hostname.includes(':') && !parsed.hostname.startsWith('[')
            ? `[${parsed.hostname}]`
            : parsed.hostname;
        return {
          detected: true,
          protocol,
          host: parsed.hostname,
          port,
          proxyUrl: `${protocol}://${formattedHost}:${port}`,
          bypass,
        };
      }
    } catch {
      // Ignore malformed ambient variable.
    }
  }
  return { detected: false, bypass };
}

export interface DetectSystemProxyOptions {
  env?: NodeJS.ProcessEnv;
  probeLoopback?: (host: string, port: number) => Promise<boolean>;
  networkInterfaces?: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;
}

export async function detectSystemProxy(
  platform: NodeJS.Platform = process.platform,
  exec: ExecCommand = defaultExec,
  options: DetectSystemProxyOptions = {},
): Promise<SystemProxyDetection> {
  const env = options.env ?? process.env;
  const probe =
    options.probeLoopback ??
    (exec === defaultExec ? probeLoopbackProxyPort : async () => true);

  const verifyAlive = async (
    candidate: Omit<SystemProxyDetection, 'tunActive' | 'tunInterfaces'>,
  ): Promise<Omit<SystemProxyDetection, 'tunActive' | 'tunInterfaces'>> => {
    if (
      candidate.detected &&
      candidate.host &&
      candidate.port &&
      isLoopbackProxyHost(candidate.host)
    ) {
      const alive = await probe(candidate.host, candidate.port);
      if (!alive) {
        return { detected: false, bypass: candidate.bypass, pacEnabled: candidate.pacEnabled, unreachableProxyUrl: candidate.proxyUrl };
      }
    }
    return candidate;
  };

  let osBase: Omit<SystemProxyDetection, 'tunActive' | 'tunInterfaces'> = {
    detected: false,
    bypass: [],
  };
  let tun: { tunActive: boolean; tunInterfaces: string[] } = {
    tunActive: false,
    tunInterfaces: [],
  };

  if (platform === 'darwin') {
    const [scutilOut, routeOut, nwiOut] = await Promise.all([
      exec('/usr/sbin/scutil', ['--proxy']),
      exec('/sbin/route', ['-n', 'get', 'default']),
      exec('/usr/sbin/scutil', ['--nwi']),
    ]);
    osBase = await verifyAlive(parseMacOsScutilProxy(scutilOut));
    tun = parseMacOsTunState(routeOut, nwiOut);
  } else if (platform === 'win32') {
    const queryReg = async (name: string): Promise<string> => {
      const stdout = await exec('reg.exe', [
        'query',
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
        '/v',
        name,
      ]);
      const lowerName = name.toLowerCase();
      const line = stdout.split(/\r?\n/u).find(row => row.trim().toLowerCase().startsWith(lowerName));
      if (!line) return '';
      const matched = /^\s*\S+\s+REG_\w+\s+(.*)$/iu.exec(line);
      return matched ? matched[1]!.trim() : line.trim().split(/\s+/u).slice(2).join(' ').trim();
    };
    const [proxyEnable, proxyServer, proxyOverride, autoConfigUrl, netshOut] = await Promise.all([
      queryReg('ProxyEnable'),
      queryReg('ProxyServer'),
      queryReg('ProxyOverride'),
      queryReg('AutoConfigURL'),
      exec('netsh.exe', ['interface', 'ipv4', 'show', 'interfaces']),
    ]);
    osBase = await verifyAlive(parseWindowsRegistryProxy({ proxyEnable, proxyServer, proxyOverride, autoConfigUrl }));
    const fromNetsh = parseWindowsTunInterfaces(netshOut);
    const ifaceSnapshot = options.networkInterfaces
      ? options.networkInterfaces()
      : exec === defaultExec
        ? os.networkInterfaces()
        : {};
    const fromNode = parseNodeNetworkTunInterfaces(ifaceSnapshot);
    const mergedTun = [...fromNode.tunInterfaces];
    for (const name of fromNetsh.tunInterfaces) {
      if (!mergedTun.includes(name)) mergedTun.push(name);
    }
    tun = { tunActive: mergedTun.length > 0, tunInterfaces: mergedTun };
  }

  if (osBase.detected) {
    return { ...osBase, ...tun };
  }

  // Fall back to ambient HTTPS_PROXY / HTTP_PROXY / ALL_PROXY when no OS system
  // proxy is active so existing environment-variable workflows keep working.
  const envBase = await verifyAlive(parseAmbientEnvProxy(env));
  const mergedBypass = normalizeBypassList([...osBase.bypass, ...envBase.bypass]);
  if (envBase.detected) {
    return { ...envBase, pacEnabled: osBase.pacEnabled, bypass: mergedBypass, ...tun };
  }
  return { ...osBase, ...envBase, pacEnabled: osBase.pacEnabled, unreachableProxyUrl: osBase.unreachableProxyUrl ?? envBase.unreachableProxyUrl, bypass: mergedBypass, ...tun };
}

/**
 * Build an Electron `ProxyConfig` from a resolved proxy endpoint and bypass rules.
 * When `endpoint` is null, `fallbackMode` controls whether Chromium stays on native
 * system/PAC resolution (`'system'`) or forces direct connections (`'direct'`).
 */
export function toElectronProxyConfig(
  endpoint: { protocol: NetworkProxyProtocol; host: string; port: number } | null,
  extraBypass: readonly string[] = [],
  fallbackMode: 'direct' | 'system' = 'direct',
): Electron.ProxyConfig {
  if (!endpoint) {
    return { mode: fallbackMode };
  }
  const formattedHost =
    endpoint.host.includes(':') && !endpoint.host.startsWith('[') ? `[${endpoint.host}]` : endpoint.host;
  const proxyRules =
    endpoint.protocol === 'socks5'
      ? `socks5://${formattedHost}:${endpoint.port}`
      : `http=${formattedHost}:${endpoint.port};https=${formattedHost}:${endpoint.port}`;
  const bypassTokens = ['<-loopback>'];
  for (const rule of [...BUILTIN_PROXY_BYPASS_RULES, ...extraBypass]) {
    const trimmed = rule.trim();
    if (!trimmed || trimmed.toLowerCase() === '<local>') {
      if (trimmed.toLowerCase() === '<local>' && !bypassTokens.includes('<local>')) {
        bypassTokens.push('<local>');
      }
      continue;
    }
    if (!bypassTokens.includes(trimmed)) bypassTokens.push(trimmed);
  }
  return {
    mode: 'fixed_servers',
    proxyRules,
    proxyBypassRules: bypassTokens.join(','),
  };
}

/**
 * Startup fallback used before the runtime settings store finishes loading.
 */
export async function configureSystemProxy(
  platform: NodeJS.Platform,
  log: (line: string) => void,
): Promise<{ applied: boolean; proxy?: string }> {
  try {
    const detected = await detectSystemProxy(platform);
    if (!detected.detected || !detected.protocol || !detected.host || !detected.port) {
      return { applied: false };
    }
    const config = toElectronProxyConfig(
      { protocol: detected.protocol, host: detected.host, port: detected.port },
      detected.bypass,
    );
    await session.defaultSession.setProxy(config);
    log(`system-proxy applied (${config.proxyRules})`);
    return { applied: true, proxy: config.proxyRules };
  } catch (error) {
    log(`system-proxy apply failed: ${error instanceof Error ? error.message : String(error)}`);
    return { applied: false };
  }
}
