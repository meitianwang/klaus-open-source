import {
  CODEX_REALTIME_SOURCE_ID,
  type PetRealtimeOptions,
} from '../../contracts/desktop-pet-voice';
import type { ScreenRealtimeProtocol } from '../app/screen-realtime-session';

/** Map an active logged-in source to its own same-source realtime capability without cross-source switching. */
export function resolveSameSourceRealtimeProvider(
  configuredProvider?: string | null,
  activeAuthSource?: string | null,
): string | undefined {
  const explicit = typeof configuredProvider === 'string' ? configuredProvider.trim() : '';
  if (explicit) return explicit;
  const active = typeof activeAuthSource === 'string' ? activeAuthSource.trim().toLowerCase() : '';
  if (active === 'codex') return CODEX_REALTIME_SOURCE_ID;
  if (active === 'zhipu') return 'subscription:zhipu';
  if (active === 'qoder') return 'subscription:qoder';
  return undefined;
}

/** An idle companion follows its own selection, then the visible main conversation. */
export function petVoiceTarget(
  explicit?: string,
  companion?: string | null,
  main?: string | null,
): string | undefined {
  return explicit ?? companion ?? main ?? undefined;
}

export async function petRealtimeSourceOptions(
  deps: {
    capabilities(sourceId: string): Promise<Partial<PetRealtimeOptions>>;
    log(error: unknown): void;
  },
  sourceId?: string,
  sessionId?: string,
): Promise<PetRealtimeOptions> {
  const selected = sourceId ?? '';
  const base: PetRealtimeOptions = {
    available: false,
    sourceId: selected,
    protocol: 'public',
    transcriptSource: 'peer',
    voices: [],
    ...(sessionId ? { targetSessionId: sessionId } : {}),
  };
  try {
    if (!selected) return { ...base, reason: 'realtime-source-not-configured' };
    const subscription = selected === CODEX_REALTIME_SOURCE_ID;
    return {
      ...base,
      sourceId: selected,
      protocol: subscription ? 'frameless' : 'public',
      transcriptSource: subscription ? 'engine' : 'peer',
      ...(await deps.capabilities(selected)),
    };
  } catch (error) {
    deps.log(error);
    return { ...base, sourceId: selected, reason: 'realtime-source-unavailable' };
  }
}

export type ScreenRealtimeTier0Protocol = ScreenRealtimeProtocol;

/**
 * Only `screen-rtc` is enabled by default in Phase 0.
 * Phase 1 (`gemini-live`) and Phase 2 (`qwen-omni-realtime`) activate automatically
 * once their respective `ScreenRealtimeSession` implementations register in `runtime.ts`.
 */
export const DEFAULT_ENABLED_SCREEN_TIER0_PROTOCOLS: readonly ScreenRealtimeTier0Protocol[] = [
  'screen-rtc',
];

export type ScreenRealtimeTier0Variant =
  | 'codex-webrtc'
  | 'gemini-developer-api'
  | 'vertex-ai'
  | 'dashscope-cn'
  | 'dashscope-intl'
  | 'qwencloud';

export type ScreenRealtimeFallbackReason =
  | 'platform-unsupported'
  | 'companion-disabled'
  | 'explicit-non-tier0-provider'
  | 'source-not-tier0'
  | 'antigravity-oauth-unsupported'
  | 'qwenwork-oauth-unsupported'
  | 'bailian-token-plan-tier1-reserved'
  | 'missing-credential'
  | 'unsupported-custom-endpoint'
  | 'vertex-missing-region-or-project'
  | 'protocol-not-enabled';

export interface ScreenRealtimeGeminiSourceSnapshot {
  configured: boolean;
  apiBase?: string;
}

export interface ScreenRealtimeCustomProviderSnapshot {
  id: string;
  provider?: string;
  model?: string;
  baseUrl?: string;
  isDefault?: boolean;
  default?: boolean;
  hasCredential?: boolean;
  apiKeyPrefix?: string;
  workspaceId?: string;
  projectId?: string;
  location?: string;
  hasVertexOAuthOrAdc?: boolean;
}

