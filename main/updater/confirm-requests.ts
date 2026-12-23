// Pre-install update confirmations answered through the product window's own dialog.
//
// When active local sessions would be interrupted by restarting into a staged
// update, the host asks the renderer to show an in-app confirmation modal rather
// than a native operating-system dialog so the prompt matches the window theme,
// language, and update overlay transition. Each pending request settles once on
// user response, abort signal, window teardown, or host shutdown.

export interface UpdateInstallConfirmationPrompt {
  version: string;
  activeSessionCount: number;
  activeCronCount?: number;
}

export interface PendingUpdateInstallConfirmation extends UpdateInstallConfirmationPrompt {
  requestId: string;
}

interface ParkedConfirmation {
  resolve: (confirmed: boolean) => void;
  cleanup?: () => void;
}

export class PendingUpdateInstallConfirmations {
  private readonly pending = new Map<string, ParkedConfirmation>();
  private sequence = 0;

  constructor(private readonly onSettled?: (requestId: string) => void) {}

  /**
   * Park one confirmation prompt. The returned promise settles exactly once,
   * defaulting to `false` unless explicitly confirmed through `answer()`.
   */
  request(
    _prompt: UpdateInstallConfirmationPrompt,
    signal?: AbortSignal,
  ): { requestId: string; confirmed: Promise<boolean> } {
    const requestId = `uic-${++this.sequence}`;
    if (signal?.aborted) {
      return { requestId, confirmed: Promise.resolve(false) };
    }
    let resolve!: (confirmed: boolean) => void;
    const confirmed = new Promise<boolean>(done => { resolve = done; });
    const onAbort = (): void => { this.settle(requestId, false); };
    signal?.addEventListener('abort', onAbort, { once: true });
    this.pending.set(requestId, {
      resolve,
      cleanup: signal ? () => { signal.removeEventListener('abort', onAbort); } : undefined,
    });
    return { requestId, confirmed };
  }

  /** Answer one parked confirmation. Returns false when unknown or already settled. */
  answer(requestId: string, confirmed: boolean): boolean {
    return this.settle(requestId, confirmed === true);
  }

  /** Cancel one parked confirmation without installing. */
  cancel(requestId: string): boolean {
    return this.settle(requestId, false);
  }

  /** Number of currently open confirmation requests. */
  size(): number {
    return this.pending.size;
  }

  /** Reject all open confirmations so no install operation hangs on shutdown. */
  clear(): void {
    for (const requestId of [...this.pending.keys()]) this.settle(requestId, false);
  }

  private settle(requestId: string, confirmed: boolean): boolean {
    const parked = this.pending.get(requestId);
    if (!parked) return false;
    this.pending.delete(requestId);
    parked.cleanup?.();
    parked.resolve(confirmed);
    this.onSettled?.(requestId);
    return true;
  }
}
