// Mounts the startup interrupted-session recovery modal once per renderer.
import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { SessionRecoveryOverlay } from './components'
import { startSessionRecovery } from './store'

let recoveryRoot: Root | null = null

export function mountSessionRecovery(): void {
  if (typeof document === 'undefined' || recoveryRoot) return
  startSessionRecovery()
  const host = document.createElement('div')
  host.id = 'session-recovery-overlay-host'
  document.body.appendChild(host)
  recoveryRoot = createRoot(host)
  flushSync(() => recoveryRoot?.render(<SessionRecoveryOverlay />))
}

/** Test seam and teardown: unmount the host and drop its root. */
export function unmountSessionRecovery(): void {
  recoveryRoot?.unmount()
  recoveryRoot = null
  document.getElementById('session-recovery-overlay-host')?.remove()
}