export interface ScreenRealtimeBailianPaygAuthorization {
  authorized: boolean;
  customProviderId?: string;
  hasCredential?: boolean;
  apiKeyPrefix?: string;
  baseUrl?: string;
  workspaceId?: string;
}

export interface ScreenRealtimeTier0RouteInput {
  configuredRealtimeProvider?: string | null;
  activeAuthSource?: string | null;
  activeModelSelection?: string | null;
  nativePanelAvailable?: boolean;
  companionEnabled?: boolean;
  geminiSource?: ScreenRealtimeGeminiSourceSnapshot;
  customProviders?: readonly ScreenRealtimeCustomProviderSnapshot[];
  defaultBailianWorkspaceId?: string | null;
  bailianPaygAuthorization?: ScreenRealtimeBailianPaygAuthorization;
  enabledProtocols?:
    | ReadonlySet<ScreenRealtimeTier0Protocol>
    | readonly ScreenRealtimeTier0Protocol[];
}

export interface ScreenRealtimeTier0Route {
  tier: 'tier0' | 'fallback';
  active: boolean;
  protocol?: ScreenRealtimeTier0Protocol;
  variant?: ScreenRealtimeTier0Variant;
  source?: string;
  modelProviderId?: string;
  workspaceId?: string;
  projectId?: string;
  location?: string;
  recommendedModel?: string;
  fallbackReason?: ScreenRealtimeFallbackReason;
}

export function isBailianTokenPlanKey(apiKeyOrPrefix?: string | null): boolean {
  if (typeof apiKeyOrPrefix !== 'string') return false;
  return apiKeyOrPrefix.trim().toLowerCase().startsWith('sk-sp-');
}

function parseHttpsHostnameAndPath(
  rawUrl?: string | null,
): { hostname: string; pathname: string } | undefined {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return undefined;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'wss:') return undefined;
    return {
      hostname: parsed.hostname.toLowerCase(),
      pathname: parsed.pathname,
    };
  } catch {
    return undefined;
  }
}

export function isOfficialGeminiLiveEndpoint(baseUrl?: string | null): boolean {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) return true;
  const parsed = parseHttpsHostnameAndPath(baseUrl);
  if (!parsed) return false;
  if (parsed.hostname !== 'generativelanguage.googleapis.com') return false;
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return (
    cleanPath === ''
    || cleanPath === '/v1'
    || cleanPath === '/v1beta'
    || cleanPath === '/v1alpha'
    || cleanPath === '/v1beta/openai'
  );
}

const VERTEX_PROJECT_PATTERN = /^[a-z][a-z0-9-]{4,29}$/i;
const VERTEX_REGION_PATTERN = /^[a-z]+-[a-z]+\d+$/i;

export function classifyVertexLiveEndpoint(
  entry: Pick<
    ScreenRealtimeCustomProviderSnapshot,
    'provider' | 'baseUrl' | 'projectId' | 'location' | 'hasVertexOAuthOrAdc'
  >,
):
  | {
      matched: true;
      ok: true;
      projectId: string;
      location: string;
    }
  | {
      matched: true;
      ok: false;
      fallbackReason: 'vertex-missing-region-or-project';
    }
  | { matched: false } {
  const provider = (entry.provider ?? '').trim().toLowerCase();
  const parsed = parseHttpsHostnameAndPath(entry.baseUrl);
  const host = parsed?.hostname ?? '';
  const isVertexHost =
    host === 'aiplatform.googleapis.com' || host.endsWith('-aiplatform.googleapis.com');
  if (provider !== 'vertex' && !isVertexHost) {
    return { matched: false };
  }

  const hostRegion = host.endsWith('-aiplatform.googleapis.com')
    ? host.slice(0, -'-aiplatform.googleapis.com'.length)
    : undefined;
  const pathMatch = parsed?.pathname.match(
    /\/projects\/([^/]+)\/locations\/([^/]+)/i,
  );
  const projectId = (entry.projectId ?? pathMatch?.[1] ?? '').trim();
  const location = (entry.location ?? pathMatch?.[2] ?? hostRegion ?? '').trim().toLowerCase();

  if (
    !projectId
    || !VERTEX_PROJECT_PATTERN.test(projectId)
    || !location
    || location === 'global'
    || !VERTEX_REGION_PATTERN.test(location)
    || entry.hasVertexOAuthOrAdc !== true
  ) {
    return {
      matched: true,
      ok: false,
      fallbackReason: 'vertex-missing-region-or-project',
    };
  }

  return {
    matched: true,
    ok: true,
    projectId,
    location,
  };
}

