import type { NativeOverlayBridge } from './native-overlay-bridge';

type Layer = Record<string, unknown>;
type Draft = { items: Layer[]; replaceText: boolean };

function merge(items: Layer[], additions: Layer[]): void {
  for (const item of additions) {
    const index = item.id ? items.findIndex(entry => entry.id === item.id) : -1;
    if (index < 0) items.push(item);
    else items[index] = item;
  }
}

function isTextLayer(item: Layer): boolean {
  return item.kind === 'ink_platter'
    || item.kind === 'label'
    || item.shape === 'ink_platter'
    || item.shape === 'label';
}

/**
 * While a Screen Companion session is active, floating screen text uses anchored
 * liquid-glass platters only; the top-right dark answer bubble stays disabled.
 */
export function shouldSuppressCompanionNativeReplyText(params: {
  text: string;
  isCompanionSession?: boolean;
  companionActive?: boolean;
}): boolean {
  if (!params.text.trim()) return false;
  return Boolean(params.isCompanionSession || params.companionActive);
}

// 0x10037356c / 0x100b29914: a speculative update never mutates the committed board.
function composite(layers: Layer[], drafts: Map<string, Draft>): Layer[] {
  if (!drafts.size) return layers;
  const items = [...drafts.values()].some(draft => draft.replaceText)
    ? layers.filter(item => !isTextLayer(item)) : [...layers];
  for (const draft of drafts.values()) merge(items, draft.items);
  return items;
}
type MapPoint = (x: unknown, y: unknown) => { x: number; y: number };

// 0x100b288c4 / 0x100b29914: a finished stroke becomes an ordered layer.
// A mask applies to the destination below it, never to a subsequent stroke.
export class CompanionGuideLayers {
  private readonly layers = new Map<string, Layer[]>();
  private readonly drafts = new Map<string, Map<string, Draft>>();
  private readonly versions = new Map<string, symbol>();
  private tail = Promise.resolve();

  constructor(private readonly overlay: Pick<NativeOverlayBridge, 'guide'>, private readonly log: (line: string) => void) {}

  sessions(): IterableIterator<string> { return this.layers.keys(); }

  dismiss(id: string): void {
    for (const drafts of this.drafts.values()) drafts.delete(id);
    for (const [sid, list] of this.layers) {
      if (list.some(item => item.id === id)) {
        const next = list.filter(item => item.id !== id);
        if (next.length) this.layers.set(sid, next);
        else this.layers.delete(sid);
      }
    }
  }

  // 0x100af7978: stop outstanding work while retaining the committed raster.
  pause(session: string): void {
    this.tail = this.tail.then(async () => {
      if (!this.drafts.delete(session)) return;
      await this.present(this.layers.get(session) ?? []);
      this.log('guide op=pause reason=transport_ended');
    }).catch(() => this.log('failed kind=guide op=pause reason=native_render_failed'));
  }

  reset(session?: string): void {
    if (session) {
      this.drafts.delete(session);
      this.versions.delete(session);
      this.layers.delete(session);
    } else {
      this.drafts.clear();
      this.versions.clear();
      this.layers.clear();
    }
    this.log('guide op=reset reason=session_closed');
    this.tail = this.tail.then(() => this.present([])).catch(() => this.log('failed kind=guide op=reset reason=native_render_failed'));
  }

  drained(): Promise<void> { return this.tail; }

  private async present(items: Layer[]): Promise<void> {
    const result = await this.overlay.guide(items.length ? { visible: true, items } : { visible: false, clear: true });
    if (result?.ok !== true || result.visible !== (items.length > 0)) throw new Error('native_render_failed');
  }

  apply(session: string, payload: Layer, incoming: Layer[], map: MapPoint, signal: AbortSignal): Promise<void> {
    const start = Date.now();
    const version = this.versions.get(session) ?? Symbol();
    this.versions.set(session, version);
    const valid = () => this.versions.get(session) === version && !signal.aborted;
    const pending = this.tail.then(async () => {
      if (!valid()) throw new Error('cancelled');
      const previous = this.layers.get(session) ?? [];
      const before = this.drafts.get(session) ?? new Map<string, Draft>();
      const drafts = new Map(before);
      if (typeof payload.finishPreview === 'string') drafts.delete(payload.finishPreview);
      let next = [...previous];
      let op = 'draw';
      if (typeof payload.previewId === 'string') {
        drafts.set(payload.previewId, { items: incoming, replaceText: payload.replaceText === true });
        op = 'preview';
      } else if (typeof payload.cancelPreview === 'string') {
        drafts.delete(payload.cancelPreview);
        op = 'remove_preview';
      } else if (payload.clear === true || payload.replace === true) {
        // 0x1003557e8 / 0x100b2adac: only explicit board reset drops every layer.
        drafts.clear();
        next = [];
        op = payload.clear ? 'clear' : 'replace';
      } else if (payload.replaceText === true) {
        next = next.filter(item => !isTextLayer(item));
        if (!incoming.length) {
          for (const [draftId, draft] of drafts) {
            const kept = draft.items.filter(item => !isTextLayer(item));
            if (kept.length) drafts.set(draftId, { ...draft, items: kept });
            else drafts.delete(draftId);
          }
        }
        op = 'replace_text';
      } else if (Array.isArray(payload.erasePoints) && payload.erasePoints.length) {
        // 0x100b29d58 / 0x100aec2fc: subtract a continuous path, not whole intersecting objects.
        const points = payload.erasePoints.map((p: Layer) => map(p.x, p.y));
        const first = payload.erasePoints[0];
        const radius = Number(payload.eraseRadius);
        const edge = map(Number(first.x) + radius, first.y);
        const width = 2 * (Math.hypot(edge.x - points[0]!.x, edge.y - points[0]!.y) || radius);
        if (!(width > 0 && Number.isFinite(width))) throw new Error('invalid_eraser_width');
        if (next.length) next.push({ kind: 'erase', points, width });
        op = 'erase';
      } else if (payload.eraseRect && typeof payload.eraseRect === 'object') {
        const r = payload.eraseRect as Layer;
        if (next.length) next.push({ kind: 'eraseRect', points: [map(r.minX, r.minY), map(r.maxX, r.maxY)] });
        op = 'erase_rect';
      } else if (!incoming.length) {
        throw new Error('empty_guide');
      }
      if (typeof payload.previewId !== 'string') merge(next, incoming);
      const detail = 'kind=guide op=' + op + ' layers=' + next.length;
      try {
        await this.present(composite(next, drafts));
      } catch {
        this.log('failed ' + detail + ' reason=native_render_failed durationMs=' + (Date.now() - start));
        throw new Error('native_render_failed');
      }
      if (!valid()) {
        if (this.versions.get(session) === version) await this.present(composite(previous, before));
        throw new Error('cancelled');
      }
      if (drafts.size) this.drafts.set(session, drafts);
      else this.drafts.delete(session);
      if (next.length) this.layers.set(session, next);
      else this.layers.delete(session);
      this.log('executed ' + detail + ' durationMs=' + (Date.now() - start));
    });
    this.tail = pending.catch(() => {});
    return pending;
  }
}
