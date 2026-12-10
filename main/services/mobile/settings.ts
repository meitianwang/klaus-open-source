import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { withSettingsTransaction } from '../settings';
import { string, type JsonObject } from '../service-types';

export interface MobileSettings {
  enabled: boolean; port: number; token: string; relayURL: string; relayOverride: string | null; relayId: string; relaySecret: string;
  /** Keep serving remote tasks while the screen is locked. */
  allowLockedComputerUse: boolean;
  /** Allow signed-in desktop computers on the same account to run tasks on this machine. */
  allowDesktopRemoteExecution: boolean;
}
const prefix = 'mobile_bridge.';
const normalizeURL = (value: string): string => value.trim().replace(/\/+$/u, '');
export function relayURL(value: string): string {
  const normalized = normalizeURL(value), url = new URL(normalized);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) throw new Error('Invalid mobile relay URL');
  return normalized;
}
export class MobileSettingsStore {
  constructor(readonly configRoot: string, private readonly defaultURL: string | (() => string), private readonly env: NodeJS.ProcessEnv = process.env, private readonly defaultPort = 27189) {
    if (!isAbsolute(configRoot)) throw new Error('Mobile configRoot must be absolute');
    if (!Number.isInteger(defaultPort) || defaultPort < 0 || defaultPort > 65535) throw new Error('Invalid mobile default port');
    relayURL(typeof defaultURL === 'function' ? defaultURL() : defaultURL);
  }
  private resolveDefaultURL(): string {
    return typeof this.defaultURL === 'function' ? this.defaultURL() : this.defaultURL;
  }
  read(update?: JsonObject, rotate = false): MobileSettings {
    return withSettingsTransaction(this.configRoot, db => {
      const get = (key: string): string => string((db.prepare('SELECT value FROM settings WHERE key=?').get(prefix + key) as { value?: string } | undefined)?.value);
      const put = (key: string, value: string): void => { db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(prefix + key, value); };
      const mint = (key: string, size: number): string => { const value = get(key); if (value.trim()) return value; const next = randomBytes(size).toString('base64url'); put(key, next); return next; };
      if (typeof update?.enabled === 'boolean') put('enabled', update.enabled ? '1' : '0');
      if (typeof update?.port === 'number' && Number.isFinite(update.port)) put('port', String(Math.max(0, Math.min(65535, Math.floor(update.port)))));
      if (typeof update?.relayUrl === 'string') { const next = normalizeURL(update.relayUrl); if (next) relayURL(next); put('relay_url', next); }
      if (typeof update?.allowLockedComputerUse === 'boolean') put('allow_locked_computer_use', update.allowLockedComputerUse ? '1' : '0');
      if (typeof update?.allowDesktopRemoteExecution === 'boolean') put('allow_desktop_remote', update.allowDesktopRemoteExecution ? '1' : '0');
      if (rotate) put('token', randomBytes(32).toString('base64url'));
      const rawPort = get('port'), port = /^\d+$/u.test(rawPort) ? Number(rawPort) : this.defaultPort;
      const rawEnabled = get('enabled').trim().toLowerCase();
      // Absent keys fall back to the shipped defaults: keep-awake on, locked use off.
      const flag = (key: string, fallback: boolean): boolean => {
        const raw = get(key).trim().toLowerCase();
        return raw ? ['1', 'true'].includes(raw) : fallback;
      };
      const override = normalizeURL(get('relay_url')) || normalizeURL(this.env.KLAUS_MOBILE_RELAY_URL || '');
      return { enabled: rawEnabled ? ['1', 'true'].includes(rawEnabled) : true, port: Number.isSafeInteger(port) && port <= 65535 ? port : this.defaultPort, token: mint('token', 32),
        relayURL: relayURL(override || this.resolveDefaultURL()), relayOverride: override || null, relayId: mint('relay_id', 18), relaySecret: mint('relay_secret', 32),
        allowLockedComputerUse: flag('allow_locked_computer_use', false),
        allowDesktopRemoteExecution: flag('allow_desktop_remote', true) };
    });
  }
}
/**
 * Isolated development launches run on the same machine as the installed application,
 * and the machine-derived device identity would make both instances register ONE server
 * device row: every relay registration overwrites the row's authorization token, so the
 * instance that did not register last fails the source-device authorization of friend
 * requests. A per-profile seed moves the development instance onto its own device
 * identity; the cached machine-derived identities are dropped together with it so the
 * next derivation picks the seeded one up.
 */
