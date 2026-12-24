// Per-conversation closed-tab history for the built-in browser.
// Enforces conversation partition isolation and http(s)-only URL hygiene.

import {
  CLOSED_BROWSER_TAB_LIMIT,
  sanitizeConversationId,
  sanitizeRestorableBrowserUrl,
  type BrowserClosedTabSnapshot,
} from '../../contracts/window-restore';

export class BrowserClosedTabHistory {
  private readonly stacks = new Map<string, BrowserClosedTabSnapshot[]>();
  private readonly limit: number;

  constructor(limit = CLOSED_BROWSER_TAB_LIMIT) {
    this.limit = Math.max(1, limit);
  }

  record(
    conversationId: string,
    url: unknown,
    title: unknown,
    options: { navigationAllowed?: (url: string) => boolean; closedAtMs?: number } = {},
  ): BrowserClosedTabSnapshot | null {
    const owner = sanitizeConversationId(conversationId);
    if (!owner) return null;
    const cleanUrl = sanitizeRestorableBrowserUrl(url);
    if (!cleanUrl) return null;
    if (options.navigationAllowed && options.navigationAllowed(cleanUrl) === false) return null;
    const cleanTitle = typeof title === 'string' && title.trim() ? title.trim().slice(0, 512) : cleanUrl;
    const entry: BrowserClosedTabSnapshot = {
      url: cleanUrl,
      title: cleanTitle,
      closedAtMs: typeof options.closedAtMs === 'number' && Number.isFinite(options.closedAtMs)
        ? Math.round(options.closedAtMs)
        : Date.now(),
      conversationId: owner,
    };
    const stack = this.stacks.get(owner) ?? [];
    // Collapse consecutive duplicate closes of the same URL to keep the stack useful.
    if (stack.length > 0 && stack[stack.length - 1]!.url === cleanUrl) {
      stack[stack.length - 1] = entry;
    } else {
      stack.push(entry);
    }
    if (stack.length > this.limit) {
      stack.splice(0, stack.length - this.limit);
    }
    this.stacks.set(owner, stack);
    return entry;
  }

  has(conversationId: string, navigationAllowed?: (url: string) => boolean): boolean {
    const owner = sanitizeConversationId(conversationId);
    if (!owner) return false;
    const stack = this.stacks.get(owner);
    if (!stack || stack.length === 0) return false;
    if (!navigationAllowed) return true;
    return stack.some(entry => {
      const clean = sanitizeRestorableBrowserUrl(entry.url);
      return clean !== null && navigationAllowed(clean) !== false;
    });
  }

  pop(conversationId: string, navigationAllowed?: (url: string) => boolean): BrowserClosedTabSnapshot | null {
    const owner = sanitizeConversationId(conversationId);
    if (!owner) return null;
    const stack = this.stacks.get(owner);
    if (!stack || stack.length === 0) return null;
    while (stack.length > 0) {
      const entry = stack.pop()!;
      const clean = sanitizeRestorableBrowserUrl(entry.url);
      if (!clean) continue;
      if (navigationAllowed && navigationAllowed(clean) === false) continue;
      if (stack.length === 0) this.stacks.delete(owner);
      return { ...entry, url: clean };
    }
    this.stacks.delete(owner);
    return null;
  }

  snapshot(conversationId: string): BrowserClosedTabSnapshot[] {
    const owner = sanitizeConversationId(conversationId);
    if (!owner) return [];
    const stack = this.stacks.get(owner);
    return stack ? stack.map(entry => ({ ...entry })) : [];
  }

  restore(
    conversationId: string,
    entries: readonly BrowserClosedTabSnapshot[],
    navigationAllowed?: (url: string) => boolean,
  ): void {
    const owner = sanitizeConversationId(conversationId);
    if (!owner || !Array.isArray(entries) || entries.length === 0) return;
    const existing = this.stacks.get(owner) ?? [];
    const merged: BrowserClosedTabSnapshot[] = [];
    for (const raw of entries) {
      if (!raw || typeof raw !== 'object') continue;
      if (raw.conversationId && raw.conversationId !== owner) continue;
      const cleanUrl = sanitizeRestorableBrowserUrl(raw.url);
      if (!cleanUrl) continue;
      if (navigationAllowed && navigationAllowed(cleanUrl) === false) continue;
      merged.push({
        url: cleanUrl,
        title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 512) : cleanUrl,
        closedAtMs: typeof raw.closedAtMs === 'number' && Number.isFinite(raw.closedAtMs) ? Math.round(raw.closedAtMs) : 0,
        conversationId: owner,
      });
    }
    for (const item of existing) {
      if (merged.length > 0 && merged[merged.length - 1]!.url === item.url) continue;
      merged.push(item);
    }
    if (merged.length === 0) return;
    this.stacks.set(owner, merged.slice(-this.limit));
  }

  clear(conversationId?: string): void {
    if (conversationId === undefined) {
      this.stacks.clear();
      return;
    }
    const owner = sanitizeConversationId(conversationId);
    if (owner) this.stacks.delete(owner);
  }
}
