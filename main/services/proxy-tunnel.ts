import https from 'node:https';
import http from 'node:http';
import net, { type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import {
  COMMON_LOCAL_PROXY_PORTS,
  type LocalProxyCandidate,
  type NetworkProxyProtocol,
} from '../../contracts/network-proxy-settings';

export interface ResolvedProxyEndpoint {
  protocol: NetworkProxyProtocol;
  host: string;
  port: number;
  username?: string;
  password?: string;
}

const PURE_SOCKS_DEFAULT_PORTS = new Set<number>([1080, 10808, 7891, 6153, 1082]);

function parseIpv6Bytes(address: string): Buffer | null {
  const clean = address.replace(/^\[|\]$/gu, '').toLowerCase();
  if (!net.isIPv6(clean)) return null;
  const [headPart = '', tailPart] = clean.split('::');
  const parseGroups = (part: string): number[] => {
    if (!part) return [];
    const out: number[] = [];
    for (const token of part.split(':')) {
      if (token.includes('.')) {
        const octets = token.split('.').map(n => Number(n));
        if (octets.length !== 4 || octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return [];
        out.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
      } else {
        out.push(Number.parseInt(token, 16));
      }
    }
    return out;
  };
  const head = parseGroups(headPart);
  const tail = tailPart !== undefined ? parseGroups(tailPart) : [];
  const missing = tailPart !== undefined ? 8 - (head.length + tail.length) : 0;
  if (missing < 0 || (tailPart === undefined && head.length !== 8)) return null;
  const groups = [...head, ...Array<number>(missing).fill(0), ...tail];
  if (groups.length !== 8) return null;
  const bytes = Buffer.alloc(16);
  for (let i = 0; i < 8; i += 1) {
    bytes.writeUInt16BE(groups[i]! & 0xffff, i * 2);
  }
  return bytes;
}

function extractTargetHost(options: http.ClientRequestArgs): string {
  if (options.hostname) {
    return String(options.hostname).replace(/^\[|\]$/gu, '');
  }
  const raw = String(options.host || '127.0.0.1').trim();
  if (raw.startsWith('[')) {
    const closeIdx = raw.indexOf(']');
    if (closeIdx > 1) return raw.slice(1, closeIdx);
  }
  const firstColon = raw.indexOf(':');
  const lastColon = raw.lastIndexOf(':');
  if (firstColon > 0 && firstColon === lastColon) {
    return raw.slice(0, firstColon);
  }
  return raw;
}

function basicProxyAuthHeader(username?: string, password?: string): string | undefined {
  if (!username) return undefined;
  const token = Buffer.from(`${username}:${password ?? ''}`, 'utf8').toString('base64');
  return `Basic ${token}`;
}

function readUntil(
  socket: Socket,
  predicate: (buf: Buffer) => number,
  timeoutMs: number,
): Promise<{ head: Buffer; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    let acc = Buffer.alloc(0);
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Proxy handshake timed out'));
    }, timeoutMs);
    const onData = (chunk: Buffer): void => {
      acc = Buffer.concat([acc, chunk]);
      if (acc.length > 65536) {
        cleanup();
        reject(new Error('Proxy handshake header exceeded limit'));
        return;
      }
      const end = predicate(acc);
      if (end >= 0) {
        cleanup();
        resolve({ head: acc.subarray(0, end), rest: acc.subarray(end) });
      }
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(err);
    };
    const onClose = (): void => {
      cleanup();
      reject(new Error('Proxy closed connection during handshake'));
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    };
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
  });
}

function connectTcp(host: string, port: number, timeoutMs: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const cleanHost = host.replace(/^\[|\]$/gu, '');
    const socket = net.connect({ host: cleanHost, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`Timed out connecting to proxy ${cleanHost}:${port}`));
    }, timeoutMs);
    const onError = (err: Error): void => {
      clearTimeout(timer);
      reject(err);
    };
    socket.once('error', onError);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.off('error', onError);
      resolve(socket);
    });
  });
}

