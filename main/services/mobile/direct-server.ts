import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign, timingSafeEqual, X509Certificate } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import type { Duplex } from 'node:stream';
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';
import { dirname, join } from 'node:path';
import WebSocket, { WebSocketServer } from 'ws';
import {
  DESKTOP_REMOTE_FRAME_LIMIT,
  type DesktopDirectAdvertisement,
  type DesktopDirectEndpoint,
} from '../../../contracts/desktop-remote';
import type { MobileAccount } from './protocol';

export const DIRECT_DESKTOP_WS_PATH = '/api/desktop-remote/ws';

interface StoredTlsMaterial {
  keyPem: string;
  certPem: string;
  certSha256: string;
  expiresAt: number;
}

function derLen(length: number): Buffer {
  if (length < 128) return Buffer.from([length]);
  const bytes: number[] = [];
  let rest = length;
  while (rest > 0) {
    bytes.unshift(rest & 0xff);
    rest = Math.floor(rest / 256);
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
}

function derSeq(...items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derOid(numbers: readonly number[]): Buffer {
  const encoded = [40 * numbers[0]! + numbers[1]!];
  for (let index = 2; index < numbers.length; index++) {
    let value = numbers[index]!;
    const group = [value & 0x7f];
    value = Math.floor(value / 128);
    while (value > 0) {
      group.unshift((value & 0x7f) | 0x80);
      value = Math.floor(value / 128);
    }
    encoded.push(...group);
  }
  return derTag(0x06, Buffer.from(encoded));
}

function derInt(raw: Buffer): Buffer {
  let body = Buffer.from(raw);
  while (body.length > 1 && body[0] === 0 && (body[1]! & 0x80) === 0) {
    body = body.subarray(1);
  }
  if (body[0]! & 0x80) body = Buffer.concat([Buffer.from([0]), body]);
  return derTag(0x02, body);
}

function derX509Time(date: Date): Buffer {
  const iso = date.toISOString().replace(/[-:T]/gu, '').replace(/\.\d+Z$/u, 'Z');
  const year = date.getUTCFullYear();
  if (year >= 1950 && year <= 2049) {
    return derTag(0x17, Buffer.from(iso.slice(2), 'ascii'));
  }
  return derTag(0x18, Buffer.from(iso, 'ascii'));
}

function wrapPem(label: string, der: Buffer): string {
  const base64 = der.toString('base64').replace(/(.{64})/gu, '$1\n').trim();
  return `-----BEGIN ${label}-----\n${base64}\n-----END ${label}-----\n`;
}

/** Generate an ephemeral or persisted ECDSA P-256 self-signed certificate without external binaries. */
export function generateDirectTlsMaterial(now = Date.now()): StoredTlsMaterial {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const sigAlg = derSeq(derOid([1, 2, 840, 10045, 4, 3, 2]));
  const subject = derSeq(derSet(derSeq(derOid([2, 5, 4, 3]), derTag(0x0c, Buffer.from('klaus-desktop-direct', 'utf8')))));
  const notBefore = new Date(now - 3600_000);
  const expiresAt = now + 5 * 365 * 86_400_000;
  const validity = derSeq(derX509Time(notBefore), derX509Time(new Date(expiresAt)));
  const basicConstraints = derSeq(derOid([2, 5, 29, 19]), derTag(0x01, Buffer.from([0xff])), derTag(0x04, derSeq()));
  const extensions = derTag(0xa3, derSeq(basicConstraints));
  const serialBytes = randomBytes(16);
  serialBytes[0] = (serialBytes[0]! & 0x7f) | 0x01;
  const tbs = derSeq(
    derTag(0xa0, derInt(Buffer.from([2]))),
    derInt(serialBytes),
    sigAlg,
    subject,
    validity,
    subject,
    spkiDer,
    extensions,
  );
  const signature = cryptoSign('sha256', tbs, privateKey);
  const certDer = derSeq(tbs, sigAlg, derTag(0x03, Buffer.concat([Buffer.from([0]), signature])));
  const certPem = wrapPem('CERTIFICATE', certDer);
  const parsed = new X509Certificate(certPem);
  const certSha256 = createHash('sha256').update(parsed.raw).digest('hex');
  return { keyPem, certPem, certSha256, expiresAt };
}

export function loadOrCreateDirectTlsMaterial(configRoot: string): StoredTlsMaterial {
  const filePath = join(configRoot, 'desktop-direct-tls.json');
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<StoredTlsMaterial>;
    if (typeof parsed.keyPem === 'string' && typeof parsed.certPem === 'string'
      && typeof parsed.certSha256 === 'string' && typeof parsed.expiresAt === 'number'
      && parsed.expiresAt > Date.now() + 7 * 86_400_000) {
      const cert = new X509Certificate(parsed.certPem);
      const actualSha = createHash('sha256').update(cert.raw).digest('hex');
      if (actualSha === parsed.certSha256) {
        return { keyPem: parsed.keyPem, certPem: parsed.certPem, certSha256: actualSha, expiresAt: parsed.expiresAt };
      }
    }
  } catch { /* Regenerate invalid or missing certificate material. */ }
  const created = generateDirectTlsMaterial();
  try {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    writeFileSync(filePath, JSON.stringify(created), { mode: 0o600 });
  } catch { /* Non-fatal in read-only or ephemeral test directories. */ }
  return created;
}

function classifyIPv4(address: string): 'lan' | 'vpn' | null {
  const parts = address.split('.').map(part => Number(part));
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  const [a, b] = parts as [number, number, number, number];
  // Carrier-grade NAT range 100.64.0.0/10 is used by Tailscale and mesh VPNs.
  if (a === 100 && b >= 64 && b <= 127) return 'vpn';
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'lan';
  return null;
}

function classifyIPv6(address: string): 'lan' | 'vpn' | null {
  const normalized = address.toLowerCase().split('%')[0] || '';
  if (!normalized || normalized === '::1' || normalized.startsWith('fe80:')) return null;
  if (normalized.startsWith('fd7a:115c:a1e0:')) return 'vpn';
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) return 'lan';
  return null;
}

