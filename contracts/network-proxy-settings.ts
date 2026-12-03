export const NETWORK_PROXY_CHANNELS = [
  'settings:network-proxy:get',
  'settings:network-proxy:set',
  'settings:network-proxy:detect-system',
  'settings:network-proxy:scan-local',
  'settings:network-proxy:test',
] as const;

export const NETWORK_PROXY_MODES = ['system', 'manual', 'direct'] as const;
export type NetworkProxyMode = (typeof NETWORK_PROXY_MODES)[number];

export const NETWORK_PROXY_PROTOCOLS = ['http', 'socks5'] as const;
export type NetworkProxyProtocol = (typeof NETWORK_PROXY_PROTOCOLS)[number];

/** Built-in loopback and private-network exclusions that always stay direct. */
export const BUILTIN_PROXY_BYPASS_RULES = [
  '127.0.0.1',
  'localhost',
  '::1',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '*.local',
] as const;

/** Overseas built-in model sources that default to using the configured proxy. */
export const OVERSEAS_MODEL_SOURCES = [
  'subscription',
  'codex',
  'antigravity',
  'cursor',
  'kiro',
] as const;

/** Dual-site built-in model sources that default to direct unless bound to an international site. */
export const DUAL_SITE_MODEL_SOURCES = [
  'workbuddy',
  'bailian',
  'minimax',
  'zhipu',
  'kimi',
] as const;

/** Domestic built-in model sources that default to direct connections. */
export const DOMESTIC_MODEL_SOURCES = [
  'qoder',
  'qwenwork',
  'trae',
  'ark',
] as const;

export const ALL_BUILTIN_MODEL_SOURCES = [
  ...OVERSEAS_MODEL_SOURCES,
  ...DUAL_SITE_MODEL_SOURCES,
  ...DOMESTIC_MODEL_SOURCES,
] as const;

export type BuiltinProxyModelSource = (typeof ALL_BUILTIN_MODEL_SOURCES)[number];

/** Common local proxy client ports probed on loopback when scanning this computer. */
export const COMMON_LOCAL_PROXY_PORTS = [
  7890,
  7897,
  7891,
  10808,
  10809,
  1080,
  6152,
  6153,
  1087,
  1082,
  2080,
  8889,
] as const;

export interface NetworkProxyConfig {
  mode: NetworkProxyMode;
  failClosed: boolean;
  protocol: NetworkProxyProtocol;
  host: string;
  port: number | null;
  authEnabled: boolean;
  username: string;
  hasPassword: boolean;
  bypass: string[];
  sourceOverrides: Record<string, boolean>;
  browserAndSearch: boolean;
  channels: boolean;
  terminal: boolean;
}

export const UNSUPPORTED_OVERSEAS_REGIONS = ['CN', 'HK', 'MO', 'RU', 'BY', 'KP', 'IR', 'SY', 'CU'] as const;

export function isSupportedOverseasRegion(country?: string): boolean {
  const code = country?.trim().toUpperCase();
  return Boolean(code && !(UNSUPPORTED_OVERSEAS_REGIONS as readonly string[]).includes(code));
}

export interface NetworkProxyUpdatePatch {
  focusSource?: string;
  mode?: NetworkProxyMode;
  failClosed?: boolean;
  allowDirectOnce?: boolean;
  protocol?: NetworkProxyProtocol;
  host?: string;
  port?: number | null;
  authEnabled?: boolean;
  username?: string;
  password?: string;
  clearPassword?: boolean;
  bypass?: string[];
  sourceOverrides?: Record<string, boolean | null>;
  browserAndSearch?: boolean;
  channels?: boolean;
  terminal?: boolean;
}

export interface SystemProxyDetection {
  detected: boolean;
  pacEnabled?: boolean;
  unreachableProxyUrl?: string;
  protocol?: NetworkProxyProtocol;
  host?: string;
  port?: number;
  proxyUrl?: string;
  bypass: string[];
  tunActive: boolean;
  tunInterfaces: string[];
}

