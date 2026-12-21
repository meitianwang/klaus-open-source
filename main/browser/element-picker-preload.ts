import { ipcRenderer } from 'electron';

// Self-contained sandboxed preload for the built-in browser element picker.
// Keep zero relative CommonJS imports: sandboxed preloads allow `electron` only.
// Never expose any symbol or event to the untrusted page main world.

interface PreloadRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

interface PreloadAttr {
  readonly name: string;
  readonly value: string;
}

interface PreloadElement {
  readonly localName?: string;
  readonly tagName?: string;
  readonly textContent: string | null;
  readonly innerText?: string;
  readonly isConnected?: boolean;
  readonly parentElement: PreloadElement | null;
  readonly children: ArrayLike<PreloadElement>;
  readonly classList?: { readonly length: number; readonly [index: number]: string | undefined };
  readonly attributes: ArrayLike<PreloadAttr>;
  readonly style?: {
    cssText?: string;
    display?: string;
    transform?: string;
    width?: string;
    height?: string;
  };
  readonly type?: string;
  readonly value?: string;
  readonly placeholder?: string;
  readonly labels?: ArrayLike<PreloadElement> | null;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  setAttribute(name: string, value: string): void;
  getBoundingClientRect(): PreloadRect;
  closest(selector: string): PreloadElement | null;
  querySelector(selector: string): PreloadElement | null;
  contains(other: PreloadElement | null): boolean;
  append(...nodes: PreloadElement[]): void;
  appendChild(node: PreloadElement): PreloadElement;
  remove(): void;
  attachShadow(init: { mode: 'closed' | 'open' }): PreloadShadowRoot;
}

interface PreloadShadowRoot {
  append(...nodes: PreloadElement[]): void;
}

interface PreloadEvent {
  readonly isTrusted?: boolean;
  readonly clientX?: number;
  readonly clientY?: number;
  readonly key?: string;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation(): void;
}

interface PreloadDocument {
  readonly documentElement: PreloadElement | null;
  readonly head: PreloadElement | null;
  readonly body: PreloadElement | null;
  readonly clientWidth?: number;
  createElement(tag: string): PreloadElement & { className: string; textContent: string | null };
  getElementById(id: string): PreloadElement | null;
  querySelectorAll(selector: string): ArrayLike<PreloadElement>;
  elementFromPoint(x: number, y: number): PreloadElement | null;
  elementsFromPoint?(x: number, y: number): PreloadElement[];
}

interface PreloadWindow {
  readonly top?: unknown;
  readonly innerWidth?: number;
  readonly innerHeight?: number;
  readonly document?: PreloadDocument;
  readonly CSS?: { escape?: (value: string) => string };
  addEventListener(
    type: string,
    listener: (event: PreloadEvent) => void,
    options?: boolean | { capture?: boolean; passive?: boolean; once?: boolean },
  ): void;
  removeEventListener(
    type: string,
    listener: (event: PreloadEvent) => void,
    options?: boolean | { capture?: boolean; passive?: boolean; once?: boolean },
  ): void;
}

