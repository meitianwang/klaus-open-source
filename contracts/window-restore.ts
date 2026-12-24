// Shared contract for closed-window and built-in browser tab restoration.
// Kept runtime-neutral so main, renderer, and contract tests share exact shapes
// and clamping/sanitization rules.

export const CLOSED_WINDOW_STACK_LIMIT = 10;
export const CLOSED_BROWSER_TAB_LIMIT = 20;
export const RESTORABLE_BROWSER_TAB_LIMIT = 24;

export interface WindowBoundsSnapshot {
  x: number;
  y: number;
  width: number;
  height: number;
  maximized?: boolean;
  fullScreen?: boolean;
}

export interface DisplayWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserTabSnapshot {
  url: string;
  title: string;
  active?: boolean;
}

export interface BrowserClosedTabSnapshot {
  url: string;
  title: string;
  closedAtMs: number;
  conversationId: string;
}

export interface BrowserWindowTabState {
  conversationId: string;
  tabs: BrowserTabSnapshot[];
  closedTabs: BrowserClosedTabSnapshot[];
  visible?: boolean;
}

export interface WindowRendererStateReport {
  activeSessionId: string | null;
  workdir?: string | null;
  workspaceId?: string | null;
  sidebarCollapsed?: boolean;
  sidebarWidth?: number | null;
  rightPanelCollapsed?: boolean;
  rightPanelWidth?: number | null;
  rightPanelMode?: string | null;
  rightPanelTabs?: string[];
  draftKey?: string | null;
}

export interface ClosedWindowSnapshot {
  windowId: string;
  closedAtMs: number;
  bounds: WindowBoundsSnapshot;
  activeSessionId: string | null;
  workdir?: string | null;
  workspaceId?: string | null;
  sidebarCollapsed?: boolean;
  sidebarWidth?: number | null;
  rightPanelCollapsed?: boolean;
  rightPanelWidth?: number | null;
  rightPanelMode?: string | null;
  rightPanelTabs?: string[];
  draftKey?: string | null;
  browser?: BrowserWindowTabState | null;
}

export interface WindowRestoreBootstrap {
  windowId: string;
  activeSessionId: string | null;
  workdir?: string | null;
  workspaceId?: string | null;
  sidebarCollapsed?: boolean;
  sidebarWidth?: number | null;
  rightPanelCollapsed?: boolean;
  rightPanelWidth?: number | null;
  rightPanelMode?: string | null;
  rightPanelTabs?: string[];
  draftKey?: string | null;
  browser?: BrowserWindowTabState | null;
}

export interface WindowConsumeRestoreReply {
  bootstrap: WindowRestoreBootstrap | null;
  evictedWindowIds: string[];
}

export type ReopenClosedActionKind =
  | 'reopened-browser-tab'
  | 'reopened-window'
  | 'shown-primary'
  | 'none';

export interface ReopenClosedActionResult {
  ok: boolean;
  action: ReopenClosedActionKind;
  windowId?: string;
  tabId?: string;
  url?: string;
  error?: string;
}

const LOGICAL_WINDOW_ID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export function isValidLogicalWindowId(value: unknown): value is string {
  return typeof value === 'string' && LOGICAL_WINDOW_ID_RE.test(value);
}

/**
 * Only http(s) URLs are restorable into the built-in browser.
 * Rejects empty strings, about:blank, file:, javascript:, data:, chrome:, etc.
 */
export function sanitizeRestorableBrowserUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 8192) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function sanitizeConversationId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256) return null;
  return trimmed;
}

function boundedString(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLength);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function sanitizeWindowRendererStateReport(value: unknown): WindowRendererStateReport | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const activeSessionId = row.activeSessionId === null
    ? null
    : boundedString(row.activeSessionId, 256);
  if (row.activeSessionId !== null && row.activeSessionId !== undefined && activeSessionId === null) {
    return null;
  }
  const sidebarWidth = row.sidebarWidth === null || row.sidebarWidth === undefined
    ? null
    : finiteNumber(row.sidebarWidth);
  const rightPanelWidth = row.rightPanelWidth === null || row.rightPanelWidth === undefined
    ? null
    : finiteNumber(row.rightPanelWidth);
  const rightPanelTabs = Array.isArray(row.rightPanelTabs)
    ? row.rightPanelTabs
        .map(item => boundedString(item, 128))
        .filter((item): item is string => item !== null)
        .slice(0, 32)
    : undefined;
  return {
    activeSessionId,
    workdir: boundedString(row.workdir, 2048),
    workspaceId: boundedString(row.workspaceId, 256),
    ...(typeof row.sidebarCollapsed === 'boolean' ? { sidebarCollapsed: row.sidebarCollapsed } : {}),
    ...(sidebarWidth !== null ? { sidebarWidth: Math.round(sidebarWidth) } : { sidebarWidth: null }),
    ...(typeof row.rightPanelCollapsed === 'boolean' ? { rightPanelCollapsed: row.rightPanelCollapsed } : {}),
    ...(rightPanelWidth !== null ? { rightPanelWidth: Math.round(rightPanelWidth) } : { rightPanelWidth: null }),
    rightPanelMode: boundedString(row.rightPanelMode, 64),
    ...(rightPanelTabs ? { rightPanelTabs } : {}),
    draftKey: boundedString(row.draftKey, 512),
  };
}