async function openHttpConnectTunnel(
  proxy: ResolvedProxyEndpoint,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
): Promise<{ socket: Socket; buffered: Buffer }> {
  const socket = await connectTcp(proxy.host, proxy.port, timeoutMs);
  try {
    const hostHeader = targetHost.includes(':') && !targetHost.startsWith('[') ? `[${targetHost}]` : targetHost;
    const auth = basicProxyAuthHeader(proxy.username, proxy.password);
    const lines = [
      `CONNECT ${hostHeader}:${targetPort} HTTP/1.1`,
      `Host: ${hostHeader}:${targetPort}`,
      'Proxy-Connection: Keep-Alive',
      ...(auth ? [`Proxy-Authorization: ${auth}`] : []),
      '',
      '',
    ];
    socket.write(lines.join('\r\n'));
    const { head, rest } = await readUntil(
      socket,
      buf => {
        const idx = buf.indexOf('\r\n\r\n');
        return idx >= 0 ? idx + 4 : -1;
      },
      timeoutMs,
    );
    const statusLine = head.toString('latin1').split('\r\n')[0] ?? '';
    const match = /^HTTP\/1\.[01]\s+(\d{3})\b/iu.exec(statusLine);
    const status = match ? Number(match[1]) : 0;
    if (status === 407) {
      throw new Error('Proxy authentication required or rejected (HTTP 407)');
    }
    if (status !== 200) {
      throw new Error(`HTTP proxy CONNECT failed (${statusLine || 'invalid response'})`);
    }
    return { socket, buffered: rest };
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

async function openSocks5Tunnel(
  proxy: ResolvedProxyEndpoint,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
): Promise<{ socket: Socket; buffered: Buffer }> {
  const socket = await connectTcp(proxy.host, proxy.port, timeoutMs);
  try {
    const hasAuth = Boolean(proxy.username);
    const greeting = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
    socket.write(greeting);
    const methodReply = await readUntil(socket, buf => (buf.length >= 2 ? 2 : -1), timeoutMs);
    if (methodReply.head[0] !== 0x05) {
      throw new Error('Endpoint did not speak SOCKS5');
    }
    const method = methodReply.head[1];
    if (method === 0xff) {
      throw new Error('SOCKS5 proxy rejected offered authentication methods');
    }
    if (method === 0x02) {
      const userBytes = Buffer.from(proxy.username ?? '', 'utf8');
      const passBytes = Buffer.from(proxy.password ?? '', 'utf8');
      if (userBytes.length > 255 || passBytes.length > 255) {
        throw new Error('SOCKS5 credentials exceed 255 bytes');
      }
      const authPacket = Buffer.concat([
        Buffer.from([0x01, userBytes.length]),
        userBytes,
        Buffer.from([passBytes.length]),
        passBytes,
      ]);
      socket.write(authPacket);
      const authReply = await readUntil(socket, buf => (buf.length >= 2 ? 2 : -1), timeoutMs);
      if (authReply.head[1] !== 0x00) {
        throw new Error('SOCKS5 username or password was rejected');
      }
    } else if (method !== 0x00) {
      throw new Error(`Unsupported SOCKS5 auth method 0x${method?.toString(16)}`);
    }

    const cleanTarget = targetHost.replace(/^\[|\]$/gu, '');
    let addrPart: Buffer;
    if (net.isIPv4(cleanTarget)) {
      addrPart = Buffer.from([0x01, ...cleanTarget.split('.').map(n => Number(n))]);
    } else {
      const ipv6Bytes = parseIpv6Bytes(cleanTarget);
      if (ipv6Bytes) {
        addrPart = Buffer.concat([Buffer.from([0x04]), ipv6Bytes]);
      } else {
        const hostBytes = Buffer.from(cleanTarget, 'utf8');
        if (hostBytes.length > 255) throw new Error('Target hostname too long for SOCKS5');
        addrPart = Buffer.concat([Buffer.from([0x03, hostBytes.length]), hostBytes]);
      }
    }
    const portPart = Buffer.alloc(2);
    portPart.writeUInt16BE(targetPort, 0);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPart, portPart]));

    const connectReply = await readUntil(
      socket,
      buf => {
        if (buf.length < 5) return -1;
        const atyp = buf[3];
        if (atyp === 0x01) return buf.length >= 10 ? 10 : -1;
        if (atyp === 0x04) return buf.length >= 22 ? 22 : -1;
        if (atyp === 0x03) {
          const domainLen = buf[4]!;
          return buf.length >= 7 + domainLen ? 7 + domainLen : -1;
        }
        return 4;
      },
      timeoutMs,
    );
    if (connectReply.head[0] !== 0x05 || connectReply.head[1] !== 0x00) {
      throw new Error(`SOCKS5 connect failed (code ${connectReply.head[1] ?? 'unknown'})`);
    }
    return { socket, buffered: connectReply.rest };
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

export async function establishProxySocket(
  proxy: ResolvedProxyEndpoint,
  targetHost: string,
  targetPort: number,
  tlsOptions: { secure: boolean; rejectUnauthorized?: boolean },
  timeoutMs = 8000,
): Promise<Socket> {
  const { socket, buffered } =
    proxy.protocol === 'socks5'
      ? await openSocks5Tunnel(proxy, targetHost, targetPort, timeoutMs)
      : await openHttpConnectTunnel(proxy, targetHost, targetPort, timeoutMs);
  if (buffered.length > 0) {
    socket.unshift(buffered);
  }
  if (!tlsOptions.secure) {
    return socket;
  }
  return new Promise((resolve, reject) => {
    const servername = net.isIP(targetHost.replace(/^\[|\]$/gu, '')) ? undefined : targetHost;
    const tlsSocket = tls.connect({
      socket,
      ...(servername ? { servername } : {}),
      rejectUnauthorized: tlsOptions.rejectUnauthorized ?? true,
    });
    const timer = setTimeout(() => {
      tlsSocket.destroy();
      reject(new Error('TLS handshake over proxy timed out'));
    }, timeoutMs);
    const onError = (err: Error): void => {
      clearTimeout(timer);
      reject(err);
    };
    tlsSocket.once('error', onError);
    tlsSocket.once('secureConnect', () => {
      clearTimeout(timer);
      tlsSocket.off('error', onError);
      resolve(tlsSocket);
    });
  });
}

/**
 * HTTPS/WSS tunnel agent compatible with Node `https.request` and `ws` `WebSocket`.
 */
export class ProxyTunnelAgent extends http.Agent {
  protocol: string;
  defaultPort: number;

  constructor(
    private readonly proxy: ResolvedProxyEndpoint,
    private readonly connectTimeoutMs = 10_000,
    private readonly defaultSecure = true,
  ) {
    super({ keepAlive: false });
    this.protocol = defaultSecure ? 'https:' : 'http:';
    this.defaultPort = defaultSecure ? 443 : 80;
  }

  override createConnection(
    options: http.ClientRequestArgs,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex {
    const rawHost = extractTargetHost(options);
    const port = Number(options.port) || this.defaultPort;
    const secure = this.defaultSecure;
    void establishProxySocket(
      this.proxy,
      rawHost,
      port,
      { secure },
      this.connectTimeoutMs,
    ).then(
      stream => callback?.(null, stream),
      err => callback?.(err instanceof Error ? err : new Error(String(err)), undefined as unknown as Duplex),
    );
    // Node's Agent contract permits returning undefined when `callback` delivers the stream asynchronously.
    return undefined as unknown as Duplex;
  }
}

export interface SimpleProbeResponse {
  status: number;
  body: string;
  latencyMs: number;
}

/**
 * Perform a bounded HTTP/HTTPS GET or HEAD request either directly or through `proxy`.
 * Supports both HTTPS (via CONNECT / SOCKS5 TLS tunnel) and plain HTTP (for local test fixtures).
 */
export async function probeHttpThroughProxy(
  rawUrl: string,
  proxy: ResolvedProxyEndpoint | null,
  options: { method?: 'GET' | 'HEAD'; timeoutMs?: number; maxBytes?: number } = {},
): Promise<SimpleProbeResponse> {
  const url = new URL(rawUrl);
  const method = options.method ?? 'GET';
  const timeoutMs = options.timeoutMs ?? 6000;
  const maxBytes = options.maxBytes ?? 32 * 1024;
  const startedAt = Date.now();

  if (proxy && proxy.protocol === 'http' && url.protocol === 'http:') {
    // Plain HTTP through an HTTP proxy uses absolute-form request targets.
    return new Promise((resolve, reject) => {
      const auth = basicProxyAuthHeader(proxy.username, proxy.password);
      const req = http.request(
        {
          host: proxy.host.replace(/^\[|\]$/gu, ''),
          port: proxy.port,
          method,
          path: url.toString(),
          headers: {
            Host: url.host,
            'User-Agent': 'Klaus/1.0',
            Connection: 'close',
            ...(auth ? { 'Proxy-Authorization': auth } : {}),
          },
          timeout: timeoutMs,
        },
        res => {
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (chunk: Buffer) => {
            if (total < maxBytes) {
              const slice = chunk.subarray(0, maxBytes - total);
              chunks.push(slice);
              total += slice.length;
            }
          });
          res.on('end', () => {
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
              latencyMs: Math.max(1, Date.now() - startedAt),
            });
          });
        },
      );
      req.once('timeout', () => req.destroy(new Error('Request timed out')));
      req.once('error', reject);
      req.end();
    });
  }

  const secure = url.protocol === 'https:';
  const agent = proxy
    ? new ProxyTunnelAgent(proxy, timeoutMs, secure)
    : undefined;

  return new Promise((resolve, reject) => {
    const transport = secure ? https : http;
    const req = transport.request(
      url,
      {
        method,
        ...(agent ? { agent: agent as unknown as http.Agent } : {}),
        headers: {
          'User-Agent': 'Klaus/1.0',
          Accept: '*/*',
          Connection: 'close',
        },
        timeout: timeoutMs,
      },
      res => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          if (total < maxBytes) {
            const slice = chunk.subarray(0, maxBytes - total);
            chunks.push(slice);
            total += slice.length;
          }
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            latencyMs: Math.max(1, Date.now() - startedAt),
          });
        });
      },
    );
    req.once('timeout', () => req.destroy(new Error('Request timed out')));
    req.once('error', reject);
    req.end();
  });
}