const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$/;

function sanitizeWorkspaceId(raw?: string | null): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'token-plan') return undefined;
  return WORKSPACE_ID_PATTERN.test(trimmed) ? trimmed : undefined;
}

export function classifyQwenOmniEndpoint(options: {
  provider?: string;
  baseUrl?: string | null;
  apiKeyPrefix?: string | null;
  workspaceId?: string | null;
}):
  | {
      matched: true;
      ok: true;
      variant: 'dashscope-cn' | 'dashscope-intl' | 'qwencloud';
      workspaceId?: string;
      recommendedModel:
        | 'qwen3.8-omni-flash-realtime'
        | 'qwen3.5-omni-plus-realtime';
    }
  | {
      matched: true;
      ok: false;
      fallbackReason: 'bailian-token-plan-tier1-reserved';
    }
  | { matched: false } {
  const provider = (options.provider ?? '').trim().toLowerCase();
  const rawUrl = typeof options.baseUrl === 'string' ? options.baseUrl.trim() : '';
  const explicitWorkspaceId = sanitizeWorkspaceId(options.workspaceId);

  if (isBailianTokenPlanKey(options.apiKeyPrefix)) {
    return {
      matched: true,
      ok: false,
      fallbackReason: 'bailian-token-plan-tier1-reserved',
    };
  }

  if (!rawUrl) {
    if (provider === 'bailian' || provider === 'dashscope') {
      return {
        matched: true,
        ok: true,
        variant: 'dashscope-cn',
        ...(explicitWorkspaceId ? { workspaceId: explicitWorkspaceId } : {}),
        recommendedModel: explicitWorkspaceId
          ? 'qwen3.8-omni-flash-realtime'
          : 'qwen3.5-omni-plus-realtime',
      };
    }
    return { matched: false };
  }

  const parsed = parseHttpsHostnameAndPath(rawUrl);
  if (!parsed) return { matched: false };
  const { hostname, pathname } = parsed;

  if (
    hostname.startsWith('token-plan.')
    || pathname.toLowerCase().includes('/coding-plan')
  ) {
    return {
      matched: true,
      ok: false,
      fallbackReason: 'bailian-token-plan-tier1-reserved',
    };
  }

  // QwenCloud international pay-as-you-go (`*.maas.qwencloudapi.com`)
  if (
    hostname === 'maas.qwencloudapi.com'
    || hostname.endsWith('.maas.qwencloudapi.com')
  ) {
    return {
      matched: true,
      ok: true,
      variant: 'qwencloud',
      ...(explicitWorkspaceId ? { workspaceId: explicitWorkspaceId } : {}),
      recommendedModel: 'qwen3.8-omni-flash-realtime',
    };
  }

  // DashScope domestic (`dashscope.aliyuncs.com`)
  if (hostname === 'dashscope.aliyuncs.com') {
    return {
      matched: true,
      ok: true,
      variant: 'dashscope-cn',
      ...(explicitWorkspaceId ? { workspaceId: explicitWorkspaceId } : {}),
      recommendedModel: explicitWorkspaceId
        ? 'qwen3.8-omni-flash-realtime'
        : 'qwen3.5-omni-plus-realtime',
    };
  }

  // DashScope international (`dashscope-intl.aliyuncs.com`)
  if (hostname === 'dashscope-intl.aliyuncs.com') {
    return {
      matched: true,
      ok: true,
      variant: 'dashscope-intl',
      ...(explicitWorkspaceId ? { workspaceId: explicitWorkspaceId } : {}),
      recommendedModel: explicitWorkspaceId
        ? 'qwen3.8-omni-flash-realtime'
        : 'qwen3.5-omni-plus-realtime',
    };
  }

  // Workspace-scoped MaaS (`{WorkspaceId}.cn-beijing.maas.aliyuncs.com` / `{WorkspaceId}.ap-southeast-1.maas.aliyuncs.com`)
  if (hostname.endsWith('.maas.aliyuncs.com')) {
    const prefix = hostname.slice(0, -'.maas.aliyuncs.com'.length);
    const parts = prefix.split('.').filter(Boolean);
    const regionPart = parts[parts.length - 1] ?? '';
    const hostWorkspaceId =
      parts.length >= 2 ? sanitizeWorkspaceId(parts[0]) : undefined;
    const workspaceId = hostWorkspaceId ?? explicitWorkspaceId;
    const isIntl = regionPart.startsWith('ap-') || regionPart.startsWith('us-') || regionPart.startsWith('eu-');
    return {
      matched: true,
      ok: true,
      variant: isIntl ? 'dashscope-intl' : 'dashscope-cn',
      ...(workspaceId ? { workspaceId } : {}),
      recommendedModel: workspaceId
        ? 'qwen3.8-omni-flash-realtime'
        : 'qwen3.5-omni-plus-realtime',
    };
  }

  return { matched: false };
}