export function sanitizeBrowserWindowTabState(value: unknown): BrowserWindowTabState | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const conversationId = sanitizeConversationId(row.conversationId);
  if (!conversationId) return null;

  const tabs: BrowserTabSnapshot[] = [];
  if (Array.isArray(row.tabs)) {
    for (const raw of row.tabs) {
      if (tabs.length >= RESTORABLE_BROWSER_TAB_LIMIT) break;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const entry = raw as Record<string, unknown>;
      const url = sanitizeRestorableBrowserUrl(entry.url);
      if (!url) continue;
      const title = typeof entry.title === 'string' ? entry.title.trim().slice(0, 512) : '';
      tabs.push({
        url,
        title: title || url,
        ...(entry.active === true ? { active: true } : {}),
      });
    }
  }

  const closedTabs: BrowserClosedTabSnapshot[] = [];
  if (Array.isArray(row.closedTabs)) {
    for (const raw of row.closedTabs) {
      if (closedTabs.length >= CLOSED_BROWSER_TAB_LIMIT) break;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const entry = raw as Record<string, unknown>;
      const url = sanitizeRestorableBrowserUrl(entry.url);
      if (!url) continue;
      const entryConv = sanitizeConversationId(entry.conversationId);
      // Enforce strict per-conversation partition boundary.
      if (entryConv && entryConv !== conversationId) continue;
      const title = typeof entry.title === 'string' ? entry.title.trim().slice(0, 512) : '';
      const closedAtMs = finiteNumber(entry.closedAtMs);
      closedTabs.push({
        url,
        title: title || url,
        closedAtMs: closedAtMs !== null && closedAtMs > 0 ? Math.round(closedAtMs) : 0,
        conversationId,
      });
    }
  }

  if (tabs.length === 0 && closedTabs.length === 0) return null;
  return {
    conversationId,
    tabs,
    closedTabs,
    ...(typeof row.visible === 'boolean' ? { visible: row.visible } : {}),
  };
}

export function sanitizeWindowBounds(value: unknown): WindowBoundsSnapshot | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const x = finiteNumber(row.x);
  const y = finiteNumber(row.y);
  const width = finiteNumber(row.width);
  const height = finiteNumber(row.height);
  if (x === null || y === null || width === null || height === null) return null;
  if (width <= 0 || height <= 0) return null;
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
    ...(row.maximized === true ? { maximized: true } : {}),
    ...(row.fullScreen === true ? { fullScreen: true } : {}),
  };
}

function intersectionArea(a: DisplayWorkArea, b: DisplayWorkArea): number {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right <= left || bottom <= top) return 0;
  return (right - left) * (bottom - top);
}

/**
 * Clamp saved window bounds to the best matching available display work area.
 * When the saved rectangle lies entirely off-screen (e.g. a disconnected external
 * monitor), it is brought safely onto the primary display (`displays[0]`).
 */
export function clampWindowBoundsToDisplays(
  bounds: WindowBoundsSnapshot,
  displays: readonly DisplayWorkArea[],
  minSize: { width: number; height: number } = { width: 480, height: 600 },
): WindowBoundsSnapshot {
  const validDisplays = displays.filter(
    d => Number.isFinite(d.x) && Number.isFinite(d.y) && Number.isFinite(d.width) && Number.isFinite(d.height) && d.width > 0 && d.height > 0,
  );
  if (validDisplays.length === 0) {
    return {
      ...bounds,
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.max(minSize.width, Math.round(bounds.width)),
      height: Math.max(minSize.height, Math.round(bounds.height)),
    };
  }

  let target = validDisplays[0]!;
  let bestArea = 0;
  for (const area of validDisplays) {
    const overlap = intersectionArea(bounds, area);
    if (overlap > bestArea) {
      bestArea = overlap;
      target = area;
    }
  }

  const effectiveMinW = Math.min(minSize.width, Math.max(1, Math.round(target.width)));
  const effectiveMinH = Math.min(minSize.height, Math.max(1, Math.round(target.height)));
  const width = Math.min(Math.round(target.width), Math.max(effectiveMinW, Math.round(bounds.width)));
  const height = Math.min(Math.round(target.height), Math.max(effectiveMinH, Math.round(bounds.height)));

  let x = Math.round(bounds.x);
  let y = Math.round(bounds.y);
  if (bestArea === 0) {
    // Disconnected monitor or completely off-screen: center safely on primary workArea.
    x = Math.round(target.x + (target.width - width) / 2);
    y = Math.round(target.y + (target.height - height) / 2);
  } else {
    const minX = Math.round(target.x);
    const maxX = Math.round(target.x + target.width - width);
    const minY = Math.round(target.y);
    const maxY = Math.round(target.y + target.height - height);
    x = Math.min(Math.max(x, minX), Math.max(minX, maxX));
    y = Math.min(Math.max(y, minY), Math.max(minY, maxY));
  }

  return {
    x,
    y,
    width,
    height,
    ...(bounds.maximized === true ? { maximized: true } : {}),
    ...(bounds.fullScreen === true ? { fullScreen: true } : {}),
  };
}

export function sanitizeClosedWindowSnapshot(value: unknown): ClosedWindowSnapshot | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (!isValidLogicalWindowId(row.windowId)) return null;
  const bounds = sanitizeWindowBounds(row.bounds);
  if (!bounds) return null;
  const report = sanitizeWindowRendererStateReport(row) ?? { activeSessionId: null };
  const closedAtMs = finiteNumber(row.closedAtMs);
  const browser = row.browser ? sanitizeBrowserWindowTabState(row.browser) : null;
  return {
    windowId: row.windowId,
    closedAtMs: closedAtMs !== null && closedAtMs > 0 ? Math.round(closedAtMs) : Date.now(),
    bounds,
    ...report,
    ...(browser ? { browser } : {}),
  };
}