export function ensureProfileScopedDeviceSeed(configRoot: string): boolean {
  return withSettingsTransaction(configRoot, db => {
    const get = (key: string): string => ((db.prepare('SELECT value FROM settings WHERE key=?').get(key) as { value?: string } | undefined)?.value ?? '').trim();
    const put = (key: string, value: string): void => {
      db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
    };
    const existingSeed = get('mobile_bridge.device_seed');
    const currentRelayId = get('mobile_bridge.relay_id');
    const seededRelayId = get('mobile_bridge.seeded_relay_id');
    if (existingSeed && seededRelayId && currentRelayId === seededRelayId) {
      db.prepare('DELETE FROM settings WHERE key=?').run('mobile_bridge.device_id');
      return true;
    }
    const relayCopiedFromAnotherProfile = Boolean(existingSeed && seededRelayId && currentRelayId !== seededRelayId);
    put('mobile_bridge.device_seed', existingSeed || randomUUID());
    db.prepare("DELETE FROM settings WHERE key LIKE 'desktop_device_identity.account.v1.%'").run();
    db.prepare('DELETE FROM settings WHERE key=?').run('mobile_bridge.device_id');
    // The relay pins a bridge to the device identity that first claimed it, so an
    // inherited or copied bridge would either reject the isolated identity or evict
    // the installed desktop's live socket with code 4000. Mint fresh bridge credentials
    // and bind them to `seeded_relay_id` so later settings syncs self-heal on launch.
    const nextRelayId = randomBytes(18).toString('base64url');
    put('mobile_bridge.relay_id', nextRelayId);
    put('mobile_bridge.seeded_relay_id', nextRelayId);
    put('mobile_bridge.relay_secret', randomBytes(32).toString('base64url'));
    put('mobile_bridge.token', randomBytes(32).toString('base64url'));
    if (relayCopiedFromAnotherProfile) put('mobile_bridge.enabled', '0');
    return true;
  });
}

const cachedDefaultDeviceName = new Map<NodeJS.Platform, string>();

export function formatFallbackDeviceName(rawHostname: string, platform: NodeJS.Platform = process.platform): string {
  const cleaned = rawHostname.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'Klaus Desktop';
  if (platform === 'darwin') {
    const stripped = cleaned.replace(/\.local$/iu, '').trim();
    if (stripped) return stripped;
  }
  return cleaned;
}

/**
 * Resolve a user-facing default computer name for device registration and notifications.
 * On macOS, `scutil --get ComputerName` returns the Sharing/About computer name rather than
 * the Bonjour `.local` hostname returned by `os.hostname()`.
 */
export function readDefaultMobileDeviceName(
  platform: NodeJS.Platform = process.platform,
  deps?: {
    readMacComputerName?: () => string | undefined;
    hostname?: () => string;
  },
): string {
  const useCache = !deps;
  if (useCache) {
    const cached = cachedDefaultDeviceName.get(platform);
    if (cached) return cached;
  }
  let resolved: string | undefined;
  if (platform === 'darwin') {
    try {
      const raw = deps?.readMacComputerName
        ? deps.readMacComputerName()
        : execFileSync('/usr/sbin/scutil', ['--get', 'ComputerName'], {
            encoding: 'utf8',
            timeout: 2000,
            maxBuffer: 64 * 1024,
            stdio: ['ignore', 'pipe', 'ignore'],
          });
      const cleaned = (raw ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (cleaned) resolved = cleaned;
    } catch {
      // Fall back to os.hostname() when scutil is unavailable.
    }
  }
  const name = resolved || formatFallbackDeviceName((deps?.hostname ?? hostname)(), platform);
  if (useCache) cachedDefaultDeviceName.set(platform, name);
  return name;
}

const cachedPlatformMachineId = new Map<NodeJS.Platform, Promise<string | undefined>>();

export async function readMobileMachineIdentifier(platform: NodeJS.Platform): Promise<string | undefined> {
  const existing = cachedPlatformMachineId.get(platform);
  if (existing) return existing;
  const lookup = (async (): Promise<string | undefined> => {
    try {
      if (platform === 'darwin') {
        const { stdout } = await promisify(execFile)('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { timeout: 5000, maxBuffer: 1024 * 1024 });
        const value = /"IOPlatformUUID" = "([^"]+)"/u.exec(stdout)?.[1]?.trim();
        return value && value.length >= 8 && value.length <= 512 ? value : undefined;
      }
      if (platform === 'win32') {
        const { stdout } = await promisify(execFile)('reg.exe', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], { timeout: 5000, maxBuffer: 256 * 1024, windowsHide: true });
        const value = /MachineGuid\s+REG_SZ\s+([^\r\n]+)/iu.exec(stdout)?.[1]?.trim();
        return value && value.length >= 8 && value.length <= 512 ? value : undefined;
      }
      if (platform === 'linux') {
        for (const candidate of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
          const raw = await readFile(candidate, 'utf8').catch(() => '');
          const value = raw.trim();
          if (value.length >= 8 && value.length <= 512) return value;
        }
      }
      return undefined;
    } catch {
      return undefined;
    }
  })();
  cachedPlatformMachineId.set(platform, lookup);
  return lookup;
}