export interface LocalProxyCandidate {
  protocol: NetworkProxyProtocol;
  host: string;
  port: number;
  latencyMs: number;
}

export type DomainCheckStatus =
  | 'ok'
  | 'unsupported_region'
  | 'cross_region'
  | 'timeout'
  | 'blocked'
  | 'unreachable';

export interface ProxyDomainCheck {
  source: 'subscription' | 'antigravity';
  domain: string;
  kind: 'auth';
  status: DomainCheckStatus;
  exitCountry?: string;
  baselineCountry?: string;
  httpStatus?: number;
  latencyMs?: number;
  error?: string;
}

export interface ProxySourceReachability {
  source: string;
  domain?: string;
  ok: boolean;
  latencyMs?: number;
  status?: number;
  timedOut?: boolean;
  error?: string;
}

export interface NetworkProxyTestResult {
  ok: boolean;
  focusSource?: string;
  effectiveProxyUrl: string | null;
  latencyMs?: number;
  exitIp?: string;
  exitCountry?: string;
  regionSupported?: boolean;
  claudeTraceMatch?: boolean;
  claudeExitCountry?: string;
  domainChecks?: ProxyDomainCheck[];
  guardChecks?: { failClosed: boolean; remoteDns: boolean };
  error?: string;
  sources: ProxySourceReachability[];
}

export type NetworkProxyBlockReason = 'manual_endpoint_invalid' | 'manual_proxy_unreachable' | 'system_proxy_unreachable' | 'proxy_disconnected';

export interface NetworkProxyProtectionStatus {
  failClosed: boolean;
  armed: boolean;
  blocked: boolean;
  reason?: NetworkProxyBlockReason;
  unreachableProxyUrl?: string;
}

export interface NetworkProxySnapshot {
  protection: NetworkProxyProtectionStatus;
  ok: true;
  config: NetworkProxyConfig;
  system: SystemProxyDetection;
  connectedSources: Record<string, boolean>;
  internationalSources: string[];
}

export const DEFAULT_NETWORK_PROXY_CONFIG: NetworkProxyConfig = {
  mode: 'system',
  failClosed: true,
  protocol: 'http',
  host: '127.0.0.1',
  port: null,
  authEnabled: false,
  username: '',
  hasPassword: false,
  bypass: [],
  sourceOverrides: {},
  browserAndSearch: true,
  channels: true,
  terminal: false,
};

const OVERSEAS_SET = new Set<string>(OVERSEAS_MODEL_SOURCES);
const DUAL_SITE_SET = new Set<string>(DUAL_SITE_MODEL_SOURCES);
const DOMESTIC_SET = new Set<string>(DOMESTIC_MODEL_SOURCES);
const KNOWN_SOURCE_SET = new Set<string>(ALL_BUILTIN_MODEL_SOURCES);

const DOMESTIC_ENDPOINT_SUFFIXES = [
  'deepseek.com',
  'moonshot.cn',
  'aliyuncs.com',
  'aliyun.com',
  'qwen.ai',
  'tongyi.com',
  'volces.com',
  'volcengine.com',
  'bigmodel.cn',
  'zhipuai.cn',
  'minimaxi.com',
  'baidubce.com',
  'baidu.com',
  'xfyun.cn',
  'xf-yun.com',
  'hunyuan.cloud.tencent.com',
  'myqcloud.com',
  'tencentcloudapi.com',
  'tencent.com',
  'qoder.com',
  'siliconflow.cn',
  'siliconflow.com',
  'stepfun.com',
  'baichuan-ai.com',
  'lingyiwanwu.com',
  'infini-ai.com',
  'sensenova.cn',
  'modelscope.cn',
  'gitee.com',
];

export function isNetworkProxyMode(value: unknown): value is NetworkProxyMode {
  return typeof value === 'string' && (NETWORK_PROXY_MODES as readonly string[]).includes(value);
}

