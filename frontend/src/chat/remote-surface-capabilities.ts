import { desktopRemotePanelAllowed } from '../../../contracts/desktop-remote'
import { parseDeviceIdentity } from '../../bridge/remote-identity'

/** True when a session or scope identity targets a conversation on another computer. */
export function isRemoteScope(scopeId: unknown): boolean {
  return typeof scopeId === 'string' && scopeId.length > 0 && parseDeviceIdentity(scopeId) !== null
}

/** True when a right-side work panel tab kind is supported for remote conversations. */
export function isRemotePanelAllowed(kind: string): boolean {
  return desktopRemotePanelAllowed(kind)
}

/**
 * Coerce a `#artifacts-panel` `data-mode` value onto an engine-backed mode when
 * viewing a remote conversation. Note that `side-chat` is the DOM `data-mode`
 * corresponding to the `side-task` tab kind.
 */
export function coerceRemotePanelMode<T extends string>(
  scopeId: string | null | undefined,
  mode: T,
  fallback: T,
): T {
  if (!isRemoteScope(scopeId)) return mode
  if (mode === 'side-chat') return mode
  return desktopRemotePanelAllowed(mode) ? mode : fallback
}
