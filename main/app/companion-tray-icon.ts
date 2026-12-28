import { existsSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

export type CompanionTrayIconMode = 'idle' | 'listening' | 'speaking' | 'controlling' | 'paused';

interface NativeImageLike {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  resize?(options: { width: number; height: number }): NativeImageLike;
  setTemplateImage?(option: boolean): void;
  addRepresentation?(options: { scaleFactor: number; width: number; height: number; buffer: Buffer }): void;
}

export interface NativeImageFactoryLike {
  createEmpty(): NativeImageLike;
  createFromBuffer(buffer: Buffer, options?: { width?: number; height?: number; scaleFactor?: number }): NativeImageLike;
  createFromPath(path: string): NativeImageLike;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crcBuf]);
}

function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Buffer {
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0; // filter type 0 (None)
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * stride + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const compressed = deflateSync(raw, { level: 6 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function blendPixel(buf: Uint8Array, width: number, height: number, x: number, y: number, r: number, g: number, b: number, alpha: number): void {
  if (x < 0 || y < 0 || x >= width || y >= height || alpha <= 0) return;
  const a = Math.min(1, Math.max(0, alpha));
  const idx = (y * width + x) * 4;
  const dstA = buf[idx + 3]! / 255;
  const outA = a + dstA * (1 - a);
  if (outA <= 0) return;
  const invDst = dstA * (1 - a);
  buf[idx] = Math.round((r * a + buf[idx]! * invDst) / outA);
  buf[idx + 1] = Math.round((g * a + buf[idx + 1]! * invDst) / outA);
  buf[idx + 2] = Math.round((b * a + buf[idx + 2]! * invDst) / outA);
  buf[idx + 3] = Math.round(outA * 255);
}

const MODE_PALETTES: Record<CompanionTrayIconMode, { fill: [number, number, number]; ring: [number, number, number]; badge: [number, number, number] }> = {
  idle: { fill: [100, 116, 139], ring: [71, 85, 105], badge: [148, 163, 184] },
  listening: { fill: [56, 189, 248], ring: [2, 132, 199], badge: [14, 165, 233] },
  speaking: { fill: [129, 140, 248], ring: [79, 70, 229], badge: [99, 102, 241] },
  controlling: { fill: [16, 185, 129], ring: [5, 150, 105], badge: [16, 185, 129] },
  paused: { fill: [245, 158, 11], ring: [217, 119, 6], badge: [245, 158, 11] },
};

/**
 * Render an anti-aliased RGBA PNG icon for the given Screen Companion tray state.
 * Electron's `nativeImage` supports PNG/JPEG buffers but does NOT decode SVG Data URLs,
 * so rasterizing directly to a real PNG guarantees non-empty crisp icons at 1x and 2x.
 */
export function renderCompanionTrayIconPng(mode: CompanionTrayIconMode, size = 36): Buffer {
  const s = Math.max(16, Math.round(size));
  const scale = s / 36;
  const rgba = new Uint8Array(s * s * 4);
  const { fill, ring, badge } = MODE_PALETTES[mode];
  const cx = 18 * scale;
  const cy = 18 * scale;
  const outerR = 12.2 * scale;
  const innerR = 9.0 * scale;
  const coreR = 6.0 * scale;
  const badgeCx = 27.5 * scale;
  const badgeCy = 8.5 * scale;
  const badgeOuterR = 5.4 * scale;
  const badgeInnerR = 3.9 * scale;

  for (let y = 0; y < s; y++) {
    for (let x = 0; x < s; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      const dist = Math.hypot(px - cx, py - cy);

      // Outer status ring with 1px smooth anti-aliasing
      const outerCoverage = Math.min(1, Math.max(0, outerR + 0.6 - dist));
      const innerCut = Math.min(1, Math.max(0, dist - (innerR - 0.6)));
      const ringAlpha = outerCoverage * innerCut;
      if (ringAlpha > 0) {
        blendPixel(rgba, s, s, x, y, ring[0], ring[1], ring[2], ringAlpha);
      }

      if (mode === 'paused') {
        // Two crisp vertical pause bars inside the ring
        const barH = 5.2 * scale;
        const barW = 2.0 * scale;
        const gap = 2.2 * scale;
        const inLeft = Math.abs(px - (cx - gap)) <= barW / 2 && Math.abs(py - cy) <= barH;
        const inRight = Math.abs(px - (cx + gap)) <= barW / 2 && Math.abs(py - cy) <= barH;
        if (inLeft || inRight) {
          blendPixel(rgba, s, s, x, y, fill[0], fill[1], fill[2], 1);
        }
      } else {
        // Inner orb core
        const coreAlpha = Math.min(1, Math.max(0, coreR + 0.6 - dist));
        if (coreAlpha > 0) {
          blendPixel(rgba, s, s, x, y, fill[0], fill[1], fill[2], coreAlpha);
        }
      }

      // Active-state top-right status indicator dot (omitted for idle)
      if (mode !== 'idle') {
        const bDist = Math.hypot(px - badgeCx, py - badgeCy);
        const haloAlpha = Math.min(1, Math.max(0, badgeOuterR + 0.6 - bDist));
        if (haloAlpha > 0) {
          blendPixel(rgba, s, s, x, y, 255, 255, 255, haloAlpha);
        }
        const dotAlpha = Math.min(1, Math.max(0, badgeInnerR + 0.6 - bDist));
        if (dotAlpha > 0) {
          blendPixel(rgba, s, s, x, y, badge[0], badge[1], badge[2], dotAlpha);
        }
      }
    }
  }

  return encodeRgbaPng(s, s, rgba);
}

/**
 * Create a genuine multi-resolution (`@1x` 18×18 + `@2x` 36×36) Electron `NativeImage`
 * for the Screen Companion tray icon. Never uses SVG Data URLs.
 */
export function createCompanionTrayIcon<T extends NativeImageLike>(
  nativeImageFactory: NativeImageFactoryLike,
  mode: CompanionTrayIconMode,
  options: { baseIconPath?: string; platform?: NodeJS.Platform } = {},
): T {
  const platform = options.platform ?? process.platform;
  if (mode === 'idle' && options.baseIconPath && existsSync(options.baseIconPath)) {
    const raw = nativeImageFactory.createFromPath(options.baseIconPath);
    const resized = raw.resize ? raw.resize({ width: 18, height: 18 }) : raw;
    if (!resized.isEmpty()) {
      if (platform === 'darwin') resized.setTemplateImage?.(true);
      return resized as T;
    }
  }

  const png1x = renderCompanionTrayIconPng(mode, 18);
  const png2x = renderCompanionTrayIconPng(mode, 36);
  const img = nativeImageFactory.createEmpty();
  if (typeof img.addRepresentation === 'function') {
    img.addRepresentation({ scaleFactor: 1, width: 18, height: 18, buffer: png1x });
    img.addRepresentation({ scaleFactor: 2, width: 36, height: 36, buffer: png2x });
    if (!img.isEmpty()) return img as T;
  }
  return nativeImageFactory.createFromBuffer(png2x, { width: 18, height: 18, scaleFactor: 2 }) as T;
}
