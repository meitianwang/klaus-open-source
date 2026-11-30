import { randomUUID } from 'node:crypto';
import { DESKTOP_REMOTE_CHUNK_BYTES, DESKTOP_REMOTE_FRAME_LIMIT } from '../../../contracts/desktop-remote';
import type { JsonObject } from '../service-types';

export const DESKTOP_RESPONSE_CHUNK_TYPE = 'desktop_response_chunk';

/** The cloud relay encodes a local JSON frame a second time inside its data string. */
export function desktopLegacyFrameSafe(text: string): boolean {
  return Buffer.byteLength(JSON.stringify(text)) + 1024 <= 36 * 1024 * 1024;
}

export function* desktopResponseFrames(text: string, chunks: boolean, requestId?: string): Generator<string> {
  const bytes = Buffer.byteLength(text);
  if (bytes > DESKTOP_REMOTE_FRAME_LIMIT) throw new Error('Remote response exceeds the logical frame limit');
  if (!chunks || bytes <= DESKTOP_REMOTE_CHUNK_BYTES) {
    if (!desktopLegacyFrameSafe(text)) throw new Error('The receiving computer requires segmented responses');
    yield text;
    return;
  }
  const encoded = Buffer.from(text);
  const count = Math.ceil(encoded.length / DESKTOP_REMOTE_CHUNK_BYTES);
  const transferId = randomUUID();
  for (let index = 0; index < count; index++) {
    yield JSON.stringify({
      type: DESKTOP_RESPONSE_CHUNK_TYPE,
      transferId,
      ...(requestId ? { requestId } : {}),
      index,
      count,
      data: encoded.subarray(index * DESKTOP_REMOTE_CHUNK_BYTES, (index + 1) * DESKTOP_REMOTE_CHUNK_BYTES).toString('base64'),
    });
  }
}

/** A connection owns its incomplete responses; reconnect cannot mix two epochs. */
export class DesktopResponseChunks {
  private readonly assemblies = new Map<string, {
    count: number;
    requestId?: string;
    parts: Map<number, Buffer>;
    bytes: number;
    touchedAt: number;
  }>();

  drop(requestId: string): void {
    for (const [id, row] of this.assemblies) {
      if (row.requestId === requestId) this.assemblies.delete(id);
    }
  }

  receive(frame: JsonObject): JsonObject | undefined {
    const { transferId, index, count, data } = frame;
    if (typeof transferId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(transferId)
      || !Number.isSafeInteger(index) || !Number.isSafeInteger(count)
      || Number(count) < 1 || Number(count) > Math.ceil(DESKTOP_REMOTE_FRAME_LIMIT / DESKTOP_REMOTE_CHUNK_BYTES)
      || Number(index) < 0 || Number(index) >= Number(count)
      || typeof data !== 'string' || data.length > Math.ceil(DESKTOP_REMOTE_CHUNK_BYTES / 3) * 4) {
      throw new Error('Invalid segmented response');
    }
    if (frame.requestId !== undefined && (typeof frame.requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(frame.requestId))) {
      throw new Error('Invalid segmented response request identity');
    }
    const part = Buffer.from(data, 'base64');
    if (!part.length || part.toString('base64') !== data) throw new Error('Invalid segmented response encoding');
    const now = Date.now();
    for (const [id, row] of this.assemblies) {
      if (now - row.touchedAt > 30_000) this.assemblies.delete(id);
    }
    let row = this.assemblies.get(transferId);
    if (!row) {
      if (this.assemblies.size >= 16) throw new Error('Too many incomplete segmented responses');
      row = {
        count: Number(count),
        requestId: typeof frame.requestId === 'string' ? frame.requestId : undefined,
        parts: new Map(),
        bytes: 0,
        touchedAt: now,
      };
      this.assemblies.set(transferId, row);
    }
    const previous = row.parts.get(Number(index));
    if (row.count !== Number(count) || row.requestId !== frame.requestId || (previous && !previous.equals(part))) {
      throw new Error('Segmented response parts disagree');
    }
    if (!previous) {
      row.parts.set(Number(index), part);
      row.bytes += part.length;
    }
    row.touchedAt = now;
    const totalBytes = [...this.assemblies.values()].reduce((sum, value) => sum + value.bytes, 0);
    if (row.bytes > DESKTOP_REMOTE_FRAME_LIMIT || totalBytes > DESKTOP_REMOTE_FRAME_LIMIT * 2) {
      throw new Error('Segmented response memory limit exceeded');
    }
    if (row.parts.size !== row.count) return undefined;
    this.assemblies.delete(transferId);
    const bytes = Buffer.concat(Array.from({ length: row.count }, (_, offset) => row!.parts.get(offset)!));
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('Segmented response must contain a named frame');
    }
    if (row.requestId !== undefined && (value as JsonObject).requestId !== row.requestId) {
      throw new Error('Segmented response request identity changed');
    }
    return value as JsonObject;
  }
}