function finalizeCandidateRoute(
  candidate: Omit<ScreenRealtimeTier0Route, 'tier' | 'active' | 'fallbackReason'> & {
    protocol: ScreenRealtimeTier0Protocol;
  },
  enabledSet: ReadonlySet<ScreenRealtimeTier0Protocol>,
): ScreenRealtimeTier0Route {
  if (!enabledSet.has(candidate.protocol)) {
    return {
      ...candidate,
      tier: 'fallback',
      active: false,
      fallbackReason: 'protocol-not-enabled',
    };
  }
  return {
    ...candidate,
    tier: 'tier0',
    active: true,
  };
}

function classifyCustomProviderEntry(
  entry: ScreenRealtimeCustomProviderSnapshot | undefined,
  defaultBailianWorkspaceId: string | null | undefined,
  enabledSet: ReadonlySet<ScreenRealtimeTier0Protocol>,
): ScreenRealtimeTier0Route {
  if (!entry || entry.hasCredential === false) {
    return {
      tier: 'fallback',
      active: false,
      source: 'custom',
      ...(entry?.id ? { modelProviderId: entry.id } : {}),
      fallbackReason: 'missing-credential',
    };
  }

  const provider = (entry.provider ?? '').trim().toLowerCase();
  const baseUrl = typeof entry.baseUrl === 'string' ? entry.baseUrl.trim() : '';

  // 1. Regional Vertex AI check (`provider === 'vertex'` or `*-aiplatform.googleapis.com`)
  const vertex = classifyVertexLiveEndpoint(entry);
  if (vertex.matched) {
    if (!vertex.ok) {
      return {
        tier: 'fallback',
        active: false,
        source: 'custom',
        modelProviderId: entry.id,
        fallbackReason: vertex.fallbackReason,
      };
    }
    return finalizeCandidateRoute(
      {
        protocol: 'gemini-live',
        variant: 'vertex-ai',
        source: 'custom',
        modelProviderId: entry.id,
        projectId: vertex.projectId,
        location: vertex.location,
        recommendedModel: 'gemini-3.8-live',
      },
      enabledSet,
    );
  }

  // 2. Official Google / Gemini Developer API
  const parsedUrl = parseHttpsHostnameAndPath(baseUrl);
  const isOfficialGoogleHost =
    parsedUrl?.hostname === 'generativelanguage.googleapis.com';
  if (provider === 'gemini' || provider === 'google' || isOfficialGoogleHost) {
    if (!isOfficialGeminiLiveEndpoint(baseUrl)) {
      return {
        tier: 'fallback',
        active: false,
        source: 'custom',
        modelProviderId: entry.id,
        fallbackReason: 'unsupported-custom-endpoint',
      };
    }
    return finalizeCandidateRoute(
      {
        protocol: 'gemini-live',
        variant: 'gemini-developer-api',
        source: 'custom',
        modelProviderId: entry.id,
        recommendedModel: 'gemini-4-live',
      },
      enabledSet,
    );
  }

  // 3. Pay-as-you-go DashScope / MaaS / QwenCloud
  const qwen = classifyQwenOmniEndpoint({
    provider,
    baseUrl,
    apiKeyPrefix: entry.apiKeyPrefix,
    workspaceId: entry.workspaceId ?? defaultBailianWorkspaceId,
  });
  if (qwen.matched) {
    if (!qwen.ok) {
      return {
        tier: 'fallback',
        active: false,
        source: 'custom',
        modelProviderId: entry.id,
        fallbackReason: qwen.fallbackReason,
      };
    }
    return finalizeCandidateRoute(
      {
        protocol: 'qwen-omni-realtime',
        variant: qwen.variant,
        source: 'custom',
        modelProviderId: entry.id,
        ...(qwen.workspaceId ? { workspaceId: qwen.workspaceId } : {}),
        recommendedModel: qwen.recommendedModel,
      },
      enabledSet,
    );
  }

  return {
    tier: 'fallback',
    active: false,
    source: 'custom',
    modelProviderId: entry.id,
    fallbackReason: 'unsupported-custom-endpoint',
  };
}

