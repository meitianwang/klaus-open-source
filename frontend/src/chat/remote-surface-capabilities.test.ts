import { describe, expect, it } from 'bun:test'
import {
  DESKTOP_REMOTE_FORBIDDEN_PANEL_KINDS,
  DESKTOP_REMOTE_PANEL_KINDS,
} from '../../../contracts/desktop-remote'
import {
  coerceRemotePanelMode,
  isRemotePanelAllowed,
  isRemoteScope,
} from './remote-surface-capabilities'

describe('remote-surface-capabilities', () => {
  it('distinguishes remote device scopes from local and bot scopes', () => {
    expect(isRemoteScope('device:office-mac:sess-1')).toBe(true)
    expect(isRemoteScope('device:win-box:ws-9')).toBe(true)
    expect(isRemoteScope('sess-local-1')).toBe(false)
    expect(isRemoteScope('bot-group:room-1')).toBe(false)
    expect(isRemoteScope(null)).toBe(false)
    expect(isRemoteScope(undefined)).toBe(false)
  })

  it('allows only engine-backed right-panel tab kinds on remote computers', () => {
    for (const kind of DESKTOP_REMOTE_PANEL_KINDS) {
      expect(isRemotePanelAllowed(kind)).toBe(true)
    }
    for (const kind of DESKTOP_REMOTE_FORBIDDEN_PANEL_KINDS) {
      expect(isRemotePanelAllowed(kind)).toBe(false)
    }
  })

  it('coerces disallowed right-panel modes to monitor on remote scopes while preserving engine-backed modes', () => {
    expect(coerceRemotePanelMode('device:office-mac:sess-1', 'workspace', 'monitor')).toBe('workspace')
    expect(coerceRemotePanelMode('device:office-mac:sess-1', 'diff', 'monitor')).toBe('diff')
    expect(coerceRemotePanelMode('device:office-mac:sess-1', 'terminal', 'monitor')).toBe('terminal')
    expect(coerceRemotePanelMode('device:office-mac:sess-1', 'side-chat', 'monitor')).toBe('side-chat')
    expect(coerceRemotePanelMode('device:office-mac:sess-1', 'browser', 'monitor')).toBe('monitor')
    expect(coerceRemotePanelMode('device:office-mac:sess-1', 'digram', 'monitor')).toBe('monitor')
    expect(coerceRemotePanelMode('device:office-mac:sess-1', 'model3d', 'monitor')).toBe('monitor')
    expect(coerceRemotePanelMode('device:office-mac:sess-1', 'canvas', 'monitor')).toBe('monitor')
    expect(coerceRemotePanelMode('device:office-mac:sess-1', 'design', 'monitor')).toBe('monitor')
    expect(coerceRemotePanelMode('sess-local-1', 'browser', 'monitor')).toBe('browser')
    expect(coerceRemotePanelMode('sess-local-1', 'digram', 'monitor')).toBe('digram')
  })
})