export function discoverDirectEndpoints(
  port: number,
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): DesktopDirectEndpoint[] {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return [];
  const vpn: DesktopDirectEndpoint[] = [];
  const lan: DesktopDirectEndpoint[] = [];
  const seen = new Set<string>();
  for (const [name, entries] of Object.entries(interfaces)) {
    if (!entries || /^(?:docker|br-|veth|vmnet|vboxnet|awdl|llw)/iu.test(name)) continue;
    for (const info of entries) {
      if (!info || info.internal) continue;
      if (info.family === 'IPv4') {
        const kind = classifyIPv4(info.address);
        if (!kind || seen.has(info.address)) continue;
        seen.add(info.address);
        (kind === 'vpn' ? vpn : lan).push({ host: info.address, port, kind });
      } else if (info.family === 'IPv6') {
        const clean = info.address.split('%')[0] || '';
        const kind = classifyIPv6(clean);
        if (!kind || seen.has(clean)) continue;
        seen.add(clean);
        const bracketed = `[${clean}]`;
        (kind === 'vpn' ? vpn : lan).push({ host: bracketed, port, kind });
      }
    }
  }
  return [...vpn, ...lan].slice(0, 16);
}

function constantTimeTokenMatch(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const left = createHash('sha256').update(provided, 'utf8').digest();
  const right = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(left, right);
}

export interface DirectDesktopServerDeps {
  configRoot: string;
  bindHost?: string;
  port?: number;
  enabled(): boolean;
  canAcceptSocket?(): boolean;
  account(): MobileAccount | undefined;
  deviceId(): Promise<string | undefined> | string | undefined;
  interfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
  onSocket(socket: WebSocket): void;
}

/** Authenticated TLS WebSocket endpoint for low-latency LAN and mesh-VPN peer connections. */
export class DirectDesktopServer {
  private readonly tlsMaterial: StoredTlsMaterial;
  private server?: HttpsServer;
  private ws?: WebSocketServer;
  private readonly sockets = new Set<Duplex>();
  private boundPort = 0;
  private closed = false;

  constructor(private readonly deps: DirectDesktopServerDeps) {
    this.tlsMaterial = loadOrCreateDirectTlsMaterial(deps.configRoot);
  }