function selectActiveCustomProvider(
  customProviders: readonly ScreenRealtimeCustomProviderSnapshot[] | undefined,
  activeModelSelection?: string | null,
): ScreenRealtimeCustomProviderSnapshot | undefined {
  if (!customProviders || customProviders.length === 0) return undefined;
  const selection =
    typeof activeModelSelection === 'string' ? activeModelSelection.trim() : '';
  if (selection.startsWith('custom:')) {
    const id = selection.slice('custom:'.length).trim();
    if (id) {
      return customProviders.find(item => item.id === id);
    }
  }
  return (
    customProviders.find(item => item.isDefault === true || item.default === true)
    ?? (customProviders.length === 1 ? customProviders[0] : undefined)
  );
}

/**
 * Classifies the multi-source Tier 0 live screen collaboration route while
 * enforcing strict same-source boundaries and safe fallback to Tier 1 / Tier 2
 * whenever credentials are absent, endpoints are unsupported, or a protocol
 * transport has not yet been registered at runtime.
 */
export function resolveScreenRealtimeTier0Route(
  input: ScreenRealtimeTier0RouteInput,
): ScreenRealtimeTier0Route {
  if (input.nativePanelAvailable === false) {
    return {
      tier: 'fallback',
      active: false,
      fallbackReason: 'platform-unsupported',
    };
  }
  if (input.companionEnabled === false) {
    return {
      tier: 'fallback',
      active: false,
      fallbackReason: 'companion-disabled',
    };
  }

  const enabledSet: ReadonlySet<ScreenRealtimeTier0Protocol> =
    input.enabledProtocols instanceof Set
      ? input.enabledProtocols
      : new Set(
          Array.isArray(input.enabledProtocols)
            ? input.enabledProtocols
            : DEFAULT_ENABLED_SCREEN_TIER0_PROTOCOLS,
        );

  const explicit =
    typeof input.configuredRealtimeProvider === 'string'
      ? input.configuredRealtimeProvider.trim()
      : '';

  const evaluateNamedSource = (source: string): ScreenRealtimeTier0Route => {
    switch (source) {
      case 'codex':
        return finalizeCandidateRoute(
          {
            protocol: 'screen-rtc',
            variant: 'codex-webrtc',
            source: 'codex',
            recommendedModel: 'sd-fast',
          },
          enabledSet,
        );

      case 'gemini': {
        if (!input.geminiSource || input.geminiSource.configured !== true) {
          return {
            tier: 'fallback',
            active: false,
            source: 'gemini',
            fallbackReason: 'missing-credential',
          };
        }
        if (!isOfficialGeminiLiveEndpoint(input.geminiSource.apiBase)) {
          return {
            tier: 'fallback',
            active: false,
            source: 'gemini',
            fallbackReason: 'unsupported-custom-endpoint',
          };
        }
        return finalizeCandidateRoute(
          {
            protocol: 'gemini-live',
            variant: 'gemini-developer-api',
            source: 'gemini',
            recommendedModel: 'gemini-4-live',
          },
          enabledSet,
        );
      }

      case 'custom': {
        const entry = selectActiveCustomProvider(
          input.customProviders,
          input.activeModelSelection,
        );
        return classifyCustomProviderEntry(
          entry,
          input.defaultBailianWorkspaceId,
          enabledSet,
        );
      }

      case 'bailian': {
        const payg = input.bailianPaygAuthorization;
        if (payg?.authorized === true) {
          if (payg.customProviderId) {
            const target = input.customProviders?.find(
              item => item.id === payg.customProviderId,
            );
            const resolved = classifyCustomProviderEntry(
              target,
              payg.workspaceId ?? input.defaultBailianWorkspaceId,
              enabledSet,
            );
            return { ...resolved, source: 'bailian' };
          }
          if (payg.hasCredential === false) {
            return {
              tier: 'fallback',
              active: false,
              source: 'bailian',
              fallbackReason: 'missing-credential',
            };
          }
          const qwen = classifyQwenOmniEndpoint({
            provider: 'bailian',
            baseUrl: payg.baseUrl,
            apiKeyPrefix: payg.apiKeyPrefix,
            workspaceId: payg.workspaceId ?? input.defaultBailianWorkspaceId,
          });
          if (qwen.matched && qwen.ok) {
            return finalizeCandidateRoute(
              {
                protocol: 'qwen-omni-realtime',
                variant: qwen.variant,
                source: 'bailian',
                ...(qwen.workspaceId ? { workspaceId: qwen.workspaceId } : {}),
                recommendedModel: qwen.recommendedModel,
              },
              enabledSet,
            );
          }
        }
        // Token Plan (`sk-sp-*`) does not force-connect Qwen-Omni-Realtime; reserved for Tier 1 / Tier 2.
        return {
          tier: 'fallback',
          active: false,
          source: 'bailian',
          fallbackReason: 'bailian-token-plan-tier1-reserved',
        };
      }

      case 'antigravity':
        return {
          tier: 'fallback',
          active: false,
          source: 'antigravity',
          fallbackReason: 'antigravity-oauth-unsupported',
        };

      case 'qwenwork':
        return {
          tier: 'fallback',
          active: false,
          source: 'qwenwork',
          fallbackReason: 'qwenwork-oauth-unsupported',
        };

      default:
        return {
          tier: 'fallback',
          active: false,
          ...(source ? { source } : {}),
          fallbackReason: 'source-not-tier0',
        };
    }
  };

  if (explicit) {
    if (explicit === CODEX_REALTIME_SOURCE_ID) {
      return evaluateNamedSource('codex');
    }
    if (explicit === 'subscription:gemini' || explicit === 'source:gemini') {
      return evaluateNamedSource('gemini');
    }
    if (explicit === 'subscription:bailian' || explicit === 'source:bailian') {
      return evaluateNamedSource('bailian');
    }
    if (explicit === 'subscription:antigravity') {
      return evaluateNamedSource('antigravity');
    }
    if (explicit === 'subscription:qwenwork') {
      return evaluateNamedSource('qwenwork');
    }
    if (explicit.startsWith('subscription:')) {
      return {
        tier: 'fallback',
        active: false,
        fallbackReason: 'explicit-non-tier0-provider',
      };
    }
    const explicitEntry = input.customProviders?.find(item => item.id === explicit);
    if (!explicitEntry) {
      return {
        tier: 'fallback',
        active: false,
        modelProviderId: explicit,
        fallbackReason: 'explicit-non-tier0-provider',
      };
    }
    return classifyCustomProviderEntry(
      explicitEntry,
      input.defaultBailianWorkspaceId,
      enabledSet,
    );
  }

  const activeSource =
    typeof input.activeAuthSource === 'string'
      ? input.activeAuthSource.trim().toLowerCase()
      : '';
  return evaluateNamedSource(activeSource);
}
