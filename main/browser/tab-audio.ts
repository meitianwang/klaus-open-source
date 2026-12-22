export type BrowserTabMuteSource = 'user' | 'agent';

export interface BrowserTabAudioTarget {
  readonly handle: number;
  isAlive(): boolean;
  isAudioMuted(): boolean;
  setAudioMuted(muted: boolean): void;
  isCurrentlyAudible(): boolean;
}

export interface BrowserTabAudioState {
  muted: boolean;
  audible: boolean;
}

export interface BrowserTabAudioControllerDeps {
  resolvePage(handle: number): BrowserTabAudioTarget | undefined;
  onStateChange(): void;
}

function safeBool(read: () => boolean): boolean {
  try {
    return Boolean(read());
  } catch {
    return false;
  }
}

/**
 * Tracks per-tab audio playback and mute intent for the built-in browser.
 *
 * Agent-created or agent-operated tabs default to muted so background pages do
 * not play unexpected audio. Once the user explicitly unmutes a tab, that
 * preference holds for the lifetime of the tab and subsequent agent operations
 * will not re-mute it. Re-muting manually clears the unmute override.
 */
export class BrowserTabAudioController {
  private readonly userUnmuted = new Set<number>();
  private readonly lastAudible = new Map<number, boolean>();

  constructor(private readonly deps: BrowserTabAudioControllerDeps) {}

  getState(handle: number): BrowserTabAudioState {
    const target = this.deps.resolvePage(handle);
    if (!target || !target.isAlive()) return { muted: false, audible: false };
    const muted = safeBool(() => target.isAudioMuted());
    const liveAudible = safeBool(() => target.isCurrentlyAudible());
    const trackedAudible = this.lastAudible.get(handle);
    const audible = trackedAudible === undefined ? liveAudible : (trackedAudible || liveAudible);
    return { muted, audible };
  }

  hasUserUnmuted(handle: number): boolean {
    return this.userUnmuted.has(handle);
  }

  setMuted(
    handle: number,
    muted: boolean,
    source: BrowserTabMuteSource = 'user',
    options: { publish?: boolean } = {},
  ): boolean {
    const target = this.deps.resolvePage(handle);
    if (!target || !target.isAlive()) return false;
    if (source === 'user') {
      if (muted) this.userUnmuted.delete(handle);
      else this.userUnmuted.add(handle);
    } else if (muted && this.userUnmuted.has(handle)) {
      return false;
    }
    const wasMuted = safeBool(() => target.isAudioMuted());
    try {
      target.setAudioMuted(muted);
    } catch {
      return false;
    }
    const isNowMuted = safeBool(() => target.isAudioMuted());
    const changed = wasMuted !== isNowMuted;
    if (changed && options.publish !== false) {
      this.deps.onStateChange();
    }
    return changed;
  }

  applyAgentAutoMute(handle: number, options: { publish?: boolean } = {}): boolean {
    return this.setMuted(handle, true, 'agent', options);
  }

  onAudioStateChanged(handle: number, audible: boolean): boolean {
    const target = this.deps.resolvePage(handle);
    if (!target || !target.isAlive()) return false;
    const prev = this.lastAudible.get(handle) ?? false;
    this.lastAudible.set(handle, audible);
    if (prev !== audible) {
      this.deps.onStateChange();
      return true;
    }
    return false;
  }

  onMediaPlaybackChanged(handle: number): boolean {
    const target = this.deps.resolvePage(handle);
    if (!target || !target.isAlive()) return false;
    const next = safeBool(() => target.isCurrentlyAudible());
    const prev = this.lastAudible.get(handle) ?? false;
    this.lastAudible.set(handle, next);
    if (prev !== next) {
      this.deps.onStateChange();
      return true;
    }
    return false;
  }

  forget(handle: number): void {
    this.userUnmuted.delete(handle);
    this.lastAudible.delete(handle);
  }

  clear(): void {
    this.userUnmuted.clear();
    this.lastAudible.clear();
  }
}
