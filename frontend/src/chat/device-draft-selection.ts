import { parseDeviceIdentity } from '../../bridge/remote-identity'

export interface DeviceDraftSelection<T> {
  current(): boolean
  prepare(): Promise<T>
  commit(prepared: T): void
  discard?(prepared: T): void
  cleanup?(): Promise<void>
  cleanupFailed?(error: unknown): void
}

export interface DeviceDraftTarget {
  workdir: string | null
  workspaceId: string | null
}

export function editableDeviceTarget(current: DeviceDraftTarget | null, welcome: DeviceDraftTarget): DeviceDraftTarget {
  return current ? { ...current } : { ...welcome }
}

/** Account changes revoke cached remote rows while retaining this computer's sessions. */
export function retainLocalDeviceSessions<T extends { id: string }>(rows: readonly T[]): T[] {
  return rows.filter(row => !parseDeviceIdentity(row.id))
}

/** Prepare without changing the active draft; cleanup belongs to the committed transition. */
export async function selectDeviceDraft<T>(selection: DeviceDraftSelection<T>): Promise<boolean> {
  if (!selection.current()) return false
  const prepared = await selection.prepare()
  if (!selection.current()) {
    selection.discard?.(prepared)
    return false
  }
  selection.commit(prepared)
  if (selection.cleanup) {
    void selection.cleanup().catch(error => selection.cleanupFailed?.(error))
  }
  return true
}

/** Modal dismissal and draft navigation have independent lifetimes. */
export class DeviceDraftRevision {
  private revision = 0
  invalidate(): void { this.revision++ }
  capture(): () => boolean {
    const revision = this.revision
    return () => revision === this.revision
  }
}

export interface DeviceDraftFile {
  kind?: string
  text?: string
  file: { name: string; type: string; size: number }
  sourceFile?: { arrayBuffer(): Promise<ArrayBuffer> }
  sourcePath?: unknown
  uploadPath?: string | null
  uploadHostId?: string | null
  uploading: boolean
  lineCount?: number | null
}

export interface DeviceFileUpload {
  path?: string
  name?: string
  type?: string
  size?: number
  lineCount?: number | null
  ok?: boolean
  error?: unknown
}

export interface DeviceAttachmentTransferTransport {
  invokeDevice(hostId: string | null, channel: string, ...args: unknown[]): Promise<DeviceFileUpload>
  isInlineImage?(name: string, mimeType?: string | null): boolean
  maxBytes?(name: string, mimeType?: string | null): number
}

/** Transfer a single draft attachment to the destination computer using host-native channel payload shapes. */
export async function transferDeviceDraftAttachment(
  entry: DeviceDraftFile,
  targetHostId: string | null,
  transport: DeviceAttachmentTransferTransport,
): Promise<DeviceFileUpload> {
  if (entry.kind === 'pasted-text') {
    if (typeof entry.text === 'string' && entry.text.length > 0) {
      return transport.invokeDevice(targetHostId, 'chat:pasted-text-create', { text: entry.text })
    }
    if ((entry.uploadHostId ?? null) === null && typeof entry.uploadPath === 'string' && entry.uploadPath.length > 0) {
      return transport.invokeDevice(targetHostId, 'chat:upload-path', { path: entry.uploadPath })
    }
    throw new Error('device_attachment_transfer_failed')
  }
  const sourcePath = typeof entry.sourcePath === 'string' && entry.sourcePath ? entry.sourcePath : ''
  const localOwnedPath = (entry.uploadHostId ?? null) === null && typeof entry.uploadPath === 'string' ? entry.uploadPath : ''
  const localPath = sourcePath || localOwnedPath
  if (targetHostId === null && sourcePath) {
    const inlineImage = transport.isInlineImage?.(entry.file.name, entry.file.type) ?? false
    return transport.invokeDevice(null, 'chat:upload-path', {
      path: sourcePath,
      ...(inlineImage ? {} : { reference: true }),
    })
  }
  if (targetHostId && transport.maxBytes && Number(entry.file.size) > transport.maxBytes(entry.file.name, entry.file.type)) {
    throw new Error('file_too_large')
  }
  if (entry.sourceFile) {
    const buffer = await entry.sourceFile.arrayBuffer()
    return transport.invokeDevice(targetHostId, 'chat:upload', {
      name: entry.file.name,
      type: entry.file.type,
      buffer,
    })
  }
  if (localPath) {
    const inlineImage = transport.isInlineImage?.(entry.file.name, entry.file.type) ?? false
    return transport.invokeDevice(targetHostId, 'chat:upload-path', {
      path: localPath,
      ...(!targetHostId && !inlineImage ? { reference: true } : {}),
    })
  }
  throw new Error('device_attachment_transfer_failed')
}

export function deviceDraftFilesOwnedBy(files: readonly DeviceDraftFile[], hostId: string | null): boolean {
  return files.every(file => !file.uploadPath || (file.uploadHostId ?? null) === hostId)
}

/** Transfer draft attachments to the destination computer right before sending without mutating the local draft on failure. */
export async function prepareDeviceDraftFiles<T extends DeviceDraftFile>(
  files: readonly T[],
  to: string | null,
  upload: (entry: T) => Promise<DeviceFileUpload>,
  current: () => boolean,
): Promise<T[]> {
  const prepared: T[] = []
  for (const original of files) {
    if (!current()) throw new DOMException('Device selection cancelled', 'AbortError')
    const entry = { ...original }
    const owner = original.uploadHostId ?? null
    if (owner !== to && original.uploadPath) {
      const hasLocalPath = owner === null && typeof original.uploadPath === 'string' && original.uploadPath.length > 0
      if (!original.sourceFile && !original.sourcePath && !original.text && !hasLocalPath) throw new Error('device_reattach_files')
      const result = await upload(original)
      if (!current()) throw new DOMException('Device selection cancelled', 'AbortError')
      if (result.ok === false || result.error || !result.path) {
        if (result.error === 'file_too_large') throw new Error('file_too_large')
        throw new Error('device_attachment_transfer_failed')
      }
      entry.uploadPath = result.path
      entry.uploadHostId = to
      entry.uploading = false
      entry.file = {
        name: result.name || original.file.name,
        type: result.type || original.file.type,
        size: result.size ?? original.file.size,
      }
      entry.lineCount = result.lineCount ?? original.lineCount
    }
    prepared.push(entry)
  }
  return prepared
}
