import { session } from 'electron';
import { execFile } from 'node:child_process';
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

  return (
    pick('HTTPSEnable', 'HTTPSProxy', 'HTTPSPort', 'http') ??
    pick('HTTPEnable', 'HTTPProxy', 'HTTPPort', 'http') ??
    pick('SOCKSEnable', 'SOCKSProxy', 'SOCKSPort', 'socks5') ?? {
      detected: false,
      bypass,
    }
  );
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
}): Omit<SystemProxyDetection, 'tunActive' | 'tunInterfaces'> {
  const bypass = normalizeBypassList(values.proxyOverride ?? '');
  if (!/0x1\b|^1$/iu.test(values.proxyEnable.trim())) {
    return { detected: false, bypass };
  }
  const rawServer = values.proxyServer.trim();
  if (!rawServer) return { detected: false, bypass };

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

  if (!chosen) return { detected: false, bypass };
  const stripped = chosen.replace(/^[a-z0-9+.-]+:\/\//iu, '');
  if (/^socks/iu.test(chosen)) protocol = 'socks5';
  const lastColon = stripped.lastIndexOf(':');
  if (lastColon <= 0) return { detected: false, bypass };
  const host = stripped.slice(0, lastColon).trim();
  const port = normalizeProxyPort(stripped.slice(lastColon + 1));
  if (!host || !port) return { detected: false, bypass };
  return {
    detected: true,
    protocol,
    host,
    port,
    proxyUrl: `${protocol}://${host}:${port}`,
    bypass,
  };
}

export function parseWindowsTunInterfaces(netshStdout: string): { tunActive: boolean; tunInterfaces: string[] } {
  const found: string[] = [];
  for (const rawLine of netshStdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!/\bconnected\b/iu.test(line)) continue;
    if (/\b(wintun|sing-box|mihomo|clash|tun|tap|tailscale|wireguard)\b/iu.test(line)) {
      const cols = line.split(/\s{2,}/u);
      const name = cols.at(-1)?.trim();
      if (name && !found.includes(name)) found.push(name);
    }
  }
  return { tunActive: found.length > 0, tunInterfaces: found };
}

export async function detectSystemProxy(
  platform: NodeJS.Platform = process.platform,
  exec: ExecCommand = defaultExec,
): Promise<SystemProxyDetection> {
  if (platform === 'darwin') {
    const [scutilOut, routeOut, nwiOut] = await Promise.all([
      exec('/usr/sbin/scutil', ['--proxy']),
      exec('/sbin/route', ['-n', 'get', 'default']),
      exec('/usr/sbin/scutil', ['--nwi']),
    ]);
    const base = parseMacOsScutilProxy(scutilOut);
    const tun = parseMacOsTunState(routeOut, nwiOut);
    return { ...base, ...tun };
  }
  if (platform === 'win32') {
    const queryReg = async (name: string): Promise<string> => {
      const stdout = await exec('reg.exe', [
        'query',
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
        '/v',
        name,
      ]);
      const line = stdout.split(/\r?\n/u).find(row => row.trim().startsWith(name));
      return line ? line.trim().split(/\s+/u).slice(2).join(' ').trim() : '';
    };
    const [proxyEnable, proxyServer, proxyOverride, netshOut] = await Promise.all([
      queryReg('ProxyEnable'),
      queryReg('ProxyServer'),
      queryReg('ProxyOverride'),
      exec('netsh.exe', ['interface', 'ipv4', 'show', 'interfaces']),
    ]);
    const base = parseWindowsRegistryProxy({ proxyEnable, proxyServer, proxyOverride });
    const tun = parseWindowsTunInterfaces(netshOut);
    return { ...base, ...tun };
  }
  const envUrl =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy ||
    '';
  const bypass = normalizeBypassList(process.env.NO_PROXY || process.env.no_proxy || '');
  if (envUrl.trim()) {
    try {
      const parsed = new URL(envUrl.includes('://') ? envUrl : `http://${envUrl}`);
      const protocol: NetworkProxyProtocol = parsed.protocol.startsWith('socks') ? 'socks5' : 'http';
      const port = normalizeProxyPort(parsed.port);
      if (parsed.hostname && port) {
        return {
          detected: true,
          protocol,
          host: parsed.hostname,
          port,
          proxyUrl: `${protocol}://${parsed.hostname}:${port}`,
          bypass,
          tunActive: false,
          tunInterfaces: [],
        };
      }
    } catch {
      // Ignore malformed ambient variable.
    }
  }
  return { detected: false, bypass, tunActive: false, tunInterfaces: [] };
}

/**
 * Build an Electron `ProxyConfig` from a resolved proxy endpoint and bypass rules.
 */
export function toElectronProxyConfig(
  endpoint: { protocol: NetworkProxyProtocol; host: string; port: number } | null,
  extraBypass: readonly string[] = [],
): Electron.ProxyConfig {
  if (!endpoint) {
    return { mode: 'direct' };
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
