import { regionFromServerUrl } from '../../shared/cloud-region';

/**
 * Resolve the effective relay data-plane origin for `/api/mobile/relay/*` traffic.
 *
 * Security invariants:
 * - Only `endpoints.relayUrl` from the active control-plane `/api/client/config`
 *   is considered; device-supplied `relayBaseUrl` fields are never trusted.
 * - Credentials, non-root paths, query strings, fragments, and non-HTTPS schemes
 *   are rejected (except exact same-origin HTTP loopback `127.0.0.1` / `localhost`
 *   used by local test fixtures).
 * - Official regional cloud deployments enforce strict same-region domain
 *   allowlisting on standard port 443 (`klaus-ai.cn` / `*.klaus-ai.cn` for
 *   domestic; `klaus-ai.site` / `*.klaus-ai.site` for international), preventing
 *   cross-region routing and suffix spoofing such as `klaus-ai.cn.evil.com`.
 * - Custom HTTPS servers only accept an exact `origin` match with `accountServerUrl`.
 * - Any empty, malformed, or disallowed candidate safely falls back to `accountServerUrl`.
 */
export function resolveTrustedRelayOrigin(accountServerUrl: string, candidateRelayUrl?: unknown): string {
  const fallbackRaw = accountServerUrl.trim().replace(/\/+$/u, '');
  let server: URL;
  try {
    server = new URL(fallbackRaw);
  } catch {
    return fallbackRaw;
  }
  if ((server.protocol !== 'https:' && server.protocol !== 'http:') || server.username || server.password) {
    return fallbackRaw;
  }
  const fallbackOrigin = server.pathname === '/' && !server.search && !server.hash ? server.origin : fallbackRaw;

  if (typeof candidateRelayUrl !== 'string') return fallbackOrigin;
  const trimmedCandidate = candidateRelayUrl.trim();
  if (!trimmedCandidate) return fallbackOrigin;

  let candidate: URL;
  try {
    candidate = new URL(trimmedCandidate);
  } catch {
    return fallbackOrigin;
  }

  if (candidate.username || candidate.password) return fallbackOrigin;
  if (candidate.pathname !== '/' || candidate.search || candidate.hash) return fallbackOrigin;

  if (candidate.protocol === 'https:') {
    if (server.protocol !== 'https:') return fallbackOrigin;
    const serverRegion = regionFromServerUrl(server.origin);
    if (serverRegion !== null) {
      if (candidate.port !== '') return fallbackOrigin;
      if (regionFromServerUrl(candidate.origin) !== serverRegion) return fallbackOrigin;
      return candidate.origin;
    }
    return candidate.origin === server.origin ? candidate.origin : fallbackOrigin;
  }

  if (
    candidate.protocol === 'http:'
    && server.protocol === 'http:'
    && (server.hostname === '127.0.0.1' || server.hostname === 'localhost')
    && candidate.origin === server.origin
  ) {
    return candidate.origin;
  }

  return fallbackOrigin;
}