export interface LocalMachineIdentities {
  machineDeviceId: string | null;
  machineFingerprint: string | null;
}

/**
 * Derive account-salted physical machine identifiers so an isolated development profile
 * (`mobile_bridge.device_seed`) and an installed application on the same computer can
 * recognize each other without exposing raw hardware identifiers on the wire.
 */
export function localMachineIdentities(
  userId: string,
  platform: NodeJS.Platform,
  machineId: string | undefined,
): LocalMachineIdentities {
  const normalized = machineId?.trim();
  if (!userId || !normalized) return { machineDeviceId: null, machineFingerprint: null };
  const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
  return {
    machineDeviceId: hash('klaus-mobile-bridge:v1\0' + userId + '\0machine:' + platform + ':' + normalized),
    machineFingerprint: hash('klaus-machine-fingerprint:v1\0' + userId + '\0' + platform + ':' + normalized),
  };
}

export function isSamePhysicalMachinePeer(
  peerId: string,
  peerFeatures: Record<string, unknown> | null | undefined,
  localId: string,
  localMachine: LocalMachineIdentities,
): boolean {
  if (!peerId || peerId === localId) return true;
  if (localMachine.machineDeviceId && peerId === localMachine.machineDeviceId) return true;
  if (
    localMachine.machineFingerprint
    && typeof peerFeatures?.machineFingerprint === 'string'
    && peerFeatures.machineFingerprint === localMachine.machineFingerprint
  ) {
    return true;
  }
  return false;
}
export async function mobileDeviceId(configRoot: string, userId: string, platform: NodeJS.Platform, machine: () => Promise<string | undefined>): Promise<string> {
  if (!userId || userId.trim() !== userId || Buffer.byteLength(userId) > 512) throw new Error('Desktop account identity is invalid.');
  const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
  const key = 'desktop_device_identity.account.v1.' + hash('klaus-device-account-key:v1\0' + userId);
  const seededIdentity = (seedValue: string): string => hash('klaus-mobile-bridge:v1\0' + userId + '\0fallback:' + seedValue);
  const initial = withSettingsTransaction(configRoot, db => {
    const seedValue = (db.prepare('SELECT value FROM settings WHERE key=?').get('mobile_bridge.device_seed') as { value?: string } | undefined)?.value?.trim();
    const stored = (db.prepare('SELECT value FROM settings WHERE key=?').get(key) as { value?: string } | undefined)?.value;
    if (seedValue) {
      const expected = seededIdentity(seedValue);
      if (stored !== expected) {
        db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, expected);
      }
      return { resolved: expected, seed: seedValue };
    }
    if (stored && /^[0-9a-f]{64}$/u.test(stored)) return { resolved: stored, seed: undefined };
    return { resolved: undefined, seed: undefined };
  });
  if (initial.resolved) return initial.resolved;
  const machineId = await machine();
  return withSettingsTransaction(configRoot, db => {
    const getSeed = (db.prepare('SELECT value FROM settings WHERE key=?').get('mobile_bridge.device_seed') as { value?: string } | undefined)?.value?.trim();
    if (getSeed) {
      const expected = seededIdentity(getSeed);
      db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, expected);
      return expected;
    }
    const winner = (db.prepare('SELECT value FROM settings WHERE key=?').get(key) as { value?: string } | undefined)?.value;
    if (winner && /^[0-9a-f]{64}$/u.test(winner)) return winner;
    if (winner) throw new Error('Desktop device identity is unavailable.');
    let seed = initial.seed;
    if (!seed && !machineId) {
      seed = randomUUID();
      db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('mobile_bridge.device_seed', seed);
    }
    const source = seed ? 'fallback:' + seed : 'machine:' + platform + ':' + machineId!;
    const value = hash('klaus-mobile-bridge:v1\0' + userId + '\0' + source);
    db.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run(key, value); return value;
  });
}