function normalizeRequestBody(body: RequestInit['body']): Buffer | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  throw new Error('Unsupported request body type for proxy transport');
}

function abortReasonOf(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

/**
 * Execute a standard `fetch`-compatible HTTP/HTTPS request through `proxy`
 * (supporting HTTP forward/CONNECT, SOCKS5, proxy credentials, request bodies,
 * redirects, and `AbortSignal`).
 */
export async function fetchThroughProxy(
  rawUrl: string,
  init: RequestInit,
  proxy: ResolvedProxyEndpoint,
  options: { connectTimeoutMs?: number; maxRedirects?: number } = {},
): Promise<Response> {
  const connectTimeoutMs = options.connectTimeoutMs ?? 15_000;
  const maxRedirects = options.maxRedirects ?? 5;
  const signal = init.signal ?? undefined;
  if (signal?.aborted) throw abortReasonOf(signal);

  let currentUrl = new URL(rawUrl);
  let method = (init.method ?? 'GET').toUpperCase();
  let bodyBuf = normalizeRequestBody(init.body);
  const baseHeaders = new Headers(init.headers);

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (signal?.aborted) throw abortReasonOf(signal);
    const hopUrl = currentUrl;
    const hopMethod = method;
    const hopBody = bodyBuf;
    const reqHeaders: Record<string, string> = {};
    baseHeaders.forEach((value, key) => {
      reqHeaders[key] = value;
    });
    if (!Object.keys(reqHeaders).some(k => k.toLowerCase() === 'user-agent')) {
      reqHeaders['User-Agent'] = 'Klaus/1.0';
    }
    if (hopBody && !Object.keys(reqHeaders).some(k => k.toLowerCase() === 'content-length')) {
      reqHeaders['Content-Length'] = String(hopBody.byteLength);
    }

    const reply = await new Promise<{
      status: number;
      statusMessage: string;
      headers: http.IncomingHttpHeaders;
      body: Buffer;
    }>((resolve, reject) => {
      let settled = false;
      let req: http.ClientRequest | undefined;
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        const err = signal ? abortReasonOf(signal) : new Error('Aborted');
        req?.destroy(err);
        reject(err);
      };
      const finish = (
        result?: { status: number; statusMessage: string; headers: http.IncomingHttpHeaders; body: Buffer },
        error?: unknown,
      ): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        if (result) resolve(result);
        else reject(error instanceof Error ? error : new Error(String(error)));
      };

      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }

      const handleResponse = (res: http.IncomingMessage): void => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on('error', err => finish(undefined, err));
        res.on('end', () => {
          finish({
            status: res.statusCode ?? 0,
            statusMessage: res.statusMessage ?? '',
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      };

      if (proxy.protocol === 'http' && hopUrl.protocol === 'http:') {
        const auth = basicProxyAuthHeader(proxy.username, proxy.password);
        req = http.request(
          {
            host: proxy.host.replace(/^\[|\]$/gu, ''),
            port: proxy.port,
            method: hopMethod,
            path: hopUrl.toString(),
            headers: {
              ...reqHeaders,
              Host: hopUrl.host,
              Connection: 'close',
              ...(auth ? { 'Proxy-Authorization': auth } : {}),
            },
            timeout: connectTimeoutMs,
          },
          handleResponse,
        );
      } else {
        const secure = hopUrl.protocol === 'https:';
        const agent = new ProxyTunnelAgent(proxy, connectTimeoutMs, secure);
        const transport = secure ? https : http;
        req = transport.request(
          hopUrl,
          {
            method: hopMethod,
            agent: agent as unknown as http.Agent,
            headers: {
              ...reqHeaders,
              Connection: 'close',
            },
            timeout: connectTimeoutMs,
          },
          handleResponse,
        );
      }

      req.once('timeout', () => req?.destroy(new Error('Proxy request timed out')));
      req.once('error', err => finish(undefined, err));
      if (hopBody && hopBody.byteLength > 0) {
        req.write(hopBody);
      }
      req.end();
    });

    const location = typeof reply.headers.location === 'string' ? reply.headers.location.trim() : '';
    const isRedirect =
      location.length > 0 &&
      init.redirect !== 'manual' &&
      (reply.status === 301 || reply.status === 302 || reply.status === 303 || reply.status === 307 || reply.status === 308);
    if (isRedirect && hop < maxRedirects) {
      if (init.redirect === 'error') {
        throw new Error(`Unexpected redirect (${reply.status})`);
      }
      const nextUrl = new URL(location, hopUrl);
      if (nextUrl.origin !== hopUrl.origin) {
        baseHeaders.delete('authorization');
        baseHeaders.delete('cookie');
      }
      if (
        reply.status === 303 ||
        ((reply.status === 301 || reply.status === 302) && method !== 'GET' && method !== 'HEAD')
      ) {
        method = 'GET';
        bodyBuf = undefined;
        baseHeaders.delete('content-type');
        baseHeaders.delete('content-length');
      }
      currentUrl = nextUrl;
      continue;
    }

    const responseHeaders = new Headers();
    for (const [key, val] of Object.entries(reply.headers)) {
      if (val === undefined) continue;
      if (Array.isArray(val)) {
        for (const item of val) responseHeaders.append(key, item);
      } else {
        responseHeaders.set(key, val);
      }
    }
    const nullBodyStatus = reply.status === 204 || reply.status === 205 || reply.status === 304 || hopMethod === 'HEAD';
    return new Response(nullBodyStatus ? null : new Uint8Array(reply.body), {
      status: reply.status,
      statusText: reply.statusMessage,
      headers: responseHeaders,
    });
  }

  throw new Error('Maximum redirect count exceeded');
}