(() => {
  const g = globalThis as unknown as PreloadWindow & { window?: PreloadWindow };
  const win = g.window;
  const doc = g.document;
  if (!win || !doc || win !== win.top) return;

  const CONTROL_CHANNEL = 'klaus:browser:element-picker:control';
  const EVENT_CHANNEL = 'klaus:browser:element-picker:event';

  const round = Math.round;
  const max = Math.max;
  const min = Math.min;
  const cssEscape = (value: string): string => {
    try {
      if (g.CSS && typeof g.CSS.escape === 'function') return g.CSS.escape(value);
    } catch {}
    return value.replace(/[^a-zA-Z0-9_-]/g, ch => `\\${ch}`);
  };

  const VOID_TAGS = new Set([
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
    'link', 'meta', 'param', 'source', 'track', 'wbr',
  ]);
  const SAFE_HTML_ATTRS = new Set([
    'id', 'class', 'role', 'type', 'name', 'href', 'placeholder',
    'alt', 'title', 'for', 'disabled', 'checked', 'selected', 'readonly',
    'required', 'target', 'data-testid', 'data-test-id', 'data-qa', 'data-cy', 'data-state',
  ]);
  const SENSITIVE_AUTOCOMPLETE = new Set([
    'current-password', 'new-password', 'one-time-code', 'cc-number', 'cc-csc', 'cc-exp',
  ]);

  let activeToken = '';
  let hintBannerText = 'Click an element to reference · Esc to cancel';
  let overlayHost: (PreloadElement & { className: string; textContent: string | null }) | null = null;
  let cursorStyleEl: (PreloadElement & { className: string; textContent: string | null }) | null = null;
  let highlightBox: (PreloadElement & { className: string; textContent: string | null }) | null = null;
  let highlightBadge: (PreloadElement & { className: string; textContent: string | null }) | null = null;
  let badgeTagSpan: (PreloadElement & { className: string; textContent: string | null }) | null = null;
  let badgeMetaSpan: (PreloadElement & { className: string; textContent: string | null }) | null = null;
  let hoveredElement: PreloadElement | null = null;
  let domReadyListener: ((event: PreloadEvent) => void) | null = null;
  const cleanupListeners: Array<() => void> = [];

  function tagOf(el: PreloadElement): string {
    return String(el.localName || el.tagName || 'div').toLowerCase();
  }

  function collapseLine(input: string, cap: number): string {
    const cleaned = input.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!cleaned) return '';
    return cleaned.length <= cap ? cleaned : `${cleaned.slice(0, max(1, cap - 1)).trimEnd()}…`;
  }

  function usefulClasses(el: PreloadElement, limitCount = 2): string[] {
    const list: string[] = [];
    const cls = el.classList;
    if (!cls) return list;
    for (let i = 0; i < cls.length && list.length < limitCount; i += 1) {
      const token = cls[i] ? String(cls[i]).trim() : '';
      if (!token || token.length > 28) continue;
      if (/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(token)) list.push(token);
    }
    return list;
  }

  function buildElementLabel(el: PreloadElement): string {
    const tag = tagOf(el);
    const rawId = (el.getAttribute('id') || '').trim();
    const idPart = rawId && rawId.length <= 36 && !/\s/.test(rawId) ? `#${rawId}` : '';
    const classes = usefulClasses(el, 2);
    const classPart = classes.length ? `.${classes.join('.')}` : '';
    if (idPart || classPart) return collapseLine(`${tag}${idPart}${classPart}`, 80);
    const testId = (el.getAttribute('data-testid') || el.getAttribute('data-test-id') || '').trim();
    if (testId && testId.length <= 32) return collapseLine(`${tag}[data-testid="${testId}"]`, 80);
    if (tag === 'input') {
      const inputType = (el.getAttribute('type') || 'text').trim().toLowerCase();
      if (/^[a-z0-9_-]{1,20}$/.test(inputType)) return `${tag}[type="${inputType}"]`;
    }
    const role = (el.getAttribute('role') || '').trim().toLowerCase();
    if (role && /^[a-z0-9_-]{1,24}$/.test(role)) return `${tag}[role="${role}"]`;
    return collapseLine(tag, 80);
  }

  function isUniqueSelector(selector: string): boolean {
    try {
      return doc!.querySelectorAll(selector).length === 1;
    } catch {
      return false;
    }
  }

  function segmentSelector(el: PreloadElement, includeNth: boolean): string {
    const tag = tagOf(el);
    const rawId = (el.getAttribute('id') || '').trim();
    if (rawId && rawId.length <= 48) {
      const byId = `#${cssEscape(rawId)}`;
      if (isUniqueSelector(byId)) return byId;
      return `${tag}${byId}`;
    }
    const testId = (el.getAttribute('data-testid') || el.getAttribute('data-test-id') || '').trim();
    if (testId && testId.length <= 48) {
      const attrName = el.hasAttribute('data-testid') ? 'data-testid' : 'data-test-id';
      const candidate = `${tag}[${attrName}="${testId.replace(/["\\]/g, '\\$&')}"]`;
      if (isUniqueSelector(candidate)) return candidate;
    }
    const classes = usefulClasses(el, 2).map(token => `.${cssEscape(token)}`).join('');
    let seg = `${tag}${classes}`;
    if (includeNth && el.parentElement) {
      let index = 1;
      let sameTagSiblings = 0;
      const children = el.parentElement.children;
      for (let i = 0; i < children.length; i += 1) {
        const sibling = children[i];
        if (!sibling) continue;
        if (tagOf(sibling) === tag) {
          sameTagSiblings += 1;
          if (sibling === el) index = sameTagSiblings;
        }
      }
      if (sameTagSiblings > 1) seg += `:nth-of-type(${index})`;
    }
    return seg;
  }

  function buildCssSelector(target: PreloadElement): string {
    const segments: string[] = [];
    let current: PreloadElement | null = target;
    for (let depth = 0; current && depth < 5; depth += 1) {
      if (current === doc!.documentElement) break;
      if (current === doc!.body && segments.length > 0) break;
      const seg = segmentSelector(current, true);
      segments.unshift(seg);
      const joined = segments.join(' > ');
      if (seg.startsWith('#') || isUniqueSelector(joined)) return collapseLine(joined, 320);
      current = current.parentElement;
    }
    return collapseLine(segments.join(' > '), 320) || tagOf(target);
  }

  function buildDomPath(target: PreloadElement): string {
    const parts: string[] = [];
    let current: PreloadElement | null = target;
    for (let depth = 0; current && depth < 6; depth += 1) {
      if (current === doc!.documentElement) break;
      parts.unshift(segmentSelector(current, current === target));
      if (current === doc!.body) break;
      current = current.parentElement;
    }
    return collapseLine(parts.join(' > '), 360);
  }

  function inferRole(el: PreloadElement): string {
    const explicit = collapseLine(el.getAttribute('role') || '', 64).toLowerCase();
    if (explicit) return explicit;
    const tag = tagOf(el);
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'select') return 'combobox';
    if (tag === 'img') return 'img';
    if (tag === 'nav') return 'navigation';
    if (tag === 'main') return 'main';
    if (tag === 'header') return 'banner';
    if (tag === 'footer') return 'contentinfo';
    if (tag === 'form') return 'form';
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'button' || type === 'submit' || type === 'reset') return 'button';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'search') return 'searchbox';
      return 'textbox';
    }
    return '';
  }

  function isSensitiveField(el: PreloadElement): boolean {
    const tag = tagOf(el);
    if (tag === 'input') {
      const type = (el.getAttribute('type') || el.type || '').toLowerCase();
      if (type === 'password' || type === 'hidden') return true;
    }
    const auto = (el.getAttribute('autocomplete') || '').trim().toLowerCase();
    for (const token of auto.split(/\s+/)) {
      if (SENSITIVE_AUTOCOMPLETE.has(token)) return true;
    }
    return false;
  }

  function computeAccessibleName(el: PreloadElement): string {
    const ariaLabel = collapseLine(el.getAttribute('aria-label') || '', 200);
    if (ariaLabel) return ariaLabel;
    const labelledBy = (el.getAttribute('aria-labelledby') || '').trim();
    if (labelledBy) {
      const pieces: string[] = [];
      for (const id of labelledBy.split(/\s+/).slice(0, 3)) {
        const ref = id ? doc!.getElementById(id) : null;
        const txt = ref ? collapseLine(ref.textContent || '', 100) : '';
        if (txt) pieces.push(txt);
      }
      if (pieces.length) return collapseLine(pieces.join(' '), 200);
    }
    if (el.labels && el.labels.length > 0) {
      const labelText = collapseLine(el.labels[0]?.textContent || '', 200);
      if (labelText) return labelText;
    }
    for (const attr of ['alt', 'placeholder', 'title']) {
      const val = collapseLine(el.getAttribute(attr) || '', 200);
      if (val) return val;
    }
    const tag = tagOf(el);
    if (tag === 'button' || tag === 'a' || tag === 'label' || /^h[1-6]$/.test(tag)) {
      return collapseLine(el.textContent || '', 160);
    }
    return '';
  }

  function nearestSection(el: PreloadElement): string {
    const heading = el.closest('h1,h2,h3,h4,h5,h6');
    if (heading) return collapseLine(heading.textContent || '', 160);
    const landmark = el.closest('section[aria-label],nav[aria-label],main[aria-label],aside[aria-label],form[aria-label]');
    if (landmark) return collapseLine(landmark.getAttribute('aria-label') || '', 160);
    const container = el.closest('section,article,main,form');
    if (container) {
      const innerHeading = container.querySelector('h1,h2,h3,h4');
      if (innerHeading) return collapseLine(innerHeading.textContent || '', 160);
    }
    return '';
  }

  function extractVisibleText(el: PreloadElement): string {
    if (isSensitiveField(el)) return '';
    const tag = tagOf(el);
    if (tag === 'input') {
      const type = (el.getAttribute('type') || el.type || 'text').toLowerCase();
      if (type === 'button' || type === 'submit' || type === 'reset') {
        return collapseLine(el.value || '', 200);
      }
      return collapseLine(el.placeholder || el.getAttribute('placeholder') || '', 200);
    }
    if (tag === 'textarea') {
      return collapseLine(el.placeholder || el.getAttribute('placeholder') || '', 200);
    }
    const raw = (typeof el.innerText === 'string' ? el.innerText : el.textContent) || el.textContent || '';
    const bounded = raw.length > 900 ? raw.slice(0, 900) : raw;
    return collapseLine(bounded, 400);
  }

  function buildSafeHtmlPreview(el: PreloadElement, visibleText: string): string {
    const tag = tagOf(el);
    const attrParts: string[] = [];
    const attrs = el.attributes;
    for (let i = 0; i < attrs.length && attrParts.length < 7; i += 1) {
      const attr = attrs[i];
      if (!attr) continue;
      const name = attr.name.toLowerCase();
      if (name.startsWith('on') || name === 'style' || name === 'value') continue;
      if (!SAFE_HTML_ATTRS.has(name) && !name.startsWith('aria-')) continue;
      const rawVal = attr.value || '';
      if ((name === 'href' || name === 'src') && /^\s*(?:javascript:|data:)/i.test(rawVal)) continue;
      if (rawVal === '' && (name === 'disabled' || name === 'checked' || name === 'required' || name === 'readonly')) {
        attrParts.push(name);
        continue;
      }
      const cleanVal = collapseLine(rawVal, 72).replace(/"/g, '&quot;');
      if (cleanVal) attrParts.push(`${name}="${cleanVal}"`);
    }
    const open = attrParts.length ? `<${tag} ${attrParts.join(' ')}>` : `<${tag}>`;
    if (VOID_TAGS.has(tag)) return collapseLine(open, 500);
    const inner = collapseLine(visibleText, 100)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    const summary = inner
      ? `${open}${inner}</${tag}>`
      : el.children.length > 0
        ? `${open}…</${tag}>`
        : `${open}</${tag}>`;
    return collapseLine(summary, 500);
  }

  function extractElementPayload(el: PreloadElement) {
    const rect = el.getBoundingClientRect();
    const visibleText = extractVisibleText(el);
    return {
      tagName: tagOf(el),
      elementLabel: buildElementLabel(el),
      selector: buildCssSelector(el),
      domPath: buildDomPath(el),
      section: nearestSection(el),
      role: inferRole(el),
      accessibleName: computeAccessibleName(el),
      textPreview: visibleText,
      htmlPreview: buildSafeHtmlPreview(el, visibleText),
      rect: {
        x: round(rect.left),
        y: round(rect.top),
        width: max(0, round(rect.width)),
        height: max(0, round(rect.height)),
      },
      viewport: {
        width: max(0, round(win!.innerWidth || 0)),
        height: max(0, round(win!.innerHeight || 0)),
      },
    };
  }

  function elementAtPoint(clientX: number, clientY: number): PreloadElement | null {
    const stack = typeof doc!.elementsFromPoint === 'function'
      ? doc!.elementsFromPoint(clientX, clientY)
      : [];
    for (const candidate of stack) {
      if (!candidate) continue;
      if (overlayHost && (candidate === overlayHost || overlayHost.contains(candidate))) continue;
      return candidate;
    }
    const single = doc!.elementFromPoint(clientX, clientY);
    if (single && overlayHost && (single === overlayHost || overlayHost.contains(single))) return null;
    return single;
  }

  function renderHighlight(el: PreloadElement | null): void {
    if (!highlightBox?.style || !highlightBadge?.style || !badgeTagSpan || !badgeMetaSpan) return;
    if (!el || el.isConnected === false) {
      highlightBox.style.display = 'none';
      highlightBadge.style.display = 'none';
      return;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) {
      highlightBox.style.display = 'none';
      highlightBadge.style.display = 'none';
      return;
    }
    const vw = max(1, win!.innerWidth || 1);
    const vh = max(1, win!.innerHeight || 1);
    const left = max(0, rect.left);
    const top = max(0, rect.top);
    const right = min(vw, rect.right);
    const bottom = min(vh, rect.bottom);
    const width = max(2, right - left);
    const height = max(2, bottom - top);

    highlightBox.style.display = 'block';
    highlightBox.style.transform = `translate3d(${round(left)}px, ${round(top)}px, 0)`;
    highlightBox.style.width = `${round(width)}px`;
    highlightBox.style.height = `${round(height)}px`;

    badgeTagSpan.textContent = buildElementLabel(el);
    badgeMetaSpan.textContent = `${max(0, round(rect.width))}×${max(0, round(rect.height))}`;
    highlightBadge.style.display = 'inline-flex';

    const badgeRect = highlightBadge.getBoundingClientRect();
    const bw = badgeRect.width || 160;
    const bh = badgeRect.height || 22;
    const clampedX = min(max(6, round(left)), max(6, round(vw - bw - 6)));
    let badgeY = round(top - bh - 6);
    if (badgeY < 6) {
      badgeY = bottom + bh + 6 <= vh - 6 ? round(bottom + 6) : 6;
    }
    highlightBadge.style.transform = `translate3d(${clampedX}px, ${badgeY}px, 0)`;
  }

  function deactivate(): void {
    activeToken = '';
    hoveredElement = null;
    if (domReadyListener) {
      win!.removeEventListener('DOMContentLoaded', domReadyListener);
      domReadyListener = null;
    }
    while (cleanupListeners.length > 0) {
      const fn = cleanupListeners.pop();
      try { fn?.(); } catch {}
    }
    try { cursorStyleEl?.remove(); } catch {}
    cursorStyleEl = null;
    try { overlayHost?.remove(); } catch {}
    overlayHost = null;
    highlightBox = null;
    highlightBadge = null;
    badgeTagSpan = null;
    badgeMetaSpan = null;
  }

  function listen(
    type: string,
    handler: (event: PreloadEvent) => void,
    options: boolean | { capture?: boolean; passive?: boolean } = true,
  ): void {
    win!.addEventListener(type, handler, options);
    cleanupListeners.push(() => win!.removeEventListener(type, handler, options));
  }

  function mountOverlay(): void {
    const root = doc!.documentElement;
    if (!root) return;

    const cursorStyle = doc!.createElement('style');
    cursorStyle.textContent = '*, *::before, *::after { cursor: crosshair !important; }';
    (doc!.head || root).appendChild(cursorStyle);
    cursorStyleEl = cursorStyle;

    const host = doc!.createElement('div');
    host.setAttribute('data-klaus-picker-overlay', 'true');
    if (host.style) {
      host.style.cssText = [
        'position:fixed !important',
        'inset:0 !important',
        'z-index:2147483647 !important',
        'pointer-events:none !important',
        'margin:0 !important',
        'padding:0 !important',
        'border:0 !important',
        'background:transparent !important',
        'overflow:hidden !important',
      ].join(';');
    }

    const shadow = host.attachShadow({ mode: 'closed' });
    const style = doc!.createElement('style');
    style.textContent = `
      :host { all: initial; }
      .box {
        position: fixed;
        left: 0;
        top: 0;
        display: none;
        box-sizing: border-box;
        border: 2px solid #2563eb;
        border-radius: 4px;
        background: rgba(37, 99, 235, 0.11);
        box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.82), 0 4px 14px rgba(15, 23, 42, 0.16);
        pointer-events: none;
      }
      .badge {
        position: fixed;
        left: 0;
        top: 0;
        display: none;
        align-items: center;
        gap: 6px;
        max-width: min(420px, calc(100vw - 16px));
        height: 22px;
        padding: 0 8px;
        border-radius: 6px;
        background: rgba(15, 23, 42, 0.94);
        border: 1px solid rgba(255, 255, 255, 0.16);
        box-shadow: 0 6px 16px rgba(15, 23, 42, 0.28);
        font: 500 11px/1 ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        color: #f8fafc;
        white-space: nowrap;
        overflow: hidden;
        pointer-events: none;
      }
      .tag {
        color: #93c5fd;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .meta {
        color: #94a3b8;
        flex-shrink: 0;
      }
      .banner {
        position: fixed;
        top: 10px;
        left: 50%;
        transform: translateX(-50%);
        display: inline-flex;
        align-items: center;
        gap: 6px;
        height: 26px;
        padding: 0 12px;
        border-radius: 999px;
        background: rgba(15, 23, 42, 0.90);
        border: 1px solid rgba(255, 255, 255, 0.15);
        box-shadow: 0 6px 18px rgba(15, 23, 42, 0.24);
        color: #f8fafc;
        font: 500 12px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        white-space: nowrap;
        pointer-events: none;
      }
      .dot {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: #60a5fa;
        flex-shrink: 0;
      }
    `;

    const box = doc!.createElement('div');
    box.className = 'box';

    const badge = doc!.createElement('div');
    badge.className = 'badge';
    const tagSpan = doc!.createElement('span');
    tagSpan.className = 'tag';
    const metaSpan = doc!.createElement('span');
    metaSpan.className = 'meta';
    badge.append(tagSpan, metaSpan);

    const banner = doc!.createElement('div');
    banner.className = 'banner';
    const dot = doc!.createElement('span');
    dot.className = 'dot';
    const textNode = doc!.createElement('span');
    textNode.textContent = hintBannerText;
    banner.append(dot, textNode);

    shadow.append(style, box, badge, banner);
    root.appendChild(host);

    overlayHost = host;
    highlightBox = box;
    highlightBadge = badge;
    badgeTagSpan = tagSpan;
    badgeMetaSpan = metaSpan;
  }

  function armListeners(): void {
    const onMove = (event: PreloadEvent): void => {
      if (!activeToken || event.isTrusted !== true) return;
      const target = elementAtPoint(Number(event.clientX || 0), Number(event.clientY || 0));
      if (target !== hoveredElement) hoveredElement = target;
      renderHighlight(hoveredElement);
    };

    const suppressPageEvent = (event: PreloadEvent): void => {
      if (!activeToken) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    };

    const onClick = (event: PreloadEvent): void => {
      if (!activeToken) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (event.isTrusted !== true) return;
      const target = elementAtPoint(Number(event.clientX || 0), Number(event.clientY || 0)) || hoveredElement;
      if (!target) return;
      const token = activeToken;
      const element = extractElementPayload(target);
      deactivate();
      ipcRenderer.send(EVENT_CHANNEL, { type: 'picked', token, element });
    };

    const onKeyDown = (event: PreloadEvent): void => {
      if (!activeToken || event.isTrusted !== true) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        const token = activeToken;
        deactivate();
        ipcRenderer.send(EVENT_CHANNEL, { type: 'cancelled', token, reason: 'escape' });
      }
    };

    const onViewportShift = (): void => {
      if (!activeToken || !hoveredElement) return;
      renderHighlight(hoveredElement);
    };

    listen('pointermove', onMove, { capture: true, passive: true });
    listen('mousemove', onMove, { capture: true, passive: true });
    listen('pointerdown', suppressPageEvent, { capture: true, passive: false });
    listen('mousedown', suppressPageEvent, { capture: true, passive: false });
    listen('pointerup', suppressPageEvent, { capture: true, passive: false });
    listen('mouseup', suppressPageEvent, { capture: true, passive: false });
    listen('auxclick', suppressPageEvent, { capture: true, passive: false });
    listen('dblclick', suppressPageEvent, { capture: true, passive: false });
    listen('contextmenu', suppressPageEvent, { capture: true, passive: false });
    listen('submit', suppressPageEvent, { capture: true, passive: false });
    listen('click', onClick, { capture: true, passive: false });
    listen('keydown', onKeyDown, { capture: true, passive: false });
    listen('scroll', onViewportShift, { capture: true, passive: true });
    listen('resize', onViewportShift, { capture: true, passive: true });
    listen('pagehide', () => deactivate(), { capture: true, passive: true });
  }

  function activate(token: string, hintText?: string): void {
    deactivate();
    if (!token) return;
    activeToken = token;
    if (typeof hintText === 'string' && hintText.trim()) {
      hintBannerText = collapseLine(hintText, 120);
    }
    const start = (): void => {
      if (activeToken !== token || !doc!.documentElement) return;
      mountOverlay();
      armListeners();
    };
    if (doc!.documentElement) {
      start();
    } else {
      domReadyListener = () => {
        domReadyListener = null;
        start();
      };
      win!.addEventListener('DOMContentLoaded', domReadyListener, { once: true });
    }
  }

  ipcRenderer.on(CONTROL_CHANNEL, (_event, rawPayload: unknown) => {
    if (!rawPayload || typeof rawPayload !== 'object') {
      deactivate();
      return;
    }
    const payload = rawPayload as { active?: unknown; token?: unknown; hintText?: unknown };
    if (payload.active === true && typeof payload.token === 'string' && payload.token) {
      activate(payload.token, typeof payload.hintText === 'string' ? payload.hintText : undefined);
    } else {
      deactivate();
    }
  });
})();
