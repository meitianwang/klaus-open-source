import { parseDeviceIdentity } from '../../../bridge/remote-identity'
import { parseSidebarUnreadSessions } from '../../../../shared/sidebar-preferences'

export function filterLocalUnreadSessionIds(ids: Iterable<string>): string[] {
  return parseSidebarUnreadSessions([...ids]).filter(id => !parseDeviceIdentity(id))
}

export function mergeScopedUnreadSessionIds(
  existingIds: Iterable<string>,
  hostId: string | null,
  scopedIds: Iterable<string>,
): string[] {
  const normalizedScoped = parseSidebarUnreadSessions([...scopedIds]).filter(id => {
    const parsed = parseDeviceIdentity(id)
    return hostId === null ? !parsed : parsed?.hostId === hostId
  })
  const preserved: string[] = []
  for (const existing of existingIds) {
    const parsed = parseDeviceIdentity(existing)
    const existingHost = parsed?.hostId ?? null
    if (existingHost !== hostId) preserved.push(existing)
  }
  return parseSidebarUnreadSessions([...preserved, ...normalizedScoped])
}
