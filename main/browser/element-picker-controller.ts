import { randomUUID } from 'node:crypto';
import {
  BROWSER_ELEMENT_PICKER_CHANNELS,
  sanitizePickedBrowserElement,
  type BrowserElementPickerControlMessage,
  type PickedBrowserElementEvent,
} from '../../contracts/browser-element-picker';
import { BrowserError } from './types';

export interface ElementPickerTargetPage {
  handle: number;
  contentsId: number;
  owner: string;
  isAlive(): boolean;
  isPresented(): boolean;
  getUrl(): string;
  getTitle(): string;
  sendControl(channel: string, payload: BrowserElementPickerControlMessage): void;
}

export interface ElementPickerIncomingIpcEvent {
  senderContentsId: number;
  isTopMainFrame: boolean;
  payload: unknown;
}

export interface BrowserElementPickerControllerOptions {
  resolveActivePage(sessionId: string): ElementPickerTargetPage | undefined;
  resolvePageByHandle(handle: number): ElementPickerTargetPage | undefined;
  onStateChange(): void;
  onPicked(picked: PickedBrowserElementEvent): void;
  createId?: () => string;
}

interface ActivePickerSession {
  sessionId: string;
  pageHandle: number;
  contentsId: number;
  token: string;
}

/**
 * Host-side state machine and trust boundary for built-in browser element picking.
 *
 * Untrusted webpage frames can never forge a pick for another tab, another frame,
 * or an unpresented view: every event must match the active per-arm token,
 * sender `WebContents.id`, top `mainFrame` identity, and presented tab state,
 * and every payload field is re-sanitized and strictly bounded here.
 */
export class BrowserElementPickerController {
  private active: ActivePickerSession | null = null;
  private readonly newId: () => string;

  constructor(private readonly options: BrowserElementPickerControllerOptions) {
    this.newId = options.createId ?? (() => randomUUID());
  }

  isActive(sessionId?: string, pageHandle?: number): boolean {
    if (!this.active) return false;
    if (sessionId !== undefined && this.active.sessionId !== sessionId) return false;
    if (pageHandle !== undefined && this.active.pageHandle !== pageHandle) return false;
    return true;
  }

  activePageHandle(): number | null {
    return this.active ? this.active.pageHandle : null;
  }

  start(sessionId: string, hintText?: string): void {
    const page = this.options.resolveActivePage(sessionId);
    if (!page || !page.isAlive() || !page.isPresented()) {
      throw new BrowserError('unavailable', 'Open a visible built-in browser tab before picking an element.');
    }

    if (this.active && this.active.pageHandle !== page.handle) {
      this.disarmCurrent(false);
    }

    const token = this.newId();
    this.active = {
      sessionId,
      pageHandle: page.handle,
      contentsId: page.contentsId,
      token,
    };
    try {
      page.sendControl(BROWSER_ELEMENT_PICKER_CHANNELS.control, {
        active: true,
        token,
        ...(typeof hintText === 'string' && hintText.trim() ? { hintText: hintText.trim().slice(0, 120) } : {}),
      });
    } catch {
      this.active = null;
      throw new BrowserError('unavailable', 'The browser page could not start element picking.');
    }
    this.options.onStateChange();
  }

  stop(options: { publish?: boolean; pageHandle?: number; sessionId?: string } = {}): boolean {
    if (!this.active) return false;
    if (options.pageHandle !== undefined && this.active.pageHandle !== options.pageHandle) return false;
    if (options.sessionId !== undefined && this.active.sessionId !== options.sessionId) return false;
    this.disarmCurrent(options.publish !== false);
    return true;
  }

  handleIpcEvent(incoming: ElementPickerIncomingIpcEvent): boolean {
    const current = this.active;
    if (!current) return false;
    if (!incoming.isTopMainFrame) return false;
    if (incoming.senderContentsId !== current.contentsId) return false;
    if (!incoming.payload || typeof incoming.payload !== 'object' || Array.isArray(incoming.payload)) {
      return false;
    }

    const payload = incoming.payload as Record<string, unknown>;
    if (typeof payload.token !== 'string' || payload.token !== current.token) {
      return false;
    }

    const page = this.options.resolvePageByHandle(current.pageHandle);
    if (!page || !page.isAlive() || !page.isPresented()) {
      this.disarmCurrent(true);
      return false;
    }

    if (payload.type === 'cancelled') {
      this.disarmCurrent(true);
      return true;
    }

    if (payload.type !== 'picked') return false;

    const sanitized = sanitizePickedBrowserElement(payload.element, {
      url: page.getUrl(),
      title: page.getTitle(),
    });
    const owningSessionId = current.sessionId;
    this.disarmCurrent(false);

    if (!sanitized) {
      this.options.onStateChange();
      return false;
    }

    this.options.onPicked({
      id: this.newId(),
      sessionId: owningSessionId,
      ...sanitized,
    });
    return true;
  }

  private disarmCurrent(publish: boolean): void {
    const previous = this.active;
    if (!previous) return;
    this.active = null;
    const page = this.options.resolvePageByHandle(previous.pageHandle);
    if (page && page.isAlive()) {
      try {
        page.sendControl(BROWSER_ELEMENT_PICKER_CHANNELS.control, { active: false });
      } catch {
        // Page frame may already be navigating or tearing down.
      }
    }
    if (publish) this.options.onStateChange();
  }
}