async function probeSocks5Port(host: string, port: number, timeoutMs: number): Promise<number | null> {
  const startedAt = Date.now();
  try {
    const socket = await connectTcp(host, port, timeoutMs);
    try {
      socket.write(Buffer.from([0x05, 0x02, 0x00, 0x02]));
      const reply = await readUntil(socket, buf => (buf.length >= 2 ? 2 : -1), timeoutMs);
      if (reply.head[0] === 0x05 && (reply.head[1] === 0x00 || reply.head[1] === 0x02)) {
        return Math.max(1, Date.now() - startedAt);
      }
      return null;
    } finally {
      socket.destroy();
    }
  } catch {
    return null;
  }
}

async function probeHttpProxyPort(host: string, port: number, timeoutMs: number): Promise<number | null> {
  const startedAt = Date.now();
  try {
    const socket = await connectTcp(host, port, timeoutMs);
    try {
      socket.write(`OPTIONS * HTTP/1.1\r\nHost: ${host}:${port}\r\nConnection: close\r\n\r\n`);
      const reply = await readUntil(socket, buf => (buf.length >= 8 ? 8 : -1), timeoutMs);
      const prefix = reply.head.toString('latin1');
      if (prefix.startsWith('HTTP/1.')) {
        return Math.max(1, Date.now() - startedAt);
      }
      return null;
    } finally {
      socket.destroy();
    }
  } catch {
    return null;
  }
}

