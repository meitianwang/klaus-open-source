import { formatQuoteChipLabel, type QuoteSourceMetadata } from './selected-text-envelope';

export const BROWSER_ELEMENT_PICKER_CHANNELS = {
  control: 'klaus:browser:element-picker:control',
  event: 'klaus:browser:element-picker:event',
} as const;

export const BROWSER_ELEMENT_PICKER_LIMITS = {
  maxUrlChars: 2048,
  maxTitleChars: 240,
  maxTagNameChars: 64,
  maxElementLabelChars: 80,
  maxSelectorChars: 320,
  maxDomPathChars: 360,
  maxSectionChars: 160,
  maxRoleChars: 64,
  maxAccessibleNameChars: 200,
  maxTextPreviewChars: 400,
  maxHtmlPreviewChars: 500,
  maxCoordinateAbs: 100_000,
} as const;

export interface BrowserElementRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserElementViewport {
  width: number;
  height: number;
}

export interface PickedBrowserElement {
  url: string;
  title: string;
  tagName: string;
  elementLabel: string;
  selector: string;
  domPath: string;
  section?: string;
  role?: string;
  accessibleName?: string;
  textPreview?: string;
  htmlPreview?: string;
  rect: BrowserElementRect;
  viewport?: BrowserElementViewport;
}

export interface PickedBrowserElementEvent extends PickedBrowserElement {
  id: string;
  sessionId: string;
}

export interface BrowserElementPickerControlMessage {
  active: boolean;
  token?: string;
  hintText?: string;
}

export type BrowserElementPickerPreloadEvent =
  | { type: 'picked'; token: string; element: unknown }
  | { type: 'cancelled'; token: string; reason?: string };

export interface FormattedPickedBrowserElementReference {
  text: string;
  source: QuoteSourceMetadata;
  previewText: string;
}

const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g;
const TAG_NAME_RE = /^[a-z][a-z0-9._-]{0,63}$/;
const ALLOWED_PAGE_PROTOCOLS = new Set(['http:', 'https:', 'file:', 'about:']);

function ownProperty(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function stripControlChars(input: string): string {
  return input.replace(CONTROL_CHARS_RE, ' ');
}

function sanitizeSingleLine(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  const cleaned = stripControlChars(value).replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function sanitizeTextExcerpt(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  const normalized = value
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL_CHARS_RE, ' ')
    .split('\n')
    .map(line => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .trim();
  if (!normalized) return '';
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/**
 * Sanitizes an outer-tag HTML summary from an untrusted webpage:
 * - collapses to a single line and strips control characters,
 * - removes inline event handler attributes (`on*=`), `javascript:` URLs,
 *   and input `value="..."` attributes so credential or token values never cross,
 * - neutralizes closing envelope sequences, and enforces a strict character cap.
 */
export function sanitizeElementHtmlPreview(value: unknown): string {
  if (typeof value !== 'string') return '';
  let cleaned = stripControlChars(value).replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  cleaned = cleaned
    .replace(/\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\s+value\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src|action|formaction)\s*=\s*(?:"\s*javascript:[^"]*"|'\s*javascript:[^']*'|javascript:[^\s>]+)/gi, '$1=""')
    .replace(/<\/context>/gi, '<\\/context>');
  if (cleaned.length > BROWSER_ELEMENT_PICKER_LIMITS.maxHtmlPreviewChars) {
    cleaned = `${cleaned.slice(0, BROWSER_ELEMENT_PICKER_LIMITS.maxHtmlPreviewChars - 1).trimEnd()}…`;
  }
  return cleaned;
}

/**
 * Normalizes the authoritative page URL read from Electron's `WebContents`,
 * rejecting unsupported protocols and stripping embedded URL credentials.
 */
export function sanitizePickerPageUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string') return 'about:blank';
  const trimmed = stripControlChars(rawUrl).trim();
  if (!trimmed) return 'about:blank';
  try {
    const parsed = new URL(trimmed);
    if (!ALLOWED_PAGE_PROTOCOLS.has(parsed.protocol)) return 'about:blank';
    if (parsed.username || parsed.password) {
      parsed.username = '';
      parsed.password = '';
    }
    const serialized = parsed.toString();
    return serialized.length <= BROWSER_ELEMENT_PICKER_LIMITS.maxUrlChars
      ? serialized
      : serialized.slice(0, BROWSER_ELEMENT_PICKER_LIMITS.maxUrlChars);
  } catch {
    return 'about:blank';
  }
}

function clampCoordinate(value: unknown, min: number, max: number): number {
  const num = typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(num)) return 0;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function sanitizeRect(raw: unknown): BrowserElementRect {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  const rec = raw as Record<string, unknown>;
  const bound = BROWSER_ELEMENT_PICKER_LIMITS.maxCoordinateAbs;
  return {
    x: clampCoordinate(ownProperty(rec, 'x'), -bound, bound),
    y: clampCoordinate(ownProperty(rec, 'y'), -bound, bound),
    width: clampCoordinate(ownProperty(rec, 'width'), 0, bound),
    height: clampCoordinate(ownProperty(rec, 'height'), 0, bound),
  };
}

function sanitizeViewport(raw: unknown): BrowserElementViewport | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const bound = BROWSER_ELEMENT_PICKER_LIMITS.maxCoordinateAbs;
  const width = clampCoordinate(ownProperty(rec, 'width'), 0, bound);
  const height = clampCoordinate(ownProperty(rec, 'height'), 0, bound);
  if (width <= 0 || height <= 0) return undefined;
  return { width, height };
}

/**
 * Validates and bounds an untrusted element payload received from the browser
 * preload world, substituting host-authoritative page URL and title.
 */
export function sanitizePickedBrowserElement(
  raw: unknown,
  pageContext: { url: unknown; title: unknown },
): PickedBrowserElement | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;

  const rawTag = typeof ownProperty(record, 'tagName') === 'string'
    ? (ownProperty(record, 'tagName') as string).trim().toLowerCase()
    : '';
  if (!TAG_NAME_RE.test(rawTag)) return null;

  const url = sanitizePickerPageUrl(pageContext.url);
  const title = sanitizeSingleLine(pageContext.title, BROWSER_ELEMENT_PICKER_LIMITS.maxTitleChars);
  const elementLabel = sanitizeSingleLine(
    ownProperty(record, 'elementLabel'),
    BROWSER_ELEMENT_PICKER_LIMITS.maxElementLabelChars,
  ) || rawTag;
  const selector = sanitizeSingleLine(
    ownProperty(record, 'selector'),
    BROWSER_ELEMENT_PICKER_LIMITS.maxSelectorChars,
  ) || rawTag;
  const domPath = sanitizeSingleLine(
    ownProperty(record, 'domPath'),
    BROWSER_ELEMENT_PICKER_LIMITS.maxDomPathChars,
  ) || selector;

  const section = sanitizeSingleLine(
    ownProperty(record, 'section'),
    BROWSER_ELEMENT_PICKER_LIMITS.maxSectionChars,
  );
  const role = sanitizeSingleLine(
    ownProperty(record, 'role'),
    BROWSER_ELEMENT_PICKER_LIMITS.maxRoleChars,
  );
  const accessibleName = sanitizeSingleLine(
    ownProperty(record, 'accessibleName'),
    BROWSER_ELEMENT_PICKER_LIMITS.maxAccessibleNameChars,
  );
  const textPreview = sanitizeTextExcerpt(
    ownProperty(record, 'textPreview'),
    BROWSER_ELEMENT_PICKER_LIMITS.maxTextPreviewChars,
  );
  const htmlPreview = sanitizeElementHtmlPreview(ownProperty(record, 'htmlPreview'));
  const rect = sanitizeRect(ownProperty(record, 'rect'));
  const viewport = sanitizeViewport(ownProperty(record, 'viewport'));

  return {
    url,
    title,
    tagName: rawTag,
    elementLabel,
    selector,
    domPath,
    ...(section ? { section } : {}),
    ...(role ? { role } : {}),
    ...(accessibleName ? { accessibleName } : {}),
    ...(textPreview ? { textPreview } : {}),
    ...(htmlPreview ? { htmlPreview } : {}),
    rect,
    ...(viewport ? { viewport } : {}),
  };
}