export function isNetworkProxyProtocol(value: unknown): value is NetworkProxyProtocol {
  return typeof value === 'string' && (NETWORK_PROXY_PROTOCOLS as readonly string[]).includes(value);
}

export function normalizeProxyPort(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535) {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.trim());
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) return parsed;
  }
  return null;
}

export function normalizeBypassList(value: unknown): string[] {
  const tokens: string[] = [];
  const pushLine = (raw: string): void => {
    for (const part of raw.split(/[\r\n,;]+/u)) {
      const trimmed = part.trim();
      if (trimmed && !tokens.includes(trimmed)) tokens.push(trimmed);
    }
  };
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string') pushLine(item);
    }
  } else if (typeof value === 'string') {
    pushLine(value);
  }
  return tokens;
}

export function normalizeNetworkProxyConfig(raw: unknown): NetworkProxyConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_NETWORK_PROXY_CONFIG, bypass: [], sourceOverrides: {} };
  }
  const obj = raw as Record<string, unknown>;
  const mode = isNetworkProxyMode(obj.mode) ? obj.mode : DEFAULT_NETWORK_PROXY_CONFIG.mode;
  const protocolRaw = typeof obj.protocol === 'string' ? obj.protocol.trim().toLowerCase() : '';
  const protocol: NetworkProxyProtocol =
    protocolRaw === 'socks5' || protocolRaw === 'socks5h' || protocolRaw === 'socks'
      ? 'socks5'
      : 'http';
  const host =
    typeof obj.host === 'string' && obj.host.trim()
      ? obj.host.trim()
      : DEFAULT_NETWORK_PROXY_CONFIG.host;
  const port = normalizeProxyPort(obj.port);
  const authEnabled = obj.authEnabled === true;
  const username = typeof obj.username === 'string' ? obj.username.trim() : '';
  const hasPassword = obj.hasPassword === true;
  const bypass = normalizeBypassList(obj.bypass);
  const sourceOverrides: Record<string, boolean> = {};
  if (obj.sourceOverrides && typeof obj.sourceOverrides === 'object' && !Array.isArray(obj.sourceOverrides)) {
    for (const [key, flag] of Object.entries(obj.sourceOverrides as Record<string, unknown>)) {
      const normalized = key.trim().toLowerCase();
      if (KNOWN_SOURCE_SET.has(normalized) && typeof flag === 'boolean') {
        sourceOverrides[normalized] = flag;
      }
    }
  }
  return {
    mode,
    failClosed: typeof obj.failClosed === 'boolean' ? obj.failClosed : true,
    protocol,
    host,
    port,
    authEnabled,
    username,
    hasPassword,
    bypass,
    sourceOverrides,
    browserAndSearch: typeof obj.browserAndSearch === 'boolean' ? obj.browserAndSearch : true,
    channels: typeof obj.channels === 'boolean' ? obj.channels : true,
    terminal: typeof obj.terminal === 'boolean' ? obj.terminal : false,
  };
}

function toSourceSet(internationalSources: ReadonlySet<string> | readonly string[]): ReadonlySet<string> {
  return internationalSources instanceof Set ? internationalSources : new Set(internationalSources);
}

/** Recommended proxy default for a built-in model source. */
export function defaultUseProxyForSource(
  source: string,
  internationalSources: ReadonlySet<string> | readonly string[] = [],
): boolean {
  const normalized = source.trim().toLowerCase();
  if (OVERSEAS_SET.has(normalized)) return true;
  if (DUAL_SITE_SET.has(normalized)) return toSourceSet(internationalSources).has(normalized);
  if (DOMESTIC_SET.has(normalized)) return false;
  return false;
}

/** Effective proxy state for a built-in model source considering explicit overrides and mode. */
export function effectiveUseProxyForSource(
  config: NetworkProxyConfig,
  source: string,
  internationalSources: ReadonlySet<string> | readonly string[] = [],
): boolean {
  if (config.mode === 'direct') return false;
  const normalized = source.trim().toLowerCase();
  if (Object.hasOwn(config.sourceOverrides, normalized)) {
    return config.sourceOverrides[normalized] === true;
  }
  return defaultUseProxyForSource(normalized, internationalSources);
}

function isPrivateOrLocalIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  const octets = parts.map(part => (/^\d+$/u.test(part) ? Number(part) : -1));
  if (octets.some(n => n < 0 || n > 255)) return false;
  const [a, b] = octets as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254)
  );
}

/** Smart default for a custom BYO model endpoint URL. */
export function defaultUseProxyForCustomEndpoint(baseUrl?: string | null): boolean {
  const trimmed = (baseUrl ?? '').trim();
  if (!trimmed) return true;
  let parsed: URL;
  try {
    parsed = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
  } catch {
    return true;
  }
  const host = parsed.hostname.replace(/^\[|\]$/gu, '').toLowerCase();
  if (!host) return true;
  if (
    host === 'localhost' ||
    host === '::1' ||
    !host.includes('.') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.lan') ||
    host.endsWith('.corp') ||
    host.endsWith('.home') ||
    isPrivateOrLocalIpv4(host) ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('fe80:')
  ) {
    return false;
  }
  if (
    host.includes('dashscope-intl.aliyuncs.com') ||
    host.includes('-intl.aliyuncs.com') ||
    host.endsWith('.moonshot.ai') ||
    host === 'moonshot.ai' ||
    host.endsWith('.minimax.io') ||
    host === 'minimax.io' ||
    host.endsWith('.z.ai') ||
    host === 'z.ai'
  ) {
    return true;
  }
  if (host.endsWith('.cn')) return false;
  for (const suffix of DOMESTIC_ENDPOINT_SUFFIXES) {
    if (host === suffix || host.endsWith(`.${suffix}`)) return false;
  }
  return true;
}

export interface ParsedProxyEndpoint {
  protocol?: NetworkProxyProtocol;
  host: string;
  port: number | null;
  username?: string;
  password?: string;
}

/**
 * Parse a user-entered `host:port` or full proxy URL (`http://127.0.0.1:7890`,
 * `socks5://127.0.0.1:10808`, `[::1]:7890`) into structured fields.
 */
export function parsePastedProxyInput(raw: string): ParsedProxyEndpoint | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const scheme = url.protocol.replace(/:$/u, '').toLowerCase();
      const protocol: NetworkProxyProtocol | undefined =
        scheme === 'socks5' || scheme === 'socks5h' || scheme === 'socks'
          ? 'socks5'
          : scheme === 'http' || scheme === 'https'
            ? 'http'
            : undefined;
      if (!url.hostname) return null;
      const port = url.port ? normalizeProxyPort(url.port) : null;
      const username = url.username ? decodeURIComponent(url.username) : undefined;
      const password = url.password ? decodeURIComponent(url.password) : undefined;
      return {
        ...(protocol ? { protocol } : {}),
        host: url.hostname,
        port,
        ...(username !== undefined ? { username } : {}),
        ...(password !== undefined ? { password } : {}),
      };
    } catch {
      return null;
    }
  }
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/u.exec(trimmed);
  if (bracketed) {
    return {
      host: `[${bracketed[1]!}]`,
      port: bracketed[2] ? normalizeProxyPort(bracketed[2]) : null,
    };
  }
  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon > 0 && trimmed.indexOf(':') === lastColon) {
    const hostPart = trimmed.slice(0, lastColon).trim();
    const portPart = trimmed.slice(lastColon + 1).trim();
    if (!hostPart) return null;
    const port = portPart ? normalizeProxyPort(portPart) : null;
    if (portPart && port === null) return null;
    return { host: hostPart, port };
  }
  return { host: trimmed, port: null };
}

export function formatHostPort(host: string, port: number | null): string {
  const cleanHost = host.trim() || '127.0.0.1';
  return port ? `${cleanHost}:${port}` : cleanHost;
}