  certSha256(): string {
    return this.tlsMaterial.certSha256;
  }

  port(): number {
    return this.boundPort;
  }

  advertisement(): DesktopDirectAdvertisement | null {
    if (this.closed || !this.boundPort || !this.deps.enabled()) return null;
    const endpoints = discoverDirectEndpoints(this.boundPort, this.deps.interfaces?.() ?? networkInterfaces());
    if (!endpoints.length) return null;
    return { port: this.boundPort, certSha256: this.tlsMaterial.certSha256, endpoints };
  }

  async start(): Promise<number> {
    if (this.closed) throw new Error('Direct desktop server is closed');
    if (this.server && this.boundPort) return this.boundPort;
    const server = createHttpsServer(
      { key: this.tlsMaterial.keyPem, cert: this.tlsMaterial.certPem },
      (_req, res) => {
        res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { code: 'not_found', message: 'Not found' } }));
      },
    );
    const ws = new WebSocketServer({
      noServer: true,
      maxPayload: DESKTOP_REMOTE_FRAME_LIMIT,
      perMessageDeflate: false,
    });
    server.on('connection', socket => {
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
    });
    server.on('upgrade', (req, socket, head) => {
      // The HTTP server detaches its own socket error handler on upgrade; a peer
      // reset while authorization is pending must not become an uncaught error.
      socket.on('error', () => {});
      const rejectUpgrade = (statusLine: string): void => {
        if (!socket.destroyed && !socket.writableEnded && socket.writable) {
          socket.write(`${statusLine}\r\nConnection: close\r\n\r\n`);
        }
        socket.destroy();
      };
      void (async () => {
        try {
          if (this.closed || !this.deps.enabled() || (this.deps.canAcceptSocket && !this.deps.canAcceptSocket())) {
            rejectUpgrade('HTTP/1.1 403 Forbidden');
            return;
          }
          const url = new URL(req.url || '/', 'https://localhost');
          if (url.pathname !== DIRECT_DESKTOP_WS_PATH) {
            rejectUpgrade('HTTP/1.1 404 Not Found');
            return;
          }
          const account = this.deps.account();
          const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
          const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice('Bearer '.length).trim() : '';
          if (!account?.token || !constantTimeTokenMatch(bearer, account.token)) {
            rejectUpgrade('HTTP/1.1 401 Unauthorized');
            return;
          }
          const expectedDeviceId = await this.deps.deviceId();
          const targetHeader = typeof req.headers['x-klaus-target-device-id'] === 'string'
            ? req.headers['x-klaus-target-device-id'].trim()
            : '';
          if (expectedDeviceId && targetHeader && !constantTimeTokenMatch(targetHeader, expectedDeviceId)) {
            rejectUpgrade('HTTP/1.1 403 Forbidden');
            return;
          }
          ws.handleUpgrade(req, socket, head, client => {
            if (this.closed || !this.deps.enabled()) {
              client.close(1008, 'Remote desktop execution is disabled');
              return;
            }
            this.deps.onSocket(client);
          });
        } catch {
          socket.destroy();
        }
      })();
    });
    const host = this.deps.bindHost ?? '0.0.0.0';
    const requestedPort = this.deps.port ?? 0;
    const port = await new Promise<number>((resolve, reject) => {
      server.once('error', reject);
      server.listen(requestedPort, host, () => {
        server.off('error', reject);
        const address = server.address();
        resolve(address && typeof address === 'object' ? address.port : 0);
      });
    });
    this.server = server;
    this.ws = ws;
    this.boundPort = port;
    return port;
  }

  async close(): Promise<void> {
    this.closed = true;
    const ws = this.ws;
    const server = this.server;
    this.ws = undefined;
    this.server = undefined;
    this.boundPort = 0;
    if (ws) {
      for (const client of ws.clients) {
        try { client.terminate(); } catch { /* Ignore closed client. */ }
      }
      ws.close();
    }
    for (const socket of this.sockets) {
      try { socket.destroy(); } catch { /* Ignore closed socket. */ }
    }
    this.sockets.clear();
    if (server) {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
}