/**
 * Formats a sanitized picked element into a structured quote entry for the
 * main chat composer (`QuoteSourceMetadata` + bounded human- and model-readable
 * context body).
 */
export function formatPickedBrowserElementReference(
  picked: PickedBrowserElement,
  lang?: string,
): FormattedPickedBrowserElementReference {
  const source: QuoteSourceMetadata = {
    kind: 'web',
    url: picked.url,
    ...(picked.title ? { title: picked.title } : {}),
    elementLabel: picked.elementLabel,
    selector: picked.selector,
    ...(picked.section ? { section: picked.section } : {}),
  };

  const lines: string[] = [];
  if (picked.title) lines.push(`Page: ${picked.title} (${picked.url})`);
  else lines.push(`URL: ${picked.url}`);

  lines.push(
    picked.elementLabel && picked.elementLabel !== picked.tagName
      ? `Element: <${picked.tagName}> (${picked.elementLabel})`
      : `Element: <${picked.tagName}>`,
  );
  lines.push(`Selector: ${picked.selector}`);
  if (picked.domPath && picked.domPath !== picked.selector) {
    lines.push(`DOM path: ${picked.domPath}`);
  }
  if (picked.role || picked.accessibleName) {
    const parts: string[] = [];
    if (picked.role) parts.push(`role="${picked.role}"`);
    if (picked.accessibleName) parts.push(`name="${picked.accessibleName}"`);
    lines.push(`ARIA: ${parts.join(', ')}`);
  }
  if (picked.rect.width > 0 || picked.rect.height > 0) {
    const size = `(${picked.rect.x}, ${picked.rect.y}) ${picked.rect.width}×${picked.rect.height}`;
    lines.push(
      picked.viewport
        ? `Viewport rect: ${size} in ${picked.viewport.width}×${picked.viewport.height}`
        : `Viewport rect: ${size}`,
    );
  }
  if (picked.textPreview) {
    lines.push(`Visible text: ${picked.textPreview}`);
  }
  if (picked.htmlPreview) {
    lines.push(`HTML: ${picked.htmlPreview}`);
  }

  const text = lines.join('\n');
  const previewText = formatQuoteChipLabel(source, text, lang);
  return { text, source, previewText };
}
