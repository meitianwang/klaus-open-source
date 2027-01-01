import { randomUUID } from 'node:crypto';
import type { NativeOverlayActionEvent } from '../native/computer-use';
import type { ComputerUseBackend, NativeRequest, Row } from '../services/computer-use/types';

export interface NativeOverlayStatus {
  pid?: number;
  ok: boolean;
  metal: {
    available: boolean;
    deviceName: string;
    shadersCompiled: boolean;
    pipelines: {
      halo: boolean;
      motionBlur: boolean;
      inkTrail: boolean;
      receiptCard: boolean;
    };
    compileError: string;
  };
  displayLinkRunning: boolean;
  totalRenderedFrames: number;
  measuredFps: number;
  rssBytes: number;
  reducedMotion: boolean;
  theme: string;
  sharingNoneEnforced: boolean;
  pointerPassthroughCount?: number;
  pointerPassthroughActive?: boolean;
  frontmostBundleId?: string;
  islandBounds?: { x: number; y: number; width: number; height: number } | null;
  draftText?: string;
  surfaces: {
    companionIsland: boolean;
    receiptCard: boolean;
    pointer: boolean;
    guide: boolean;
    confirmPill: boolean;
    permissionGuide: boolean;
  };
}

export type OverlayActionListener = (event: NativeOverlayActionEvent) => void;

/**
 * Typed bridge dispatching AppKit NSPanel + Metal shader overlay commands onto
 * the resident macOS computer-use helper process with zero extra Electron renderers.
 */
export class NativeOverlayBridge {
  private readonly resourceId = randomUUID();
  private sequence = 0;
  private readonly listeners = new Set<OverlayActionListener>();

  constructor(
    private readonly backend: ComputerUseBackend,
    private readonly isAvailable: () => boolean,
    private readonly log?: (message: string) => void,
  ) {}

  get available(): boolean {
    return process.platform === 'darwin' && this.isAvailable();
  }