/**
 * Scan loopback ports for active local HTTP or SOCKS5 proxy listeners.
 */
export async function scanLocalProxyPorts(
  ports: readonly number[] = COMMON_LOCAL_PROXY_PORTS,
  host = '127.0.0.1',
  timeoutMs = 500,
): Promise<LocalProxyCandidate[]> {
  const results = await Promise.all(
    ports.map(async (port): Promise<LocalProxyCandidate | null> => {
      const [httpLatency, socksLatency] = await Promise.all([
        probeHttpProxyPort(host, port, timeoutMs),
        probeSocks5Port(host, port, timeoutMs),
      ]);
      if (httpLatency !== null && socksLatency !== null) {
        const preferSocks = PURE_SOCKS_DEFAULT_PORTS.has(port);
        return {
          protocol: preferSocks ? 'socks5' : 'http',
          host,
          port,
          latencyMs: preferSocks ? socksLatency : httpLatency,
        };
      }
      if (httpLatency !== null) {
        return { protocol: 'http', host, port, latencyMs: httpLatency };
      }
      if (socksLatency !== null) {
        return { protocol: 'socks5', host, port, latencyMs: socksLatency };
      }
      return null;
    }),
  );
  return results.filter((entry): entry is LocalProxyCandidate => entry !== null);
}