  onAction(listener: OverlayActionListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  dispatchAction(event: NativeOverlayActionEvent): void {
    for (const listener of [...this.listeners]) {
      try { listener(event); } catch { /* listener failure must not break dispatch */ }
    }
  }

  private async call(method: NativeRequest['method'], args: Row = {}, timeoutMs = 4000): Promise<Row | null> {
    if (!this.available) return null;
    try {
      const result = await this.backend.request({
        resourceId: this.resourceId,
        operationId: randomUUID(),
        generation: 1,
        sequence: ++this.sequence,
        method,
        args,
      }, AbortSignal.timeout(timeoutMs));
      return (result && typeof result === 'object' && !Array.isArray(result)) ? result as Row : null;
    } catch (error) {
      this.log?.(method === 'overlayGuide' ? 'native overlay overlayGuide failed: native_render_failed'
        : `native overlay ${method} failed: ${String(error)}`);
      return null;
    }
  }

  status(): Promise<NativeOverlayStatus | null> {
    return this.call('overlayStatus', {}) as Promise<NativeOverlayStatus | null>;
  }

  companionIsland(args: {
    visible?: boolean;
    form?: 'collapsed' | 'expanded';
    phase?: 'idle' | 'listening' | 'thinking' | 'controlling' | 'paused';
    label?: string;
    language?: 'zh' | 'en';
    audioLevel?: number;
    bars?: number[];
    meterOnly?: boolean;
    answerOnly?: boolean;
    spoken?: boolean;
    connecting?: boolean;
    slowConnection?: boolean;
    theme?: 'light' | 'dark' | 'system';
    reducedMotion?: boolean;
    animate?: boolean;
    voiceActive?: boolean;
    muted?: boolean;
    companionModelSpeed?: 'fast' | 'balanced' | 'deliberate';
    canPause?: boolean;
    canStop?: boolean;
    canUndo?: boolean;
    placeholder?: string;
    draftText?: string;
    replyText?: string;
    dockFlight?: boolean;
    submitPulse?: boolean;
    x?: number;
    y?: number;
    xRatio?: number;
    yRatio?: number;
    anchor?: 'left' | 'center' | 'right';
    captureVisible?: boolean;
    focusInput?: boolean;
    forceGlassFallback?: 'backdrop' | 'public' | 'glassEffect' | 'visualEffect';
    dodgePoint?: { x: number; y: number };
    testButtonAction?: string;
    testDragTo?: { x: number; y: number };
    testBeginPassthrough?: { x: number; y: number };
    testEndPassthrough?: boolean;
    testFocusInput?: boolean;
    testResignInput?: boolean;
    restoreFocus?: boolean;
    testSimulateExternalAppActivated?: boolean;
    testImeCommit?: string;
    submit?: boolean;
    testVirtualKey?: {
      keyCode: number;
      text?: string;
      cmd?: boolean;
      shift?: boolean;
      alt?: boolean;
      ctrl?: boolean;
      isRepeat?: boolean;
    };
  }): Promise<Row | null> {
    return this.call('overlayCompanionIsland', args as unknown as Row);
  }

  receiptCard(args: {
    visible: boolean;
    title?: string;
    summary?: string;
    foldProgress?: number;
    animate?: boolean;
    autoDismissMs?: number;
    theme?: 'light' | 'dark' | 'system';
    reducedMotion?: boolean;
    captureVisible?: boolean;
  }): Promise<Row | null> {
    return this.call('overlayReceiptCard', args as unknown as Row);
  }

  pointer(args: {
    visible: boolean;
    x?: number;
    y?: number;
    fromX?: number;
    fromY?: number;
    velocityX?: number;
    velocityY?: number;
    pointerSpeed?: 'fast' | 'balanced' | 'deliberate' | 'slow' | 'medium';
    style?: string;
    phase?: 'idle' | 'moving' | 'clicking' | 'dragging';
    ripple?: boolean;
    rippleProgress?: number;
    animate?: boolean;
    theme?: 'light' | 'dark' | 'system';
    reducedMotion?: boolean;
    captureVisible?: boolean;
  }): Promise<Row | null> {
    return this.call('overlayPointer', args as unknown as Row);
  }

  guide(args: {
    visible: boolean;
    clear?: boolean;
    items?: Array<Row>;
    theme?: 'light' | 'dark' | 'system';
    reducedMotion?: boolean;
    captureVisible?: boolean;
  }): Promise<Row | null> {
    return this.call('overlayGuide', args as unknown as Row);
  }

  confirmPill(args: {
    visible?: boolean;
    requestId?: string;
    language?: 'zh' | 'en';
    label?: string;
    x?: number;
    y?: number;
    timeoutMs?: number;
    autoCountdown?: boolean;
    voice?: boolean;
    progress?: number;
    testKeyEvent?: { keyCode: number; modifiers: number; isRepeat: boolean };
    theme?: 'light' | 'dark' | 'system';
    captureVisible?: boolean;
  }): Promise<Row | null> {
    return this.call('overlayConfirmPill', args as unknown as Row);
  }

  utility(surface: 'notes' | 'diagnostics' | 'canvas', visible: boolean, options: Row = {}): Promise<Row | null> {
    return this.call('overlayUtility', { ...options, surface, visible });
  }

  permissionGuide(args: {
    visible: boolean;
    focusedKind?: string;
    language?: 'zh' | 'en';
    appBundlePath?: string;
    screenRecording?: 'granted' | 'denied' | 'unknown';
    accessibility?: 'granted' | 'denied' | 'unknown';
    microphone?: 'granted' | 'denied' | 'unknown';
    settingsBounds?: { x: number; y: number; width: number; height: number } | null;
    theme?: 'light' | 'dark' | 'system';
    reducedMotion?: boolean;
    captureVisible?: boolean;
  }): Promise<Row | null> {
    return this.call('overlayPermissionGuide', args as unknown as Row);
  }

  snapshot(surface: 'companionIsland' | 'receiptCard' | 'pointer' | 'guide' | 'confirmPill' | 'permissionGuide', outputPath: string): Promise<Row | null> {
    return this.call('overlaySnapshot', { surface, outputPath }, 8000);
  }

  closeAll(): Promise<Row | null> {
    return this.call('overlayCloseAll', {});
  }
}
