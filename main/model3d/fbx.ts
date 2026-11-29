import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { inflateSync } from 'node:zlib';
import { Euler, Matrix3, Matrix4, Quaternion, Vector3 } from 'three';
import type { ImportedMesh, ImportedMeshes, ImportedScene } from './io';
import { inspectTextureImage } from './io';
import {
  defaultMaterial,
  emptyDocument,
  parseDocument,
  safeName,
  type AnimationClip3D,
  type AnimationTrack3D,
  type Material3D,
  type MeshBlock,
  type Model3DDocument,
  type Object3DRecord,
  type Skin3D,
  type Texture3D,
  type TextureSlot3D,
} from './model';
import { composeTransform, invertMatrix, matrixToTransform, multiplyMatrices, worldMatrixOf } from './scene-math';
import { encodeTexturePng } from './texture-edit';

function srgbToLinear(c: number): number {
  const v = Math.max(0, Math.min(1, c));
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

const BINARY_MAGIC = 'Kaydara FBX Binary  \0\x1a\0';
const MAX_IMPORT_BYTES = 192 * 1024 * 1024;
const MAX_ARRAY_ELEMENTS = 32_000_000;
const MAX_INFLATE_BYTES = 128 * 1024 * 1024;
const MAX_FBX_NODES = 300_000;
const MAX_FBX_DEPTH = 64;
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 60 * 1024 * 1024;
const MAX_TGA_PIXELS = 16_777_216;
const FBX_KTIME_PER_SECOND = 46_186_158_000;

export interface FbxImportOptions {
  /** Explicit meters-per-FBX-unit override. When omitted, derived from GlobalSettings and scene bounds. */
  unitScale?: number;
}

type FbxScalar = number | boolean | string | Buffer;
type FbxArray = Float32Array | Float64Array | Int32Array | Uint8Array | number[];
type FbxProp = FbxScalar | FbxArray;

interface FbxNode {
  name: string;
  props: FbxProp[];
  children: FbxNode[];
}

interface FbxConnection {
  kind: 'OO' | 'OP' | 'PO' | 'PP';
  childId: string;
  parentId: string;
  property?: string;
}

interface DecodedImage {
  mimeType: 'image/png' | 'image/jpeg';
  bytes: Buffer;
  width: number;
  height: number;
  hasAlpha: boolean;
  sourcePath?: string;
}

const EULER_ORDERS: readonly Euler['order'][] = ['ZYX', 'YZX', 'XZY', 'ZXY', 'YXZ', 'XYZ'];
const PRODUCER_CAMERAS = new Set([
  'Producer Perspective',
  'Producer Top',
  'Producer Bottom',
  'Producer Front',
  'Producer Back',
  'Producer Right',
  'Producer Left',
]);

// ───────────────────────────── TGA → PNG decoder ─────────────────────────────

/** Decode 8/15/16/24/32-bit uncompressed or RLE TGA images into non-interlaced RGBA PNG bytes. */
export function decodeTgaToPng(input: Buffer): { png: Buffer; width: number; height: number; hasAlpha: boolean } {
  if (input.length < 18) throw new Error('Invalid TGA image: header is shorter than 18 bytes.');
  const idLength = input[0]!;
  const colorMapType = input[1]!;
  const imageType = input[2]!;
  const colorMapOrigin = input.readUInt16LE(3);
  const colorMapLength = input.readUInt16LE(5);
  const colorMapDepth = input[7]!;
  const width = input.readUInt16LE(12);
  const height = input.readUInt16LE(14);
  const pixelDepth = input[16]!;
  const descriptor = input[17]!;

  if (width < 1 || height < 1 || width * height > MAX_TGA_PIXELS) {
    throw new Error('Invalid TGA image dimensions or pixel count limit exceeded.');
  }
  const isIndexed = imageType === 1 || imageType === 9;
  const isRgb = imageType === 2 || imageType === 10;
  const isGrey = imageType === 3 || imageType === 11;
  const isRle = imageType >= 9 && imageType <= 11;
  if (!isIndexed && !isRgb && !isGrey) {
    throw new Error(`Unsupported TGA image type ${imageType}.`);
  }
  if (isIndexed && (colorMapType !== 1 || colorMapLength < 1 || ![15, 16, 24, 32].includes(colorMapDepth) || ![8, 16].includes(pixelDepth))) {
    throw new Error('Invalid TGA color-map header.');
  }
  if (isRgb && (colorMapType > 1 || ![15, 16, 24, 32].includes(pixelDepth))) {
    throw new Error(`Unsupported TGA RGB bit depth ${pixelDepth}.`);
  }
  if (isGrey && ![8, 16].includes(pixelDepth)) {
    throw new Error(`Unsupported TGA grayscale bit depth ${pixelDepth}.`);
  }

  let offset = 18 + idLength;
  const mapEntryBytes = colorMapType === 1 ? Math.ceil(colorMapDepth / 8) : 0;
  const paletteBytes = colorMapType === 1 ? colorMapLength * mapEntryBytes : 0;
  if (offset + paletteBytes > input.length) throw new Error('Truncated TGA color map.');
  const palette = colorMapType === 1 ? input.subarray(offset, offset + paletteBytes) : null;
  offset += paletteBytes;

  const bytesPerPixel = Math.ceil(pixelDepth / 8);
  const pixelCount = width * height;
  const rawTotal = pixelCount * bytesPerPixel;
  let raw: Uint8Array;

  if (isRle) {
    raw = new Uint8Array(rawTotal);
    let out = 0;
    while (out < rawTotal) {
      if (offset >= input.length) throw new Error('Truncated TGA RLE stream.');
      const header = input[offset++]!;
      const count = (header & 0x7f) + 1;
      const chunkBytes = count * bytesPerPixel;
      if (out + chunkBytes > rawTotal) throw new Error('TGA RLE packet overflows image bounds.');
      if (header & 0x80) {
        if (offset + bytesPerPixel > input.length) throw new Error('Truncated TGA RLE repeat pixel.');
        for (let i = 0; i < count; i++) {
          for (let b = 0; b < bytesPerPixel; b++) raw[out + i * bytesPerPixel + b] = input[offset + b]!;
        }
        offset += bytesPerPixel;
      } else {
        if (offset + chunkBytes > input.length) throw new Error('Truncated TGA RLE raw packet.');
        raw.set(input.subarray(offset, offset + chunkBytes), out);
        offset += chunkBytes;
      }
      out += chunkBytes;
    }
  } else {
    if (offset + rawTotal > input.length) throw new Error('Truncated uncompressed TGA pixel buffer.');
    raw = new Uint8Array(input.buffer, input.byteOffset + offset, rawTotal);
  }

  const rgba = new Uint8Array(pixelCount * 4);
  const topOrigin = (descriptor & 0x20) !== 0;
  const rightOrigin = (descriptor & 0x10) !== 0;
  const alphaBits = descriptor & 0x0f;
  let minAlpha = 255;
  let maxAlpha = 0;

  const decodeColor = (buf: Uint8Array, pos: number, depth: number, target: Uint8Array, dst: number): void => {
    if (depth === 32) {
      const a = buf[pos + 3]!;
      target[dst] = buf[pos + 2]!;
      target[dst + 1] = buf[pos + 1]!;
      target[dst + 2] = buf[pos]!;
      target[dst + 3] = a;
      if (a < minAlpha) minAlpha = a;
      if (a > maxAlpha) maxAlpha = a;
    } else if (depth === 24) {
      target[dst] = buf[pos + 2]!;
      target[dst + 1] = buf[pos + 1]!;
      target[dst + 2] = buf[pos]!;
      target[dst + 3] = 255;
      maxAlpha = 255;
    } else {
      const word = buf[pos]! | (buf[pos + 1]! << 8);
      const r5 = (word >> 10) & 0x1f;
      const g5 = (word >> 5) & 0x1f;
      const b5 = word & 0x1f;
      const a = depth === 16 && alphaBits > 0 ? ((word & 0x8000) ? 255 : 0) : 255;
      target[dst] = (r5 << 3) | (r5 >> 2);
      target[dst + 1] = (g5 << 3) | (g5 >> 2);
      target[dst + 2] = (b5 << 3) | (b5 >> 2);
      target[dst + 3] = a;
      if (a < minAlpha) minAlpha = a;
      if (a > maxAlpha) maxAlpha = a;
    }
  };

  for (let y = 0; y < height; y++) {
    const dstY = topOrigin ? y : height - 1 - y;
    for (let x = 0; x < width; x++) {
      const dstX = rightOrigin ? width - 1 - x : x;
      const srcIdx = (y * width + x) * bytesPerPixel;
      const dstIdx = (dstY * width + dstX) * 4;
      if (isIndexed) {
        const rawIndex = bytesPerPixel === 2 ? (raw[srcIdx]! | (raw[srcIdx + 1]! << 8)) : raw[srcIdx]!;
        const palIndex = rawIndex - colorMapOrigin;
        if (!palette || palIndex < 0 || palIndex >= colorMapLength) {
          throw new Error('TGA palette index is out of bounds.');
        }
        decodeColor(palette, palIndex * mapEntryBytes, colorMapDepth, rgba, dstIdx);
      } else if (isRgb) {
        decodeColor(raw, srcIdx, pixelDepth, rgba, dstIdx);
      } else if (pixelDepth === 8) {
        const lum = raw[srcIdx]!;
        rgba[dstIdx] = lum;
        rgba[dstIdx + 1] = lum;
        rgba[dstIdx + 2] = lum;
        rgba[dstIdx + 3] = 255;
        maxAlpha = 255;
      } else {
        const lum = raw[srcIdx]!;
        const a = raw[srcIdx + 1]!;
        rgba[dstIdx] = lum;
        rgba[dstIdx + 1] = lum;
        rgba[dstIdx + 2] = lum;
        rgba[dstIdx + 3] = a;
        if (a < minAlpha) minAlpha = a;
        if (a > maxAlpha) maxAlpha = a;
      }
    }
  }

  // DirectX/UE exporters frequently write X8R8G8B8 32-bit TGAs with alphaBits=0 and all alpha=0.
  if (pixelDepth === 32 && alphaBits === 0 && maxAlpha === 0) {
    for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
    minAlpha = 255;
    maxAlpha = 255;
  }

  return {
    png: encodeTexturePng(width, height, rgba),
    width,
    height,
    hasAlpha: minAlpha < 250,
  };
}

// ───────────────────────── Binary & ASCII FBX parsers ─────────────────────────

function parseBinaryFbx(buffer: Buffer): FbxNode[] {
  if (buffer.length < 27) throw new Error('Invalid binary FBX header.');
  const version = buffer.readUInt32LE(23);
  if (version < 6000 || version > 9999) throw new Error(`Unsupported binary FBX version ${version}.`);
  const is64 = version >= 7500;
  const headerBytes = is64 ? 25 : 13;
  let offset = 27;
  let nodeCount = 0;

  const readUint64Safe = (pos: number, label: string): number => {
    const value = buffer.readBigUInt64LE(pos);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`FBX ${label} exceeds safe bounds.`);
    return Number(value);
  };

  const readArray = (typeCode: string): FbxArray => {
    if (offset + 12 > buffer.length) throw new Error('Truncated FBX array header.');
    const count = buffer.readUInt32LE(offset);
    const encoding = buffer.readUInt32LE(offset + 4);
    const byteLength = buffer.readUInt32LE(offset + 8);
    offset += 12;
    if (count > MAX_ARRAY_ELEMENTS) throw new Error('FBX array exceeds the 32M element limit.');
    if (offset + byteLength > buffer.length) throw new Error('Truncated FBX array payload.');
    const stride = typeCode === 'd' || typeCode === 'l' ? 8 : typeCode === 'f' || typeCode === 'i' ? 4 : 1;
    const expectedBytes = count * stride;
    if (expectedBytes > MAX_INFLATE_BYTES) throw new Error('FBX array exceeds memory limit.');
    const slice = buffer.subarray(offset, offset + byteLength);
    offset += byteLength;
    const raw = encoding === 0
      ? slice
      : encoding === 1
        ? inflateSync(slice, { maxOutputLength: expectedBytes })
        : (() => { throw new Error(`Unsupported FBX array encoding ${encoding}.`); })();
    if (raw.length !== expectedBytes) throw new Error('FBX array byte length does not match its element count.');

    if (typeCode === 'f') {
      const out = new Float32Array(count);
      for (let i = 0; i < count; i++) out[i] = raw.readFloatLE(i * 4);
      return out;
    }
    if (typeCode === 'd') {
      const out = new Float64Array(count);
      for (let i = 0; i < count; i++) out[i] = raw.readDoubleLE(i * 8);
      return out;
    }
    if (typeCode === 'i') {
      const out = new Int32Array(count);
      for (let i = 0; i < count; i++) out[i] = raw.readInt32LE(i * 4);
      return out;
    }
    if (typeCode === 'l') {
      const out = new Array<number>(count);
      for (let i = 0; i < count; i++) out[i] = Number(raw.readBigInt64LE(i * 8));
      return out;
    }
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  };

  const readNode = (limit: number, depth: number): FbxNode | null => {
    if (depth > MAX_FBX_DEPTH) throw new Error('FBX node nesting exceeds maximum depth.');
    if (offset + headerBytes > limit) return null;
    const endOffset = is64 ? readUint64Safe(offset, 'endOffset') : buffer.readUInt32LE(offset);
    const numProps = is64 ? readUint64Safe(offset + 8, 'numProperties') : buffer.readUInt32LE(offset + 4);
    const propListLen = is64 ? readUint64Safe(offset + 16, 'propertyListLen') : buffer.readUInt32LE(offset + 8);
    const nameLen = buffer[offset + (is64 ? 24 : 12)]!;
    offset += headerBytes;

    if (endOffset === 0 && numProps === 0 && propListLen === 0 && nameLen === 0) return null;
    if (++nodeCount > MAX_FBX_NODES) throw new Error('FBX scene exceeds maximum node count.');
    if (endOffset < offset + nameLen + propListLen || endOffset > buffer.length) {
      throw new Error('Malformed binary FBX record bounds.');
    }

    const name = buffer.toString('utf8', offset, offset + nameLen);
    offset += nameLen;
    const propsEnd = offset + propListLen;
    const props: FbxProp[] = [];
    for (let i = 0; i < numProps; i++) {
      if (offset >= propsEnd) throw new Error('Truncated FBX property list.');
      const code = String.fromCharCode(buffer[offset++]!);
      if (code === 'Y') {
        props.push(buffer.readInt16LE(offset));
        offset += 2;
      } else if (code === 'C') {
        props.push(buffer[offset++]! !== 0);
      } else if (code === 'I') {
        props.push(buffer.readInt32LE(offset));
        offset += 4;
      } else if (code === 'F') {
        props.push(buffer.readFloatLE(offset));
        offset += 4;
      } else if (code === 'D') {
        props.push(buffer.readDoubleLE(offset));
        offset += 8;
      } else if (code === 'L') {
        // Keep 64-bit IDs lossless as decimal strings when outside safe integer range,
        // or store exact stringified bigint when needed; string-convertible via idString().
        const big = buffer.readBigInt64LE(offset);
        offset += 8;
        props.push(big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big.toString());
      } else if (code === 'S' || code === 'R') {
        const len = buffer.readUInt32LE(offset);
        offset += 4;
        if (offset + len > propsEnd) throw new Error('Truncated FBX string or raw property.');
        props.push(code === 'S' ? buffer.toString('utf8', offset, offset + len) : Buffer.from(buffer.subarray(offset, offset + len)));
        offset += len;
      } else if (code === 'f' || code === 'd' || code === 'l' || code === 'i' || code === 'b' || code === 'c') {
        props.push(readArray(code));
      } else {
        throw new Error(`Unsupported FBX property type '${code}'.`);
      }
    }
    offset = propsEnd;

    const children: FbxNode[] = [];
    while (offset < endOffset) {
      if (offset + headerBytes === endOffset) {
        let allZero = true;
        for (let k = 0; k < headerBytes; k++) if (buffer[offset + k] !== 0) { allZero = false; break; }
        if (allZero) { offset = endOffset; break; }
      }
      const child = readNode(endOffset, depth + 1);
      if (!child) break;
      children.push(child);
    }
    offset = endOffset;
    return { name, props, children };
  };

  const roots: FbxNode[] = [];
  while (offset + headerBytes <= buffer.length) {
    const node = readNode(buffer.length, 0);
    if (!node) break;
    roots.push(node);
  }
  return roots;
}

type AsciiToken =
  | { kind: 'ident'; value: string }
  | { kind: 'string'; value: string }
  | { kind: 'number'; raw: string }
  | { kind: 'star'; count: number }
  | { kind: 'punct'; value: ':' | ',' | '{' | '}' };

function tokenizeAsciiFbx(text: string): AsciiToken[] {
  const tokens: AsciiToken[] = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    const ch = text.charCodeAt(i);
    if (ch <= 32) { i++; continue; }
    if (ch === 59) { // ';' comment
      while (i < n && text.charCodeAt(i) !== 10) i++;
      continue;
    }
    if (ch === 58 || ch === 44 || ch === 123 || ch === 125) {
      tokens.push({ kind: 'punct', value: text[i++] as ':' | ',' | '{' | '}' });
      continue;
    }
    if (ch === 34) { // '"'
      i++;
      const start = i;
      while (i < n && text.charCodeAt(i) !== 34) i++;
      if (i >= n) throw new Error('Unterminated string literal in ASCII FBX.');
      tokens.push({ kind: 'string', value: text.slice(start, i) });
      i++;
      continue;
    }
    if (ch === 42) { // '*123'
      i++;
      const start = i;
      while (i < n && text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) i++;
      const count = Number(text.slice(start, i));
      if (!Number.isInteger(count) || count < 0 || count > MAX_ARRAY_ELEMENTS) {
        throw new Error('Invalid array count in ASCII FBX.');
      }
      tokens.push({ kind: 'star', count });
      continue;
    }
    if ((ch >= 48 && ch <= 57) || ch === 45 || ch === 43 || ch === 46) {
      const start = i;
      i++;
      while (i < n) {
        const c = text.charCodeAt(i);
        if ((c >= 48 && c <= 57) || c === 46 || c === 101 || c === 69 || c === 43 || c === 45) i++;
        else break;
      }
      tokens.push({ kind: 'number', raw: text.slice(start, i) });
      continue;
    }
    const start = i;
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c <= 32 || c === 58 || c === 44 || c === 123 || c === 125 || c === 34 || c === 59) break;
      i++;
    }
    tokens.push({ kind: 'ident', value: text.slice(start, i) });
  }
  return tokens;
}

function parseAsciiScalar(raw: string): number | string {
  if (/^[+-]?\d+$/.test(raw)) {
    const big = BigInt(raw);
    if (big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(big);
    return big.toString();
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`Invalid numeric literal '${raw}' in ASCII FBX.`);
  return value;
}

function parseAsciiFbx(text: string): FbxNode[] {
  if (!text.includes('FBXHeaderExtension') && !text.includes('Objects:') && !text.includes('FBXVersion')) {
    throw new Error('File is neither a valid binary FBX nor an ASCII FBX document.');
  }
  const tokens = tokenizeAsciiFbx(text);
  let cursor = 0;
  let nodeCount = 0;

  const parseNodeList = (untilBrace: boolean, depth: number): FbxNode[] => {
    if (depth > MAX_FBX_DEPTH) throw new Error('ASCII FBX exceeds maximum nesting depth.');
    const list: FbxNode[] = [];
    while (cursor < tokens.length) {
      const tok = tokens[cursor]!;
      if (tok.kind === 'punct' && tok.value === '}') {
        if (!untilBrace) throw new Error('Unexpected closing brace in ASCII FBX.');
        cursor++;
        return list;
      }
      if (tok.kind !== 'ident') throw new Error('Expected node identifier in ASCII FBX.');
      const name = tok.value;
      cursor++;
      const colon = tokens[cursor];
      if (!colon || colon.kind !== 'punct' || colon.value !== ':') {
        throw new Error(`Expected ':' after ASCII FBX node '${name}'.`);
      }
      cursor++;
      if (++nodeCount > MAX_FBX_NODES) throw new Error('ASCII FBX exceeds maximum node count.');

      // FBX 7.x array syntax: Name: *N { a: v0, v1, ... }
      if (tokens[cursor]?.kind === 'star') {
        const expected = (tokens[cursor] as { kind: 'star'; count: number }).count;
        cursor++;
        const open = tokens[cursor++];
        if (!open || open.kind !== 'punct' || open.value !== '{') throw new Error(`Expected '{' for FBX array '${name}'.`);
        const values: number[] = [];
        if (tokens[cursor]?.kind === 'ident' && (tokens[cursor] as { kind: 'ident'; value: string }).value === 'a') {
          cursor++;
          if (tokens[cursor]?.kind === 'punct' && (tokens[cursor] as { kind: 'punct'; value: string }).value === ':') cursor++;
          while (cursor < tokens.length) {
            const t = tokens[cursor]!;
            if (t.kind === 'punct' && t.value === '}') break;
            if (t.kind === 'punct' && t.value === ',') { cursor++; continue; }
            if (t.kind !== 'number') throw new Error(`Non-numeric element in FBX array '${name}'.`);
            const v = Number(t.raw);
            if (!Number.isFinite(v)) throw new Error(`Non-finite element in FBX array '${name}'.`);
            values.push(v);
            cursor++;
          }
        }
        const close = tokens[cursor++];
        if (!close || close.kind !== 'punct' || close.value !== '}') throw new Error(`Unclosed FBX array '${name}'.`);
        void expected;
        list.push({ name, props: [values], children: [] });
        continue;
      }

      const props: FbxProp[] = [];
      let children: FbxNode[] = [];
      while (cursor < tokens.length) {
        const t = tokens[cursor]!;
        if (t.kind === 'punct' && t.value === '{') {
          cursor++;
          children = parseNodeList(true, depth + 1);
          break;
        }
        if (t.kind === 'punct' && t.value === '}') break;
        if (t.kind === 'punct' && t.value === ',') { cursor++; continue; }
        // Next sibling node starts with `Ident :`
        if (t.kind === 'ident' && tokens[cursor + 1]?.kind === 'punct' && (tokens[cursor + 1] as { kind: 'punct'; value: string }).value === ':') {
          break;
        }
        if (t.kind === 'string') {
          // Multi-chunk base64 strings in Content: ,"chunk1","chunk2"
          let combined = t.value;
          cursor++;
          while (
            name === 'Content' &&
            tokens[cursor]?.kind === 'punct' &&
            (tokens[cursor] as { kind: 'punct'; value: string }).value === ',' &&
            tokens[cursor + 1]?.kind === 'string'
          ) {
            cursor++;
            combined += (tokens[cursor] as { kind: 'string'; value: string }).value;
            cursor++;
          }
          props.push(combined);
        } else if (t.kind === 'number') {
          props.push(parseAsciiScalar(t.raw));
          cursor++;
        } else if (t.kind === 'ident') {
          props.push(t.value === 'T' || t.value === 'Y' ? true : t.value === 'F' || t.value === 'N' ? false : t.value);
          cursor++;
        } else {
          throw new Error('Unexpected token in ASCII FBX property list.');
        }
      }

      // Legacy FBX 6.x inline numeric arrays (e.g. Vertices: x, y, z, ...)
      if (
        !children.length &&
        props.length > 1 &&
        ['Vertices', 'PolygonVertexIndex', 'Normals', 'UV', 'UVIndex', 'NormalIndex', 'NormalsIndex', 'Materials', 'Colors', 'ColorIndex', 'Indexes', 'Weights', 'Transform', 'TransformLink', 'Matrix', 'KeyValueFloat', 'KeyTime'].includes(name) &&
        props.every(p => typeof p === 'number')
      ) {
        list.push({ name, props: [props as number[]], children: [] });
      } else {
        list.push({ name, props, children });
      }
    }
    if (untilBrace) throw new Error('Unclosed block in ASCII FBX.');
    return list;
  };

  return parseNodeList(false, 0);
}

// ───────────────────── FBX property & object helpers ─────────────────────

function findChild(node: FbxNode | undefined, name: string): FbxNode | undefined {
  return node?.children.find(child => child.name === name);
}

function findChildren(node: FbxNode | undefined, name: string): FbxNode[] {
  return node ? node.children.filter(child => child.name === name) : [];
}

function idOf(value: FbxProp | undefined): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(Math.trunc(value));
  throw new Error('Missing or invalid FBX object identifier.');
}

function splitAttrName(raw: FbxProp | undefined): { name: string; kind: string } {
  if (typeof raw !== 'string') return { name: '', kind: '' };
  if (raw.includes('\x00\x01')) {
    const [left, right] = raw.split('\x00\x01');
    return { name: (left ?? '').trim(), kind: (right ?? '').trim() };
  }
  if (raw.includes('::')) {
    const idx = raw.indexOf('::');
    return { kind: raw.slice(0, idx).trim(), name: raw.slice(idx + 2).trim() };
  }
  return { name: raw.trim(), kind: '' };
}

function numArray(node: FbxNode | undefined): number[] {
  if (!node || !node.props.length) return [];
  const first = node.props[0];
  if (first instanceof Float32Array || first instanceof Float64Array || first instanceof Int32Array || first instanceof Uint8Array) {
    return Array.from(first);
  }
  if (Array.isArray(first)) return first;
  if (node.props.every(p => typeof p === 'number')) return node.props as number[];
  return [];
}

type PropMap = Map<string, FbxProp[]>;

function readProperties(node: FbxNode | undefined): PropMap {
  const map: PropMap = new Map();
  if (!node) return map;
  const p70 = findChild(node, 'Properties70');
  if (p70) {
    for (const p of p70.children) {
      if (p.name === 'P' && typeof p.props[0] === 'string') {
        map.set(p.props[0], p.props.slice(4));
      }
    }
  }
  const p60 = findChild(node, 'Properties60');
  if (p60) {
    for (const p of p60.children) {
      if (p.name === 'Property' && typeof p.props[0] === 'string' && !map.has(p.props[0])) {
        map.set(p.props[0], p.props.slice(3));
      }
    }
  }
  return map;
}

function propNumber(props: PropMap, key: string, fallback: number): number {
  const v = props.get(key)?.[0];
  return typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && Number.isFinite(Number(v)) ? Number(v) : fallback;
}

function propVec3(props: PropMap, key: string, fallback: [number, number, number]): [number, number, number] {
  const v = props.get(key);
  if (!v || v.length < 3) return [...fallback];
  const x = Number(v[0]), y = Number(v[1]), z = Number(v[2]);
  return [Number.isFinite(x) ? x : fallback[0], Number.isFinite(y) ? y : fallback[1], Number.isFinite(z) ? z : fallback[2]];
}

// ───────────────────── Coordinate basis & FBX transforms ─────────────────────

interface BasisConversion {
  /** 3x3 orthogonal rotation/reflection mapping FBX direction vectors to Document (+X right, -Y front, +Z up). */
  basis3: Matrix3;
  /** 4x4 pure basis matrix (scale = 1). */
  basis4: Matrix4;
  /** True when the FBX coordinate system is left-handed (det < 0), requiring triangle winding flip. */
  flipWinding: boolean;
}

function buildAxisBasis(globalProps: PropMap): BasisConversion {
  const upAxis = Math.trunc(propNumber(globalProps, 'UpAxis', 1));
  const upSign = propNumber(globalProps, 'UpAxisSign', 1) >= 0 ? 1 : -1;
  const frontParity = Math.trunc(propNumber(globalProps, 'FrontAxis', 2));
  const frontSign = propNumber(globalProps, 'FrontAxisSign', 1) >= 0 ? 1 : -1;
  const coordAxis = Math.trunc(propNumber(globalProps, 'CoordAxis', 0));
  const coordSign = propNumber(globalProps, 'CoordAxisSign', 1) >= 0 ? 1 : -1;

  const axisVec = (idx: number, sign: number): Vector3 => {
    const v = new Vector3();
    if (idx === 0) v.x = sign;
    else if (idx === 1) v.y = sign;
    else v.z = sign;
    return v;
  };

  // In Autodesk FbxAxisSystem, FrontAxis is parity (1 = even, 2 = odd) among the two non-Up axes.
  let frontAxis: number;
  if (upAxis === 0) frontAxis = frontParity === 1 ? 1 : 2;
  else if (upAxis === 1) frontAxis = frontParity === 1 ? 0 : 2;
  else frontAxis = frontParity === 1 ? 0 : 1;
  if (frontAxis === coordAxis || frontAxis === upAxis) {
    frontAxis = [0, 1, 2].find(a => a !== upAxis && a !== coordAxis) ?? 2;
  }

  const fbxRight = axisVec(coordAxis, coordSign);
  const fbxUp = axisVec(upAxis, upSign);
  const fbxFront = axisVec(frontAxis, frontSign);

  // Document convention: Right = +X (1,0,0), Front = -Y (0,-1,0), Up = +Z (0,0,1).
  // We want R * fbxRight = (1,0,0), R * fbxFront = (0,-1,0), R * fbxUp = (0,0,1).
  // Since fbxRight/fbxFront/fbxUp are signed unit axes, F = [fbxRight | -fbxFront | fbxUp] is orthogonal,
  // and R * F = I  =>  R = F^T = F^{-1}.
  const f4 = new Matrix4().makeBasis(fbxRight, fbxFront.clone().negate(), fbxUp);
  const basis4 = f4.clone().transpose();
  const basis3 = new Matrix3().setFromMatrix4(basis4);
  const flipWinding = basis3.determinant() < 0;
  return { basis3, basis4, flipWinding };
}

function degToRadVec(deg: [number, number, number]): [number, number, number] {
  const k = Math.PI / 180;
  return [deg[0] * k, deg[1] * k, deg[2] * k];
}

interface NodeTransformProps {
  translation: [number, number, number];
  rotationDeg: [number, number, number];
  scale: [number, number, number];
  preRotationDeg: [number, number, number] | null;
  postRotationDeg: [number, number, number] | null;
  rotationOffset: [number, number, number];
  rotationPivot: [number, number, number];
  scalingOffset: [number, number, number];
  scalingPivot: [number, number, number];
  rotationOrder: number;
  geoTranslation: [number, number, number];
  geoRotationDeg: [number, number, number];
  geoScale: [number, number, number];
}

function readNodeTransformProps(props: PropMap): NodeTransformProps {
  return {
    translation: propVec3(props, 'Lcl Translation', [0, 0, 0]),
    rotationDeg: propVec3(props, 'Lcl Rotation', [0, 0, 0]),
    scale: propVec3(props, 'Lcl Scaling', [1, 1, 1]),
    preRotationDeg: props.has('PreRotation') ? propVec3(props, 'PreRotation', [0, 0, 0]) : null,
    postRotationDeg: props.has('PostRotation') ? propVec3(props, 'PostRotation', [0, 0, 0]) : null,
    rotationOffset: propVec3(props, 'RotationOffset', [0, 0, 0]),
    rotationPivot: propVec3(props, 'RotationPivot', [0, 0, 0]),
    scalingOffset: propVec3(props, 'ScalingOffset', [0, 0, 0]),
    scalingPivot: propVec3(props, 'ScalingPivot', [0, 0, 0]),
    rotationOrder: Math.max(0, Math.min(5, Math.trunc(propNumber(props, 'RotationOrder', 0)))),
    geoTranslation: propVec3(props, 'GeometricTranslation', [0, 0, 0]),
    geoRotationDeg: propVec3(props, 'GeometricRotation', [0, 0, 0]),
    geoScale: propVec3(props, 'GeometricScaling', [1, 1, 1]),
  };
}

/**
 * Autodesk FBX SDK local node evaluation:
 * L = T * Roff * Rp * Rpre * R * Rpost^{-1} * Rp^{-1} * Soff * Sp * S * Sp^{-1}
 * Extrinsic FBX XYZ rotation order i maps to intrinsic Three.js order EULER_ORDERS[i].
 */
function composeFbxLocalMatrix(
  tf: NodeTransformProps,
  overrideT?: [number, number, number],
  overrideRDeg?: [number, number, number],
  overrideS?: [number, number, number],
): Matrix4 {
  const t = overrideT ?? tf.translation;
  const rDeg = overrideRDeg ?? tf.rotationDeg;
  const s = overrideS ?? tf.scale;
  const order = EULER_ORDERS[tf.rotationOrder] ?? 'ZYX';

  const out = new Matrix4().makeTranslation(t[0], t[1], t[2]);
  const m = new Matrix4();
  if (tf.rotationOffset[0] || tf.rotationOffset[1] || tf.rotationOffset[2]) {
    out.multiply(m.makeTranslation(tf.rotationOffset[0], tf.rotationOffset[1], tf.rotationOffset[2]));
  }
  if (tf.rotationPivot[0] || tf.rotationPivot[1] || tf.rotationPivot[2]) {
    out.multiply(m.makeTranslation(tf.rotationPivot[0], tf.rotationPivot[1], tf.rotationPivot[2]));
  }
  if (tf.preRotationDeg) {
    const pre = degToRadVec(tf.preRotationDeg);
    out.multiply(m.makeRotationFromEuler(new Euler(pre[0], pre[1], pre[2], 'ZYX')));
  }
  const rot = degToRadVec(rDeg);
  out.multiply(m.makeRotationFromEuler(new Euler(rot[0], rot[1], rot[2], order)));
  if (tf.postRotationDeg) {
    const post = degToRadVec(tf.postRotationDeg);
    out.multiply(m.makeRotationFromEuler(new Euler(post[0], post[1], post[2], 'ZYX')).invert());
  }
  if (tf.rotationPivot[0] || tf.rotationPivot[1] || tf.rotationPivot[2]) {
    out.multiply(m.makeTranslation(-tf.rotationPivot[0], -tf.rotationPivot[1], -tf.rotationPivot[2]));
  }
  if (tf.scalingOffset[0] || tf.scalingOffset[1] || tf.scalingOffset[2]) {
    out.multiply(m.makeTranslation(tf.scalingOffset[0], tf.scalingOffset[1], tf.scalingOffset[2]));
  }
  if (tf.scalingPivot[0] || tf.scalingPivot[1] || tf.scalingPivot[2]) {
    out.multiply(m.makeTranslation(tf.scalingPivot[0], tf.scalingPivot[1], tf.scalingPivot[2]));
  }
  out.multiply(m.makeScale(s[0], s[1], s[2]));
  if (tf.scalingPivot[0] || tf.scalingPivot[1] || tf.scalingPivot[2]) {
    out.multiply(m.makeTranslation(-tf.scalingPivot[0], -tf.scalingPivot[1], -tf.scalingPivot[2]));
  }
  return out;
}

function composeFbxGeometricMatrix(tf: NodeTransformProps): Matrix4 {
  const m = new Matrix4().makeTranslation(tf.geoTranslation[0], tf.geoTranslation[1], tf.geoTranslation[2]);
  const rot = degToRadVec(tf.geoRotationDeg);
  m.multiply(new Matrix4().makeRotationFromEuler(new Euler(rot[0], rot[1], rot[2], 'ZYX')));
  m.multiply(new Matrix4().makeScale(tf.geoScale[0], tf.geoScale[1], tf.geoScale[2]));
  return m;
}

/** Similarity transform C * M_fbx * C^{-1}, where C = diag(unitScale * basis3, 1). */
function convertFbxMatrixToDoc(fbxMatrix: Matrix4, basis4: Matrix4, basisInv4: Matrix4, unitScale: number): number[] {
  const converted = new Matrix4().multiplyMatrices(basis4, fbxMatrix).multiply(basisInv4);
  const elements = converted.toArray();
  elements[12]! *= unitScale;
  elements[13]! *= unitScale;
  elements[14]! *= unitScale;
  return elements;
}

// ───────────────────── Safe texture loading & PBR slots ─────────────────────

interface AssetFileIndex {
  rootReal: string;
  byRelLower: Map<string, string>;
  byBaseLower: Map<string, string[]>;
  allFiles: Array<{ absPath: string; baseLower: string; stemLower: string; extLower: string }>;
}

function indexAssetDirectory(fbxPath: string): AssetFileIndex {
  const rootReal = realpathSync(dirname(resolve(fbxPath)));
  const byRelLower = new Map<string, string>();
  const byBaseLower = new Map<string, string[]>();
  const allFiles: AssetFileIndex['allFiles'] = [];
  const supported = new Set(['.png', '.jpg', '.jpeg', '.tga']);

  const scan = (dir: string, depth: number): void => {
    if (depth > 2) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const candidate = join(dir, entry.name);
      let real: string;
      try {
        real = realpathSync(candidate);
      } catch {
        continue;
      }
      const rel = relative(rootReal, real);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
      if (entry.isDirectory()) {
        scan(real, depth + 1);
      } else if (entry.isFile()) {
        const extLower = extname(entry.name).toLowerCase();
        if (!supported.has(extLower)) continue;
        const relNormalized = rel.replace(/\\/g, '/').toLowerCase();
        const baseLower = entry.name.toLowerCase();
        const stemLower = entry.name.slice(0, entry.name.length - extLower.length).toLowerCase();
        byRelLower.set(relNormalized, real);
        const bucket = byBaseLower.get(baseLower) ?? [];
        bucket.push(real);
        byBaseLower.set(baseLower, bucket);
        allFiles.push({ absPath: real, baseLower, stemLower, extLower });
      }
    }
  };
  scan(rootReal, 0);
  return { rootReal, byRelLower, byBaseLower, allFiles };
}

function decodeImageBuffer(bytes: Buffer, extHint: string): DecodedImage | null {
  if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) return null;
  if (bytes.length >= 8 && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') {
    const dims = inspectTextureImage(bytes, 'image/png');
    return { mimeType: 'image/png', bytes, width: dims.width, height: dims.height, hasAlpha: false };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    const dims = inspectTextureImage(bytes, 'image/jpeg');
    return { mimeType: 'image/jpeg', bytes, width: dims.width, height: dims.height, hasAlpha: false };
  }
  if (extHint === '.tga') {
    const decoded = decodeTgaToPng(bytes);
    if (decoded.png.length > MAX_IMAGE_BYTES) throw new Error('Converted TGA PNG exceeds 32 MiB limit.');
    return { mimeType: 'image/png', bytes: decoded.png, width: decoded.width, height: decoded.height, hasAlpha: decoded.hasAlpha };
  }
  return null;
}

function resolveCandidateTexturePath(rawRef: string, materialName: string, role: 'color' | 'normal' | 'orm' | 'emissive' | 'alpha', index: AssetFileIndex): string | null {
  const cleaned = rawRef.trim().replace(/\\/g, '/');
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(cleaned)) throw new Error('FBX external network texture URLs are not permitted.');

  // 1. Direct relative path inside assetRoot (rejecting explicit sibling escape attempts if no local match exists)
  const relClean = cleaned.replace(/^\.\//, '');
  if (relClean && !relClean.startsWith('..') && !isAbsolute(relClean)) {
    const direct = index.byRelLower.get(relClean.toLowerCase());
    if (direct) return direct;
  }

  // 2. Exact basename or same-stem with .png/.jpg/.jpeg/.tga inside assetRoot
  const base = basename(cleaned);
  if (base) {
    const exact = index.byBaseLower.get(base.toLowerCase())?.[0];
    if (exact) return exact;
    const ext = extname(base);
    const stem = (ext ? base.slice(0, -ext.length) : base).toLowerCase();
    for (const candidateExt of ['.png', '.tga', '.jpg', '.jpeg']) {
      const sibling = index.byBaseLower.get(`${stem}${candidateExt}`)?.[0];
      if (sibling) return sibling;
    }

    // 3. Token-stem match for UE/Unity material-instance names (e.g. MI_chr2480_body1 -> T_Chr2480_body_C.tga)
    if (role === 'color') {
      const querySource = `${stem} ${materialName.toLowerCase()}`;
      const rawTokens = [...new Set(
        querySource
          .split(/[^a-z0-9]+/)
          .map(tok => tok.replace(/^(mi|mat)$/, ''))
          .filter(tok => tok.length >= 3 && !['mat', 'material', 'diffuse', 'texture', 'sample', 'pbr', 'inst', 'instance'].includes(tok))
          .map(tok => (/^[a-z]+\d+$/.test(tok) && !/^(chr|mon|npc|wpn|sk)\d+$/.test(tok) ? tok.replace(/\d+$/, '') : tok))
          .filter(tok => tok.length >= 3),
      )];
      if (rawTokens.length >= 2) {
        let best: { path: string; score: number } | null = null;
        for (const file of index.allFiles) {
          if (!/(_c|_d|_def|_albedo|_basecolor|_color|_diff)$/i.test(file.stemLower)) continue;
          let score = 0;
          for (const tok of rawTokens) {
            if (file.stemLower.includes(tok)) score += 2;
            else if (tok.startsWith('eyeball') && file.stemLower.includes('eye')) score += 2;
          }
          if (score >= 4 && (!best || score > best.score)) best = { path: file.absPath, score };
        }
        if (best) return best.path;
      }
    }
  }
  return null;
}

function findCompanionMap(baseColorPath: string, suffixPattern: RegExp, index: AssetFileIndex): string | null {
  const ext = extname(baseColorPath);
  const stem = basename(baseColorPath, ext);
  const core = stem.replace(/(_c|_d|_def|_albedo|_basecolor|_color|_diff)$/i, '');
  if (!core || core === stem) return null;
  for (const file of index.allFiles) {
    if (dirname(file.absPath) !== dirname(baseColorPath)) continue;
    if (file.stemLower.startsWith(core.toLowerCase()) && suffixPattern.test(file.stemLower.slice(core.length))) {
      return file.absPath;
    }
  }
  return null;
}

// ───────────────────── Geometry & LayerElement extraction ─────────────────────

interface LayerAccessor {
  stride: number;
  mapping: string;
  reference: string;
  values: number[];
  indices: number[];
}

function parseLayerElement(
  geoNode: FbxNode,
  layerName: string,
  valueName: string,
  indexNames: string[],
  stride: number,
): LayerAccessor[] {
  return findChildren(geoNode, layerName).map(layer => {
    const mapping = String(findChild(layer, 'MappingInformationType')?.props[0] ?? 'ByPolygonVertex');
    const reference = String(findChild(layer, 'ReferenceInformationType')?.props[0] ?? 'Direct');
    const values = numArray(findChild(layer, valueName));
    let indices: number[] = [];
    if (reference === 'IndexToDirect' || reference === 'Index') {
      for (const idxName of indexNames) {
        const found = findChild(layer, idxName);
        if (found) { indices = numArray(found); break; }
      }
    }
    return { stride, mapping, reference, values, indices };
  }).filter(acc => acc.values.length >= stride);
}

function readLayerTuple(
  acc: LayerAccessor,
  polygonIndex: number,
  polygonVertexIndex: number,
  controlPointIndex: number,
  out: number[],
): boolean {
  let lookup = 0;
  if (acc.mapping === 'ByPolygonVertex') lookup = polygonVertexIndex;
  else if (acc.mapping === 'ByControlPoint' || acc.mapping === 'ByVertice') lookup = controlPointIndex;
  else if (acc.mapping === 'ByPolygon') lookup = polygonIndex;
  else if (acc.mapping === 'AllSame') lookup = 0;
  else return false;

  const direct = acc.reference === 'IndexToDirect' || acc.reference === 'Index'
    ? (lookup >= 0 && lookup < acc.indices.length ? acc.indices[lookup]! : -1)
    : lookup;
  if (direct < 0 || (direct + 1) * acc.stride > acc.values.length) return false;
  const base = direct * acc.stride;
  for (let k = 0; k < acc.stride; k++) out[k] = acc.values[base + k]!;
  return true;
}

/** Triangulate an N-gon (indices 0..n-1) via 2D ear-clipping on its Newell normal plane. */
function triangulatePolygonCorners(coords3d: number[], cornerCount: number): Array<[number, number, number]> {
  if (cornerCount === 3) return [[0, 1, 2]];
  if (cornerCount === 4) return [[0, 1, 2], [0, 2, 3]];

  let nx = 0, ny = 0, nz = 0;
  for (let i = 0; i < cornerCount; i++) {
    const j = (i + 1) % cornerCount;
    const xi = coords3d[i * 3]!, yi = coords3d[i * 3 + 1]!, zi = coords3d[i * 3 + 2]!;
    const xj = coords3d[j * 3]!, yj = coords3d[j * 3 + 1]!, zj = coords3d[j * 3 + 2]!;
    nx += (yi - yj) * (zi + zj);
    ny += (zi - zj) * (xi + xj);
    nz += (xi - xj) * (yi + yj);
  }
  const ax = Math.abs(nx), ay = Math.abs(ny), az = Math.abs(nz);
  if (ax + ay + az < 1e-12) {
    const fan: Array<[number, number, number]> = [];
    for (let i = 1; i + 1 < cornerCount; i++) fan.push([0, i, i + 1]);
    return fan;
  }

  // Drop dominant normal axis to project polygon onto 2D plane preserving orientation.
  const pts2d = new Float64Array(cornerCount * 2);
  for (let i = 0; i < cornerCount; i++) {
    const x = coords3d[i * 3]!, y = coords3d[i * 3 + 1]!, z = coords3d[i * 3 + 2]!;
    if (az >= ax && az >= ay) { pts2d[i * 2] = x; pts2d[i * 2 + 1] = nz >= 0 ? y : -y; }
    else if (ay >= ax) { pts2d[i * 2] = z; pts2d[i * 2 + 1] = ny >= 0 ? x : -x; }
    else { pts2d[i * 2] = y; pts2d[i * 2 + 1] = nx >= 0 ? z : -z; }
  }

  let area2 = 0;
  for (let i = 0; i < cornerCount; i++) {
    const j = (i + 1) % cornerCount;
    area2 += pts2d[i * 2]! * pts2d[j * 2 + 1]! - pts2d[j * 2]! * pts2d[i * 2 + 1]!;
  }
  const sign = area2 >= 0 ? 1 : -1;
  const ring = Array.from({ length: cornerCount }, (_, i) => i);
  const tris: Array<[number, number, number]> = [];
  const cross2 = (a: number, b: number, c: number): number =>
    (pts2d[b * 2]! - pts2d[a * 2]!) * (pts2d[c * 2 + 1]! - pts2d[a * 2 + 1]!) -
    (pts2d[b * 2 + 1]! - pts2d[a * 2 + 1]!) * (pts2d[c * 2]! - pts2d[a * 2]!);

  let guard = cornerCount * cornerCount * 2;
  let idx = 0;
  while (ring.length > 3 && guard-- > 0) {
    const m = ring.length;
    const prev = ring[(idx + m - 1) % m]!;
    const curr = ring[idx % m]!;
    const next = ring[(idx + 1) % m]!;
    if (cross2(prev, curr, next) * sign > 1e-12) {
      let inside = false;
      for (let k = 0; k < m; k++) {
        const p = ring[k]!;
        if (p === prev || p === curr || p === next) continue;
        if (cross2(prev, curr, p) * sign >= 0 && cross2(curr, next, p) * sign >= 0 && cross2(next, prev, p) * sign >= 0) {
          inside = true;
          break;
        }
      }
      if (!inside) {
        tris.push([prev, curr, next]);
        ring.splice(idx % m, 1);
        idx = 0;
        continue;
      }
    }
    idx++;
    if (idx >= m) {
      // Degenerate or self-touching polygon fallback
      const fan: Array<[number, number, number]> = [];
      for (let i = 1; i + 1 < cornerCount; i++) fan.push([0, i, i + 1]);
      return fan;
    }
  }
  if (ring.length === 3) tris.push([ring[0]!, ring[1]!, ring[2]!]);
  return tris;
}

function computeSmoothNormals(positions: number[], indices: number[]): number[] {
  const normals = new Float64Array(positions.length);
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i]! * 3, b = indices[i + 1]! * 3, c = indices[i + 2]! * 3;
    const abx = positions[b]! - positions[a]!, aby = positions[b + 1]! - positions[a + 1]!, abz = positions[b + 2]! - positions[a + 2]!;
    const acx = positions[c]! - positions[a]!, acy = positions[c + 1]! - positions[a + 1]!, acz = positions[c + 2]! - positions[a + 2]!;
    const nx = aby * acz - abz * acy, ny = abz * acx - abx * acz, nz = abx * acy - aby * acx;
    normals[a] = normals[a]! + nx; normals[a + 1] = normals[a + 1]! + ny; normals[a + 2] = normals[a + 2]! + nz;
    normals[b] = normals[b]! + nx; normals[b + 1] = normals[b + 1]! + ny; normals[b + 2] = normals[b + 2]! + nz;
    normals[c] = normals[c]! + nx; normals[c + 1] = normals[c + 1]! + ny; normals[c + 2] = normals[c + 2]! + nz;
  }
  const out = new Array<number>(positions.length);
  for (let i = 0; i < normals.length; i += 3) {
    const len = Math.hypot(normals[i]!, normals[i + 1]!, normals[i + 2]!);
    if (len > 1e-12) { out[i] = normals[i]! / len; out[i + 1] = normals[i + 1]! / len; out[i + 2] = normals[i + 2]! / len; }
    else { out[i] = 0; out[i + 1] = 0; out[i + 2] = 1; }
  }
  return out;
}

interface RawSkinClusterData {
  skinId: string;
  skinName: string;
  jointModelIds: string[];
  transformLinks: Map<string, Matrix4>;
  cpInfluences: Array<Array<[number, number]>>;
}

interface BuiltGeometry {
  meshBlock: MeshBlock;
  initialMorphWeights?: number[];
  skinData?: RawSkinClusterData;
}

function buildGeometryMesh(
  geoNode: FbxNode,
  meshName: string,
  materialNames: string[],
  geoMatrixFbx: Matrix4,
  basis: BasisConversion,
  unitScale: number,
  skinData: RawSkinClusterData | undefined,
  morphShapes: Array<{ name: string; initialWeight: number; shapeNode: FbxNode }>,
): BuiltGeometry | null {
  const rawVerts = numArray(findChild(geoNode, 'Vertices'));
  const rawPolyIdx = numArray(findChild(geoNode, 'PolygonVertexIndex'));
  if (rawVerts.length < 9 || rawVerts.length % 3 !== 0 || rawPolyIdx.length < 3) return null;
  const cpCount = rawVerts.length / 3;

  // Position matrix: C * G_fbx where C = diag(unitScale * basis3, 1)
  const posMatrix = new Matrix4().multiplyMatrices(basis.basis4, geoMatrixFbx);
  posMatrix.elements[0]! *= unitScale; posMatrix.elements[1]! *= unitScale; posMatrix.elements[2]! *= unitScale;
  posMatrix.elements[4]! *= unitScale; posMatrix.elements[5]! *= unitScale; posMatrix.elements[6]! *= unitScale;
  posMatrix.elements[8]! *= unitScale; posMatrix.elements[9]! *= unitScale; posMatrix.elements[10]! *= unitScale;
  posMatrix.elements[12]! *= unitScale; posMatrix.elements[13]! *= unitScale; posMatrix.elements[14]! *= unitScale;

  // Linear delta matrix for morph deltas (excludes GeometricTranslation)
  const deltaMatrix3 = new Matrix3().setFromMatrix4(posMatrix);
  // Normal matrix: basis3 * (G_fbx_{3x3})^{-T}
  const geoLinear3 = new Matrix3().setFromMatrix4(geoMatrixFbx);
  const detGeo = geoLinear3.determinant();
  const normalMatrix3 = Math.abs(detGeo) > 1e-12
    ? new Matrix3().multiplyMatrices(basis.basis3, geoLinear3.clone().invert().transpose())
    : basis.basis3.clone();
  const reverseWinding = (detGeo < 0) !== basis.flipWinding;

  // Normalize top-4 skin weights per control point
  let cpSkinIdx: Uint16Array | null = null;
  let cpSkinWgt: Float32Array | null = null;
  if (skinData && skinData.jointModelIds.length > 0) {
    cpSkinIdx = new Uint16Array(cpCount * 4);
    cpSkinWgt = new Float32Array(cpCount * 4);
    for (let cp = 0; cp < cpCount; cp++) {
      const list = skinData.cpInfluences[cp];
      if (!list || !list.length) {
        cpSkinIdx[cp * 4] = 0;
        cpSkinWgt[cp * 4] = 1;
        continue;
      }
      list.sort((a, b) => b[1] - a[1]);
      const top = list.slice(0, 4);
      const sum = top.reduce((acc, item) => acc + item[1], 0);
      if (sum <= 1e-12) {
        cpSkinIdx[cp * 4] = 0;
        cpSkinWgt[cp * 4] = 1;
      } else {
        for (let k = 0; k < top.length; k++) {
          cpSkinIdx[cp * 4 + k] = top[k]![0];
          cpSkinWgt[cp * 4 + k] = top[k]![1] / sum;
        }
      }
    }
  }

  const normalLayers = parseLayerElement(geoNode, 'LayerElementNormal', 'Normals', ['NormalsIndex', 'NormalIndex'], 3);
  const uvLayers = parseLayerElement(geoNode, 'LayerElementUV', 'UV', ['UVIndex'], 2);
  const tangentLayers = parseLayerElement(geoNode, 'LayerElementTangent', 'Tangents', ['TangentsIndex', 'TangentIndex'], 4);
  const colorLayers = parseLayerElement(geoNode, 'LayerElementColor', 'Colors', ['ColorIndex', 'ColorsIndex'], 4);
  const matLayers = parseLayerElement(geoNode, 'LayerElementMaterial', 'Materials', ['Materials'], 1);

  const hasNormal = normalLayers.length > 0;
  const hasUv0 = uvLayers.length > 0;
  const hasUv1 = uvLayers.length > 1;
  const hasTangent = tangentLayers.length > 0;
  const hasColor = colorLayers.length > 0;
  const matSlotCount = Math.max(1, materialNames.length);

  const outPositions: number[] = [];
  const outNormals: number[] = [];
  const outUv0: number[] = [];
  const outUv1: number[] = [];
  const outTangents: number[] = [];
  const outColors: number[] = [];
  const outSkinIndices: number[] = [];
  const outSkinWeights: number[] = [];
  const vertexToCp: number[] = [];
  const dedup = new Map<string, number>();
  const trianglesBySlot: number[][] = Array.from({ length: matSlotCount }, () => []);

  const tmpVec = new Vector3();
  const tmp3 = [0, 0, 0];
  const tmp4 = [0, 0, 0, 1];
  const tmp2 = [0, 0];
  const tmp1 = [0];

  let polyIndex = 0;
  let polyStart = 0;
  for (let pv = 0; pv < rawPolyIdx.length; pv++) {
    const rawIdx = Math.trunc(rawPolyIdx[pv]!);
    if (rawIdx >= 0) continue;
    const polyEnd = pv;
    const cornerCount = polyEnd - polyStart + 1;
    if (cornerCount >= 3) {
      let matSlot = 0;
      if (matLayers[0] && readLayerTuple(matLayers[0], polyIndex, polyStart, 0, tmp1)) {
        const m = Math.trunc(tmp1[0]!);
        if (m >= 0 && m < matSlotCount) matSlot = m;
      }

      const cornerVerts: number[] = [];
      const cornerCoords3d: number[] = [];
      let validPolygon = true;

      for (let c = 0; c < cornerCount; c++) {
        const pvIdx = polyStart + c;
        const r = Math.trunc(rawPolyIdx[pvIdx]!);
        const cp = r < 0 ? ~r : r;
        if (cp < 0 || cp >= cpCount) { validPolygon = false; break; }

        tmpVec.set(rawVerts[cp * 3]!, rawVerts[cp * 3 + 1]!, rawVerts[cp * 3 + 2]!).applyMatrix4(posMatrix);
        const px = tmpVec.x, py = tmpVec.y, pz = tmpVec.z;
        cornerCoords3d.push(px, py, pz);

        let nx = 0, ny = 0, nz = 1;
        if (hasNormal && readLayerTuple(normalLayers[0]!, polyIndex, pvIdx, cp, tmp3)) {
          tmpVec.set(tmp3[0]!, tmp3[1]!, tmp3[2]!).applyMatrix3(normalMatrix3);
          const len = tmpVec.length();
          if (len > 1e-12) { nx = tmpVec.x / len; ny = tmpVec.y / len; nz = tmpVec.z / len; }
        }

        let u0 = 0, v0 = 0;
        if (hasUv0 && readLayerTuple(uvLayers[0]!, polyIndex, pvIdx, cp, tmp2)) {
          u0 = Number.isFinite(tmp2[0]!) ? tmp2[0]! : 0;
          v0 = Number.isFinite(tmp2[1]!) ? 1 - tmp2[1]! : 0;
        }
        let u1 = 0, v1 = 0;
        if (hasUv1 && readLayerTuple(uvLayers[1]!, polyIndex, pvIdx, cp, tmp2)) {
          u1 = Number.isFinite(tmp2[0]!) ? tmp2[0]! : 0;
          v1 = Number.isFinite(tmp2[1]!) ? 1 - tmp2[1]! : 0;
        }

        let tx = 1, ty = 0, tz = 0, tw = 1;
        if (hasTangent && readLayerTuple(tangentLayers[0]!, polyIndex, pvIdx, cp, tmp4)) {
          tmpVec.set(tmp4[0]!, tmp4[1]!, tmp4[2]!).applyMatrix3(deltaMatrix3);
          const len = tmpVec.length();
          if (len > 1e-12) { tx = tmpVec.x / len; ty = tmpVec.y / len; tz = tmpVec.z / len; }
          tw = (tmp4[3]! < 0 ? -1 : 1) * (reverseWinding ? -1 : 1);
        }

        let cr = 1, cg = 1, cb = 1, ca = 1;
        if (hasColor && readLayerTuple(colorLayers[0]!, polyIndex, pvIdx, cp, tmp4)) {
          cr = Math.max(0, Math.min(1, srgbToLinear(Math.max(0, Math.min(1, tmp4[0]!)))));
          cg = Math.max(0, Math.min(1, srgbToLinear(Math.max(0, Math.min(1, tmp4[1]!)))));
          cb = Math.max(0, Math.min(1, srgbToLinear(Math.max(0, Math.min(1, tmp4[2]!)))));
          ca = Math.max(0, Math.min(1, tmp4[3]!));
        }

        const key = `${cp}|${hasNormal ? `${nx.toFixed(5)},${ny.toFixed(5)},${nz.toFixed(5)}` : ''}|${hasUv0 ? `${u0.toFixed(6)},${v0.toFixed(6)}` : ''}|${hasUv1 ? `${u1.toFixed(6)},${v1.toFixed(6)}` : ''}|${hasColor ? `${cr.toFixed(4)},${cg.toFixed(4)},${cb.toFixed(4)},${ca.toFixed(4)}` : ''}`;
        let vIdx = dedup.get(key);
        if (vIdx === undefined) {
          vIdx = outPositions.length / 3;
          dedup.set(key, vIdx);
          vertexToCp.push(cp);
          outPositions.push(px, py, pz);
          if (hasNormal) outNormals.push(nx, ny, nz);
          if (hasUv0) outUv0.push(u0, v0);
          if (hasUv1) outUv1.push(u1, v1);
          if (hasTangent) outTangents.push(tx, ty, tz, tw);
          if (hasColor) outColors.push(cr, cg, cb, ca);
          if (cpSkinIdx && cpSkinWgt) {
            outSkinIndices.push(cpSkinIdx[cp * 4]!, cpSkinIdx[cp * 4 + 1]!, cpSkinIdx[cp * 4 + 2]!, cpSkinIdx[cp * 4 + 3]!);
            outSkinWeights.push(cpSkinWgt[cp * 4]!, cpSkinWgt[cp * 4 + 1]!, cpSkinWgt[cp * 4 + 2]!, cpSkinWgt[cp * 4 + 3]!);
          }
        }
        cornerVerts.push(vIdx);
      }

      if (validPolygon) {
        const localTris = triangulatePolygonCorners(cornerCoords3d, cornerCount);
        const bucket = trianglesBySlot[matSlot]!;
        for (const [a, b, c] of localTris) {
          if (reverseWinding) bucket.push(cornerVerts[a]!, cornerVerts[c]!, cornerVerts[b]!);
          else bucket.push(cornerVerts[a]!, cornerVerts[b]!, cornerVerts[c]!);
        }
      }
    }
    polyStart = polyEnd + 1;
    polyIndex++;
  }

  const outIndices: number[] = [];
  const groups: NonNullable<MeshBlock['groups']> = [];
  for (let slot = 0; slot < matSlotCount; slot++) {
    const bucket = trianglesBySlot[slot]!;
    if (!bucket.length) continue;
    groups.push({ start: outIndices.length, count: bucket.length, materialIndex: slot });
    for (let i = 0; i < bucket.length; i++) outIndices.push(bucket[i]!);
  }
  if (!outPositions.length || !outIndices.length) return null;

  const finalNormals = hasNormal ? outNormals : computeSmoothNormals(outPositions, outIndices);

  // Expand BlendShape sparse deltas along vertexToCp
  const morphTargets: NonNullable<MeshBlock['morphTargets']> = [];
  const initialMorphWeights: number[] = [];
  for (const shape of morphShapes) {
    const sparseIndices = numArray(findChild(shape.shapeNode, 'Indexes'));
    const sparseVerts = numArray(findChild(shape.shapeNode, 'Vertices'));
    if (!sparseIndices.length || sparseVerts.length < sparseIndices.length * 3) continue;
    const cpDeltaPos = new Float64Array(cpCount * 3);
    for (let i = 0; i < sparseIndices.length; i++) {
      const cp = Math.trunc(sparseIndices[i]!);
      if (cp < 0 || cp >= cpCount) continue;
      tmpVec.set(sparseVerts[i * 3]!, sparseVerts[i * 3 + 1]!, sparseVerts[i * 3 + 2]!).applyMatrix3(deltaMatrix3);
      cpDeltaPos[cp * 3] = tmpVec.x;
      cpDeltaPos[cp * 3 + 1] = tmpVec.y;
      cpDeltaPos[cp * 3 + 2] = tmpVec.z;
    }
    const targetPos = new Array<number>(vertexToCp.length * 3);
    for (let v = 0; v < vertexToCp.length; v++) {
      const cp = vertexToCp[v]!;
      targetPos[v * 3] = cpDeltaPos[cp * 3]!;
      targetPos[v * 3 + 1] = cpDeltaPos[cp * 3 + 1]!;
      targetPos[v * 3 + 2] = cpDeltaPos[cp * 3 + 2]!;
    }
    const sparseNormals = numArray(findChild(shape.shapeNode, 'Normals'));
    let targetNormals: number[] | undefined;
    if (sparseNormals.length >= sparseIndices.length * 3) {
      const cpDeltaNrm = new Float64Array(cpCount * 3);
      for (let i = 0; i < sparseIndices.length; i++) {
        const cp = Math.trunc(sparseIndices[i]!);
        if (cp < 0 || cp >= cpCount) continue;
        tmpVec.set(sparseNormals[i * 3]!, sparseNormals[i * 3 + 1]!, sparseNormals[i * 3 + 2]!).applyMatrix3(normalMatrix3);
        cpDeltaNrm[cp * 3] = tmpVec.x;
        cpDeltaNrm[cp * 3 + 1] = tmpVec.y;
        cpDeltaNrm[cp * 3 + 2] = tmpVec.z;
      }
      targetNormals = new Array<number>(vertexToCp.length * 3);
      for (let v = 0; v < vertexToCp.length; v++) {
        const cp = vertexToCp[v]!;
        targetNormals[v * 3] = cpDeltaNrm[cp * 3]!;
        targetNormals[v * 3 + 1] = cpDeltaNrm[cp * 3 + 1]!;
        targetNormals[v * 3 + 2] = cpDeltaNrm[cp * 3 + 2]!;
      }
    }
    morphTargets.push({
      name: shape.name,
      positions: targetPos,
      ...(targetNormals ? { normals: targetNormals } : {}),
    });
    initialMorphWeights.push(Math.max(0, Math.min(1, shape.initialWeight)));
  }

  const meshBlock: MeshBlock = {
    name: meshName,
    primitive: null,
    primitiveParams: {},
    positions: outPositions,
    indices: outIndices,
    normals: finalNormals,
    ...(hasUv0 ? { uvs: outUv0 } : {}),
    ...(hasUv1 ? { uvs1: outUv1 } : {}),
    ...(hasTangent ? { tangents: outTangents } : {}),
    ...(hasColor ? { colors: outColors } : {}),
    ...(outSkinIndices.length ? { skinIndices: outSkinIndices, skinWeights: outSkinWeights } : {}),
    ...(morphTargets.length ? { morphTargets } : {}),
    materials: materialNames,
    ...(groups.length > 1 || (groups.length === 1 && groups[0]!.materialIndex > 0) ? { groups } : {}),
  };

  return {
    meshBlock,
    ...(morphTargets.length ? { initialMorphWeights } : {}),
    ...(skinData && outSkinIndices.length ? { skinData } : {}),
  };
}

// ───────────────────────── Full FBX scene importer ─────────────────────────

async function assertReadableFbxFile(path: string): Promise<Buffer> {
  const info = statSync(path);
  if (!info.isFile()) throw new Error(`${path} is not a regular file.`);
  if (info.size > MAX_IMPORT_BYTES) throw new Error(`${path} exceeds the 192 MiB import limit.`);
  return readFile(path);
}

function sampleLinearCurve(times: number[], values: number[], t: number, fallback: number): number {
  if (!times.length || !values.length) return fallback;
  if (t <= times[0]!) return values[0]!;
  const last = times.length - 1;
  if (t >= times[last]!) return values[last]!;
  let lo = 0, hi = last;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid]! <= t) lo = mid;
    else hi = mid;
  }
  const t0 = times[lo]!, t1 = times[hi]!;
  const alpha = t1 > t0 ? (t - t0) / (t1 - t0) : 0;
  return values[lo]! + (values[hi]! - values[lo]!) * alpha;
}

/** Import rich local .fbx scene datablocks (hierarchy, PBR/TGA textures, rigs, morphs, animations). */
export async function importFbxScene(path: string, options: FbxImportOptions = {}): Promise<ImportedScene & { unitScale: number }> {
  const bytes = await assertReadableFbxFile(path);
  const isBinary = bytes.length >= 27 && bytes.subarray(0, 23).toString('binary') === BINARY_MAGIC;
  const topNodes = isBinary ? parseBinaryFbx(bytes) : parseAsciiFbx(bytes.toString('utf8'));

  const globalProps = readProperties(topNodes.find(n => n.name === 'GlobalSettings'));
  const basis = buildAxisBasis(globalProps);
  const basisInv4 = basis.basis4.clone().invert();

  const objectsNode = topNodes.find(n => n.name === 'Objects');
  const connectionsNode = topNodes.find(n => n.name === 'Connections');
  if (!objectsNode) throw new Error('FBX document is missing its Objects section.');

  // Index FBX objects by lossless 64-bit ID string (and name for legacy FBX 6.x Connect)
  const objectById = new Map<string, FbxNode>();
  const idByQualifiedName = new Map<string, string>();
  let syntheticId = 1;
  for (const obj of objectsNode.children) {
    let id: string;
    if (obj.props.length >= 2 && (typeof obj.props[0] === 'number' || (typeof obj.props[0] === 'string' && /^[+-]?\d+$/.test(obj.props[0])))) {
      id = idOf(obj.props[0]);
      const rawLabel = typeof obj.props[1] === 'string' ? obj.props[1] : '';
      const { name, kind } = splitAttrName(rawLabel);
      if (name) idByQualifiedName.set(`${kind || obj.name}::${name}`, id);
    } else {
      id = `legacy_${syntheticId++}`;
      const rawLabel = typeof obj.props[0] === 'string' ? obj.props[0] : '';
      const { name, kind } = splitAttrName(rawLabel);
      if (name) idByQualifiedName.set(`${kind || obj.name}::${name}`, id);
    }
    objectById.set(id, obj);
  }

  const childrenOf = new Map<string, Array<{ id: string; property?: string }>>();
  const parentsOf = new Map<string, Array<{ id: string; property?: string }>>();
  for (const conn of connectionsNode?.children ?? []) {
    if (conn.name !== 'C' && conn.name !== 'Connect') continue;
    const kind = String(conn.props[0] ?? 'OO') as FbxConnection['kind'];
    let childId: string;
    let parentId: string;
    if (conn.name === 'Connect' && typeof conn.props[1] === 'string' && conn.props[1].includes('::')) {
      childId = idByQualifiedName.get(conn.props[1]) ?? conn.props[1];
      parentId = typeof conn.props[2] === 'string' ? (idByQualifiedName.get(conn.props[2]) ?? (conn.props[2] === 'Model::Scene' ? '0' : conn.props[2])) : '0';
    } else {
      childId = idOf(conn.props[1]);
      parentId = idOf(conn.props[2]);
    }
    const property = kind === 'OP' || kind === 'PP' ? String(conn.props[3] ?? '') : undefined;
    const cList = childrenOf.get(parentId) ?? [];
    cList.push({ id: childId, property });
    childrenOf.set(parentId, cList);
    const pList = parentsOf.get(childId) ?? [];
    pList.push({ id: parentId, property });
    parentsOf.set(childId, pList);
  }

  // Classify Model nodes & compute raw FBX local/world matrices first so auto-unit-scale can inspect real bounds
  interface ModelEntry {
    id: string;
    rawName: string;
    subType: string;
    node: FbxNode;
    props: PropMap;
    tf: NodeTransformProps;
    parentModelId: string | null;
    localFbx: Matrix4;
    geoFbx: Matrix4;
  }
  const models = new Map<string, ModelEntry>();
  for (const [id, obj] of objectById) {
    if (obj.name !== 'Model') continue;
    const rawLabel = typeof obj.props[1] === 'string' ? obj.props[1] : typeof obj.props[0] === 'string' ? obj.props[0] : '';
    const { name } = splitAttrName(rawLabel);
    const subType = String(obj.props[2] ?? obj.props[1] ?? '');
    if (subType === 'Camera' && PRODUCER_CAMERAS.has(name)) continue;
    const props = readProperties(obj);
    const tf = readNodeTransformProps(props);
    models.set(id, {
      id,
      rawName: name || `Object_${models.size + 1}`,
      subType,
      node: obj,
      props,
      tf,
      parentModelId: null,
      localFbx: composeFbxLocalMatrix(tf),
      geoFbx: composeFbxGeometricMatrix(tf),
    });
  }

  for (const [id, entry] of models) {
    const pConn = (parentsOf.get(id) ?? []).find(p => models.has(p.id));
    if (pConn && pConn.id !== id) entry.parentModelId = pConn.id;
  }
  // Break any malformed parent cycle
  for (const [id, entry] of models) {
    const seen = new Set<string>([id]);
    let cur = entry.parentModelId;
    while (cur) {
      if (seen.has(cur)) { entry.parentModelId = null; break; }
      seen.add(cur);
      cur = models.get(cur)?.parentModelId ?? null;
    }
  }

  const worldFbxCache = new Map<string, Matrix4>();
  const getWorldFbx = (id: string): Matrix4 => {
    const hit = worldFbxCache.get(id);
    if (hit) return hit;
    const entry = models.get(id);
    if (!entry) return new Matrix4();
    const world = entry.parentModelId
      ? new Matrix4().multiplyMatrices(getWorldFbx(entry.parentModelId), entry.localFbx)
      : entry.localFbx.clone();
    worldFbxCache.set(id, world);
    return world;
  };

  // Determine meters-per-FBX-unit scale
  let unitScale: number;
  if (options.unitScale !== undefined) {
    if (!Number.isFinite(options.unitScale) || options.unitScale <= 0) {
      throw new Error('unit_scale must be a positive finite number.');
    }
    unitScale = options.unitScale;
  } else {
    const fileScaleFactor = propNumber(globalProps, 'UnitScaleFactor', 1);
    if (Math.abs(fileScaleFactor - 1) > 1e-6 && fileScaleFactor > 0) {
      unitScale = fileScaleFactor * 0.01;
    } else {
      // UnitScaleFactor === 1 is written both by true-centimeter DCC tools (extent ~50..50000)
      // and by meter-native exporters (Unity/Blender/Noesis with extent ~0.1..25).
      let minX = Infinity, minY = Infinity, minZ = Infinity;
      let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      const probe = new Vector3();
      for (const [modelId, model] of models) {
        const worldGeo = new Matrix4().multiplyMatrices(getWorldFbx(modelId), model.geoFbx);
        for (const child of childrenOf.get(modelId) ?? []) {
          const geo = objectById.get(child.id);
          if (geo?.name !== 'Geometry') continue;
          const verts = numArray(findChild(geo, 'Vertices'));
          const step = Math.max(3, Math.floor(verts.length / 3000) * 3);
          for (let i = 0; i + 2 < verts.length; i += step) {
            probe.set(verts[i]!, verts[i + 1]!, verts[i + 2]!).applyMatrix4(worldGeo);
            if (probe.x < minX) minX = probe.x; if (probe.x > maxX) maxX = probe.x;
            if (probe.y < minY) minY = probe.y; if (probe.y > maxY) maxY = probe.y;
            if (probe.z < minZ) minZ = probe.z; if (probe.z > maxZ) maxZ = probe.z;
          }
        }
      }
      const extent = Number.isFinite(minX) ? Math.max(maxX - minX, maxY - minY, maxZ - minZ) : 1;
      unitScale = extent > 25 ? 0.01 : 1;
    }
  }

  const doc = emptyDocument('', 'Imported FBX', '');
  doc.textures = {};
  doc.skins = {};
  doc.clips = {};

  // ── Textures & Materials ──
  const assetIndex = indexAssetDirectory(path);
  const imageTexCache = new Map<string, { texName: string; hasAlpha: boolean; sourcePath?: string }>();
  let totalTextureBytes = 0;

  const registerDecodedTexture = (preferredName: string, decoded: DecodedImage, sampler?: Texture3D['sampler']): { texName: string; hasAlpha: boolean; sourcePath?: string } | null => {
    const hash = createHash('sha256')
      .update(decoded.mimeType)
      .update(decoded.bytes)
      .update(JSON.stringify(sampler ?? {}))
      .digest('hex');
    const cached = imageTexCache.get(hash);
    if (cached) return cached;
    if (totalTextureBytes + decoded.bytes.length > MAX_TOTAL_IMAGE_BYTES) return null;
    totalTextureBytes += decoded.bytes.length;
    const texName = safeName(preferredName, 'Texture', Object.keys(doc.textures!));
    doc.textures![texName] = {
      name: texName,
      mimeType: decoded.mimeType,
      dataBase64: decoded.bytes.toString('base64'),
      width: decoded.width,
      height: decoded.height,
      ...(sampler ? { sampler } : {}),
    };
    const record = { texName, hasAlpha: decoded.hasAlpha, sourcePath: decoded.sourcePath };
    imageTexCache.set(hash, record);
    return record;
  };

  const loadTextureFromPath = (absPath: string, preferredName: string, sampler?: Texture3D['sampler']): { texName: string; hasAlpha: boolean; sourcePath?: string } | null => {
    const fileInfo = statSync(absPath);
    if (!fileInfo.isFile() || fileInfo.size > MAX_IMAGE_BYTES) return null;
    const rawBytes = readFileSync(absPath);
    const decoded = decodeImageBuffer(rawBytes, extname(absPath).toLowerCase());
    if (!decoded) return null;
    decoded.sourcePath = absPath;
    return registerDecodedTexture(preferredName, decoded, sampler);
  };

  const resolveFbxTextureNode = (
    texNodeId: string,
    materialName: string,
    role: 'color' | 'normal' | 'orm' | 'emissive' | 'alpha',
  ): { slot: TextureSlot3D; hasAlpha: boolean; sourcePath?: string } | null => {
    let targetNode = objectById.get(texNodeId);
    if (targetNode?.name === 'LayeredTexture') {
      const firstChild = (childrenOf.get(texNodeId) ?? [])[0];
      targetNode = firstChild ? objectById.get(firstChild.id) : undefined;
    }
    if (!targetNode || targetNode.name !== 'Texture') return null;

    const texProps = readProperties(targetNode);
    const wrapU = Math.trunc(propNumber(texProps, 'WrapModeU', 0)) === 1 ? 33071 : 10497;
    const wrapV = Math.trunc(propNumber(texProps, 'WrapModeV', 0)) === 1 ? 33071 : 10497;
    const sampler: Texture3D['sampler'] = wrapU !== 10497 || wrapV !== 10497 ? { wrapS: wrapU, wrapT: wrapV } : undefined;
    const uvScaling = propVec3(texProps, 'Scaling', [1, 1, 1]);
    const uvTranslation = propVec3(texProps, 'Translation', [0, 0, 0]);
    const uvRotation = propVec3(texProps, 'Rotation', [0, 0, 0]);
    const hasUvTransform = Math.abs(uvScaling[0] - 1) > 1e-5 || Math.abs(uvScaling[1] - 1) > 1e-5 || Math.abs(uvTranslation[0]) > 1e-5 || Math.abs(uvTranslation[1]) > 1e-5 || Math.abs(uvRotation[2]) > 1e-5;
    const transform: TextureSlot3D['transform'] = hasUvTransform
      ? { offset: [uvTranslation[0], uvTranslation[1]], scale: [uvScaling[0], uvScaling[1]], rotation: (uvRotation[2] * Math.PI) / 180 }
      : undefined;

    const texRawName = splitAttrName(targetNode.props[1] ?? targetNode.props[0]).name;
    const fileName = String(findChild(targetNode, 'FileName')?.props[0] ?? '');
    const relName = String(findChild(targetNode, 'RelativeFilename')?.props[0] ?? '');

    // Check connected Video node for embedded bytes first
    const videoConn = (childrenOf.get(texNodeId) ?? []).find(c => objectById.get(c.id)?.name === 'Video');
    const videoNode = videoConn ? objectById.get(videoConn.id) : undefined;
    const videoRel = String(findChild(videoNode, 'RelativeFilename')?.props[0] ?? '');
    const videoFile = String(findChild(videoNode, 'FileName')?.props[0] ?? '');
    const contentProp = findChild(videoNode, 'Content')?.props[0];

    if (contentProp instanceof Buffer && contentProp.length > 0) {
      const extHint = extname(videoRel || videoFile || relName || fileName).toLowerCase();
      const decoded = decodeImageBuffer(contentProp, extHint);
      if (decoded) {
        const reg = registerDecodedTexture(basename(videoRel || relName || texRawName || 'Embedded', extHint) || 'Embedded', decoded, sampler);
        if (reg) return { slot: { texture: reg.texName, ...(transform ? { transform } : {}) }, hasAlpha: reg.hasAlpha };
      }
    } else if (typeof contentProp === 'string' && contentProp.length > 0) {
      const rawBuf = Buffer.from(contentProp.replace(/\s+/g, ''), 'base64');
      const extHint = extname(videoRel || videoFile || relName || fileName).toLowerCase();
      const decoded = decodeImageBuffer(rawBuf, extHint);
      if (decoded) {
        const reg = registerDecodedTexture(basename(videoRel || relName || texRawName || 'Embedded', extHint) || 'Embedded', decoded, sampler);
        if (reg) return { slot: { texture: reg.texName, ...(transform ? { transform } : {}) }, hasAlpha: reg.hasAlpha };
      }
    }

    for (const candidate of [relName, videoRel, fileName, videoFile]) {
      if (!candidate) continue;
      const resolved = resolveCandidateTexturePath(candidate, materialName, role, assetIndex);
      if (resolved) {
        const reg = loadTextureFromPath(resolved, basename(resolved, extname(resolved)), sampler);
        if (reg) return { slot: { texture: reg.texName, ...(transform ? { transform } : {}) }, hasAlpha: reg.hasAlpha, sourcePath: reg.sourcePath };
      }
    }
    return null;
  };

  const materialNameById = new Map<string, string>();
  for (const [id, obj] of objectById) {
    if (obj.name !== 'Material') continue;
    const rawName = splitAttrName(obj.props[1] ?? obj.props[0]).name || 'Material';
    const matName = safeName(rawName, 'Material', Object.keys(doc.materials));
    const props = readProperties(obj);

    const diffuse = propVec3(props, 'DiffuseColor', propVec3(props, 'BaseColor', [0.8, 0.8, 0.8]));
    const emissive = propVec3(props, 'EmissiveColor', [0, 0, 0]);
    const emissiveFactor = Math.max(0, propNumber(props, 'EmissiveFactor', 1));
    const opacityProp = props.has('Opacity')
      ? propNumber(props, 'Opacity', 1)
      : 1 - Math.max(0, Math.min(1, propNumber(props, 'TransparencyFactor', 0) * (props.has('TransparentColor') ? propVec3(props, 'TransparentColor', [0, 0, 0])[0] : 0)));
    const alpha = Math.max(0, Math.min(1, opacityProp > 0 ? opacityProp : 1));

    const hasExplicitMetallic = props.has('Metallic') || props.has('Maya|metallic') || props.has('MetallicFactor');
    const hasExplicitRoughness = props.has('Roughness') || props.has('Maya|roughness') || props.has('RoughnessFactor');
    let metallic = Math.max(0, Math.min(1, propNumber(props, 'Metallic', propNumber(props, 'Maya|metallic', propNumber(props, 'MetallicFactor', 0)))));
    const shininess = propNumber(props, 'Shininess', propNumber(props, 'ShininessExponent', 20));
    let roughness = hasExplicitRoughness
      ? Math.max(0, Math.min(1, propNumber(props, 'Roughness', propNumber(props, 'Maya|roughness', propNumber(props, 'RoughnessFactor', 0.65)))))
      : Math.max(0.08, Math.min(0.95, 1 - Math.sqrt(Math.max(0, Math.min(100, shininess)) / 100) * 0.7));

    const material: Material3D = {
      ...defaultMaterial(matName),
      name: matName,
      baseColor: [
        Math.max(0, Math.min(1, srgbToLinear(Math.max(0, Math.min(1, diffuse[0]))))),
        Math.max(0, Math.min(1, srgbToLinear(Math.max(0, Math.min(1, diffuse[1]))))),
        Math.max(0, Math.min(1, srgbToLinear(Math.max(0, Math.min(1, diffuse[2]))))),
      ],
      alpha,
      metallic,
      roughness,
      emissiveColor: [
        Math.max(0, Math.min(1, srgbToLinear(Math.max(0, Math.min(1, emissive[0]))))),
        Math.max(0, Math.min(1, srgbToLinear(Math.max(0, Math.min(1, emissive[1]))))),
        Math.max(0, Math.min(1, srgbToLinear(Math.max(0, Math.min(1, emissive[2]))))),
      ],
      emissiveStrength: emissiveFactor,
      ...(alpha < 0.999 ? { alphaMode: 'BLEND' as const } : {}),
    };

    let baseColorSourcePath: string | undefined;
    for (const child of childrenOf.get(id) ?? []) {
      const prop = (child.property ?? '').toLowerCase();
      if (prop.includes('diffusecolor') || prop.includes('basecolor') || prop.includes('color_map') || prop.includes('base_color')) {
        const resolved = resolveFbxTextureNode(child.id, rawName, 'color');
        if (resolved) {
          material.baseColorTexture = resolved.slot;
          material.baseColor = [1, 1, 1];
          baseColorSourcePath = resolved.sourcePath;
          if (resolved.hasAlpha && !material.alphaMode) {
            material.alphaMode = 'MASK';
            material.alphaCutoff = 0.5;
            material.doubleSided = true;
          }
        }
      } else if (prop.includes('normalmap') || prop.includes('normal_map') || prop === 'bump' || prop.includes('bump_map')) {
        const resolved = resolveFbxTextureNode(child.id, rawName, 'normal');
        if (resolved && (!material.normalTexture || prop.includes('normal'))) {
          material.normalTexture = resolved.slot;
        }
      } else if (prop.includes('metallic') || prop.includes('roughness')) {
        const resolved = resolveFbxTextureNode(child.id, rawName, 'orm');
        if (resolved && !material.metallicRoughnessTexture) {
          material.metallicRoughnessTexture = resolved.slot;
        }
      } else if (prop.includes('ao_map') || prop.includes('occlusion')) {
        const resolved = resolveFbxTextureNode(child.id, rawName, 'orm');
        if (resolved && !material.occlusionTexture) {
          material.occlusionTexture = resolved.slot;
        }
      } else if (prop.includes('emissive')) {
        const resolved = resolveFbxTextureNode(child.id, rawName, 'emissive');
        if (resolved) {
          material.emissiveTexture = resolved.slot;
          if (material.emissiveColor.every(c => c === 0)) material.emissiveColor = [1, 1, 1];
        }
      } else if (prop.includes('transparentcolor') || prop.includes('transparencyfactor') || prop.includes('opacity')) {
        const resolved = resolveFbxTextureNode(child.id, rawName, 'alpha');
        if (resolved) {
          material.alphaMode = 'MASK';
          material.alphaCutoff = 0.5;
          material.doubleSided = true;
        }
      }
    }

    // Fallback for UE/Unity material instances that carry no FBX Phong Texture child node
    if (!material.baseColorTexture) {
      const fallbackColor = resolveCandidateTexturePath(rawName, rawName, 'color', assetIndex);
      if (fallbackColor) {
        const reg = loadTextureFromPath(fallbackColor, basename(fallbackColor, extname(fallbackColor)));
        if (reg) {
          material.baseColorTexture = { texture: reg.texName };
          material.baseColor = [1, 1, 1];
          baseColorSourcePath = reg.sourcePath;
          if (reg.hasAlpha && !material.alphaMode) {
            material.alphaMode = 'MASK';
            material.alphaCutoff = 0.5;
            material.doubleSided = true;
          }
        }
      }
    }

    // Auto-pair sibling _N (normal) and _ORM (occlusion-roughness-metallic) maps when present in the same asset folder
    if (baseColorSourcePath) {
      if (!material.normalTexture) {
        const normalPath = findCompanionMap(baseColorSourcePath, /^(_n|_nrm|_normal|_norm)$/i, assetIndex);
        if (normalPath) {
          const reg = loadTextureFromPath(normalPath, basename(normalPath, extname(normalPath)));
          if (reg) material.normalTexture = { texture: reg.texName };
        }
      }
      if (!material.metallicRoughnessTexture) {
        const ormPath = findCompanionMap(baseColorSourcePath, /^(_orm|_arm|_rma)$/i, assetIndex);
        if (ormPath && /^_orm$/i.test(basename(ormPath, extname(ormPath)).slice(-4))) {
          const reg = loadTextureFromPath(ormPath, basename(ormPath, extname(ormPath)));
          if (reg) {
            material.metallicRoughnessTexture = { texture: reg.texName };
            material.occlusionTexture ??= { texture: reg.texName };
            if (!hasExplicitMetallic) material.metallic = 1;
            if (!hasExplicitRoughness) material.roughness = 1;
          }
        }
      }
    }

    doc.materials[matName] = material;
    materialNameById.set(id, matName);
  }

  // ── Deformers (Skin/Cluster & BlendShape) per Geometry ──
  const skinByGeoId = new Map<string, RawSkinClusterData>();
  const morphsByGeoId = new Map<string, Array<{ name: string; initialWeight: number; channelId: string; shapeNode: FbxNode }>>();
  const jointModelIds = new Set<string>();
  for (const [id, model] of models) {
    if (model.subType === 'LimbNode' || model.subType === 'Limb' || model.subType === 'Root') {
      jointModelIds.add(id);
    }
  }

  for (const [geoId, geoObj] of objectById) {
    if (geoObj.name !== 'Geometry') continue;
    const rawVerts = numArray(findChild(geoObj, 'Vertices'));
    const cpCount = Math.floor(rawVerts.length / 3);
    if (cpCount <= 0) continue;

    for (const child of childrenOf.get(geoId) ?? []) {
      const deformer = objectById.get(child.id);
      if (!deformer || deformer.name !== 'Deformer') continue;
      const defType = String(deformer.props[2] ?? deformer.props[1] ?? '');

      if (defType === 'Skin' && !skinByGeoId.has(geoId)) {
        const skinRawName = splitAttrName(deformer.props[1] ?? deformer.props[0]).name || 'Armature';
        const uniqueJoints: string[] = [];
        const jointSlotByModelId = new Map<string, number>();
        const transformLinks = new Map<string, Matrix4>();
        const cpMap = Array.from({ length: cpCount }, () => new Map<number, number>());

        for (const subConn of childrenOf.get(child.id) ?? []) {
          const cluster = objectById.get(subConn.id);
          if (!cluster || cluster.name !== 'Deformer' || String(cluster.props[2] ?? cluster.props[1] ?? '') !== 'Cluster') continue;
          const boneConn = (childrenOf.get(subConn.id) ?? []).find(c => models.has(c.id));
          if (!boneConn) continue;
          const boneId = boneConn.id;
          jointModelIds.add(boneId);

          let slot = jointSlotByModelId.get(boneId);
          if (slot === undefined) {
            if (uniqueJoints.length >= 1024) continue;
            slot = uniqueJoints.length;
            uniqueJoints.push(boneId);
            jointSlotByModelId.set(boneId, slot);
          }

          const linkArr = numArray(findChild(cluster, 'TransformLink'));
          if (linkArr.length === 16 && !transformLinks.has(boneId)) {
            transformLinks.set(boneId, new Matrix4().fromArray(linkArr));
          }

          const idxArr = numArray(findChild(cluster, 'Indexes'));
          const wgtArr = numArray(findChild(cluster, 'Weights'));
          const len = Math.min(idxArr.length, wgtArr.length);
          for (let i = 0; i < len; i++) {
            const cp = Math.trunc(idxArr[i]!);
            const w = wgtArr[i]!;
            if (cp >= 0 && cp < cpCount && Number.isFinite(w) && w > 0) {
              const map = cpMap[cp]!;
              map.set(slot, (map.get(slot) ?? 0) + w);
            }
          }
        }

        if (uniqueJoints.length > 0) {
          skinByGeoId.set(geoId, {
            skinId: child.id,
            skinName: skinRawName,
            jointModelIds: uniqueJoints,
            transformLinks,
            cpInfluences: cpMap.map(m => [...m.entries()]),
          });
        }
      } else if (defType === 'BlendShape') {
        const list = morphsByGeoId.get(geoId) ?? [];
        for (const chConn of childrenOf.get(child.id) ?? []) {
          const chNode = objectById.get(chConn.id);
          if (!chNode || chNode.name !== 'Deformer' || String(chNode.props[2] ?? chNode.props[1] ?? '') !== 'BlendShapeChannel') continue;
          const chProps = readProperties(chNode);
          const initialPercent = propNumber(chProps, 'DeformPercent', Number(findChild(chNode, 'DeformPercent')?.props[0] ?? 0));
          const chName = splitAttrName(chNode.props[1] ?? chNode.props[0]).name;
          const shapeConn = (childrenOf.get(chConn.id) ?? []).find(c => objectById.get(c.id)?.name === 'Geometry');
          const shapeNode = shapeConn ? objectById.get(shapeConn.id) : undefined;
          if (shapeNode) {
            const shapeName = chName || splitAttrName(shapeNode.props[1] ?? shapeNode.props[0]).name || `Morph_${list.length + 1}`;
            list.push({ name: shapeName, initialWeight: initialPercent / 100, channelId: chConn.id, shapeNode });
          }
        }
        if (list.length) morphsByGeoId.set(geoId, list);
      }
    }
  }

  // Also read BindPose matrices as fallback when a bone has no TransformLink in a cluster
  const bindPoseFbx = new Map<string, Matrix4>();
  for (const [, obj] of objectById) {
    if (obj.name !== 'Pose' || String(obj.props[2] ?? obj.props[1] ?? '') !== 'BindPose') continue;
    for (const pNode of findChildren(obj, 'PoseNode')) {
      const targetNode = findChild(pNode, 'Node')?.props[0];
      const matArr = numArray(findChild(pNode, 'Matrix'));
      if (targetNode !== undefined && matArr.length === 16) {
        bindPoseFbx.set(idOf(targetNode), new Matrix4().fromArray(matArr));
      }
    }
  }

  // ── Emit Model3DDocument objects in topological parent-before-child order ──
  const orderedModelIds: string[] = [];
  const visitedModels = new Set<string>();
  const visitModel = (id: string): void => {
    if (visitedModels.has(id)) return;
    const m = models.get(id);
    if (!m) return;
    if (m.parentModelId) visitModel(m.parentModelId);
    visitedModels.add(id);
    orderedModelIds.push(id);
  };
  for (const id of models.keys()) visitModel(id);

  // Track which models are targeted by animation curves so we enforce pure TRS (no matrix override) on them
  const animatedModelIds = new Set<string>();
  for (const [id, obj] of objectById) {
    if (obj.name !== 'AnimationCurveNode') continue;
    for (const p of parentsOf.get(id) ?? []) {
      if (models.has(p.id)) animatedModelIds.add(p.id);
    }
  }

  const docObjectNameByModelId = new Map<string, string>();
  const builtGeoCache = new Map<string, BuiltGeometry>();
  const pendingSkins: Array<{ meshObjectName: string; skinData: RawSkinClusterData }> = [];

  for (const modelId of orderedModelIds) {
    const model = models.get(modelId)!;
    const objName = safeName(model.rawName, 'Object', [...docObjectNameByModelId.values()]);
    docObjectNameByModelId.set(modelId, objName);
  }

  for (const modelId of orderedModelIds) {
    const model = models.get(modelId)!;
    const objName = docObjectNameByModelId.get(modelId)!;
    const parentName = model.parentModelId ? docObjectNameByModelId.get(model.parentModelId) : undefined;
    const docLocalMat = convertFbxMatrixToDoc(model.localFbx, basis.basis4, basisInv4, unitScale);
    const decomposed = matrixToTransform(docLocalMat);
    delete decomposed.matrix;
    if (!animatedModelIds.has(modelId)) {
      const recomposed = composeTransform(decomposed);
      if (docLocalMat.some((v, idx) => Math.abs(v - recomposed[idx]!) > 1e-4)) {
        decomposed.matrix = docLocalMat;
      }
    }

    const visible = propNumber(model.props, 'Visibility', 1) !== 0;
    const modelConns = childrenOf.get(modelId) ?? [];
    const geoConn = modelConns.find(c => objectById.get(c.id)?.name === 'Geometry');
    const modelMaterials = modelConns
      .filter(c => materialNameById.has(c.id))
      .map(c => materialNameById.get(c.id)!);

    if (geoConn) {
      const geoNode = objectById.get(geoConn.id)!;
      const geoSig = `${geoConn.id}|${model.geoFbx.elements.map(v => v.toFixed(6)).join(',')}|${modelMaterials.join(',')}`;
      let built = builtGeoCache.get(geoSig);
      if (!built) {
        const meshName = safeName(splitAttrName(geoNode.props[1] ?? geoNode.props[0]).name || objName, objName, Object.keys(doc.meshes));
        built = buildGeometryMesh(
          geoNode,
          meshName,
          modelMaterials,
          model.geoFbx,
          basis,
          unitScale,
          skinByGeoId.get(geoConn.id),
          morphsByGeoId.get(geoConn.id) ?? [],
        ) ?? undefined;
        if (built) {
          doc.meshes[built.meshBlock.name] = built.meshBlock;
          builtGeoCache.set(geoSig, built);
        }
      }

      if (built) {
        const record: Object3DRecord = {
          name: objName,
          type: 'MESH',
          mesh: built.meshBlock.name,
          ...(parentName ? { parent: parentName } : {}),
          ...(jointModelIds.has(modelId) ? { joint: true } : {}),
          ...(built.initialMorphWeights ? { morphInfluences: [...built.initialMorphWeights] } : {}),
          transform: decomposed,
          modifiers: [],
          visible,
        };
        doc.objects.push(record);
        if (built.skinData) pendingSkins.push({ meshObjectName: objName, skinData: built.skinData });
        continue;
      }
    }

    // Non-mesh model (Joint / Armature / Empty)
    doc.objects.push({
      name: objName,
      type: 'EMPTY',
      ...(parentName ? { parent: parentName } : {}),
      ...(jointModelIds.has(modelId) ? { joint: true } : {}),
      transform: decomposed,
      modifiers: [],
      visible,
    });
  }

  if (!Object.keys(doc.meshes).length) {
    throw new Error('This FBX file contains no usable triangle meshes.');
  }

  // ── Finalize Skin3D inverseBindMatrices: IBM_doc[i] = TransformLink_doc[i]^{-1} * M_mesh_world_doc ──
  for (const { meshObjectName, skinData } of pendingSkins) {
    const meshObj = doc.objects.find(o => o.name === meshObjectName);
    if (!meshObj) continue;
    const meshWorldDoc = worldMatrixOf(doc, meshObjectName);
    const joints: string[] = [];
    const inverseBindMatrices: number[] = [];

    for (const boneModelId of skinData.jointModelIds) {
      const jointObjName = docObjectNameByModelId.get(boneModelId);
      if (!jointObjName) throw new Error('FBX skin references a missing joint object.');
      joints.push(jointObjName);
      const linkFbx = skinData.transformLinks.get(boneModelId) ?? bindPoseFbx.get(boneModelId) ?? getWorldFbx(boneModelId);
      const linkDoc = convertFbxMatrixToDoc(linkFbx, basis.basis4, basisInv4, unitScale);
      const ibmDoc = multiplyMatrices(invertMatrix(linkDoc), meshWorldDoc);
      inverseBindMatrices.push(...ibmDoc);
    }

    const skinName = safeName(skinData.skinName, 'Armature', Object.keys(doc.skins!));
    // Identify top-most common joint ancestor if present
    const jointSet = new Set(joints);
    const rootJoint = joints.find(j => {
      const p = doc.objects.find(o => o.name === j)?.parent;
      return !p || !jointSet.has(p);
    });
    const skinRecord: Skin3D = {
      name: skinName,
      joints,
      inverseBindMatrices,
      ...(rootJoint ? { skeleton: rootJoint } : {}),
    };
    doc.skins![skinName] = skinRecord;
    meshObj.skin = skinName;
  }

  // ── AnimationStacks → AnimationClip3D ──
  interface CurveData {
    times: number[];
    values: number[];
  }
  const curveById = new Map<string, CurveData>();
  for (const [id, obj] of objectById) {
    if (obj.name !== 'AnimationCurve') continue;
    const rawTimes = numArray(findChild(obj, 'KeyTime'));
    const rawValues = numArray(findChild(obj, 'KeyValueFloat'));
    const len = Math.min(rawTimes.length, rawValues.length);
    if (!len) continue;
    const times: number[] = [];
    const values: number[] = [];
    for (let i = 0; i < len; i++) {
      const sec = rawTimes[i]! / FBX_KTIME_PER_SECOND;
      if (!Number.isFinite(sec) || !Number.isFinite(rawValues[i]!)) continue;
      if (times.length && Math.fround(sec) <= Math.fround(times[times.length - 1]!)) continue;
      times.push(sec);
      values.push(rawValues[i]!);
    }
    if (times.length) curveById.set(id, { times, values });
  }

  interface CurveNodeAxes {
    attr: string;
    x?: CurveData;
    y?: CurveData;
    z?: CurveData;
    morph?: CurveData;
  }
  const curveNodeById = new Map<string, CurveNodeAxes>();
  for (const [id, obj] of objectById) {
    if (obj.name !== 'AnimationCurveNode') continue;
    const attr = splitAttrName(obj.props[1] ?? obj.props[0]).name;
    const entry: CurveNodeAxes = { attr };
    for (const c of childrenOf.get(id) ?? []) {
      const curve = curveById.get(c.id);
      if (!curve) continue;
      const rel = c.property ?? '';
      if (/X$/i.test(rel)) entry.x = curve;
      else if (/Y$/i.test(rel)) entry.y = curve;
      else if (/Z$/i.test(rel)) entry.z = curve;
      else if (/DeformPercent/i.test(rel) || attr === 'DeformPercent') entry.morph = curve;
    }
    if (entry.x || entry.y || entry.z || entry.morph) curveNodeById.set(id, entry);
  }

  // Map BlendShapeChannel ID -> { meshObjectName, morphIndex, morphCount }
  const morphChannelTargets = new Map<string, Array<{ objectName: string; morphIndex: number; morphCount: number }>>();
  for (const [geoId, morphList] of morphsByGeoId) {
    for (const [modelId] of models) {
      const hasGeo = (childrenOf.get(modelId) ?? []).some(c => c.id === geoId);
      const objectName = docObjectNameByModelId.get(modelId);
      if (!hasGeo || !objectName) continue;
      const obj = doc.objects.find(o => o.name === objectName);
      const count = obj?.mesh ? doc.meshes[obj.mesh]?.morphTargets?.length ?? 0 : 0;
      if (count !== morphList.length) continue;
      morphList.forEach((m, idx) => {
        const arr = morphChannelTargets.get(m.channelId) ?? [];
        arr.push({ objectName, morphIndex: idx, morphCount: count });
        morphChannelTargets.set(m.channelId, arr);
      });
    }
  }

  for (const [stackId, stackObj] of objectById) {
    if (stackObj.name !== 'AnimationStack') continue;
    const rawClipName = splitAttrName(stackObj.props[1] ?? stackObj.props[0]).name || 'Animation';
    const layerConn = (childrenOf.get(stackId) ?? []).find(c => objectById.get(c.id)?.name === 'AnimationLayer');
    if (!layerConn) continue;

    const perModelCurves = new Map<string, { T?: CurveNodeAxes; R?: CurveNodeAxes; S?: CurveNodeAxes }>();
    const perMeshMorphCurves = new Map<string, { count: number; channels: Map<number, CurveData> }>();

    for (const cnConn of childrenOf.get(layerConn.id) ?? []) {
      const cn = curveNodeById.get(cnConn.id);
      if (!cn) continue;
      for (const parent of parentsOf.get(cnConn.id) ?? []) {
        if (models.has(parent.id) && (cn.x || cn.y || cn.z)) {
          const group = perModelCurves.get(parent.id) ?? {};
          const prop = parent.property ?? cn.attr;
          if (prop.includes('Translation') || cn.attr === 'T') group.T = cn;
          else if (prop.includes('Rotation') || cn.attr === 'R') group.R = cn;
          else if (prop.includes('Scaling') || cn.attr === 'S') group.S = cn;
          perModelCurves.set(parent.id, group);
        } else if (cn.morph && morphChannelTargets.has(parent.id)) {
          for (const target of morphChannelTargets.get(parent.id)!) {
            const mEntry = perMeshMorphCurves.get(target.objectName) ?? { count: target.morphCount, channels: new Map() };
            mEntry.channels.set(target.morphIndex, cn.morph);
            perMeshMorphCurves.set(target.objectName, mEntry);
          }
        }
      }
    }

    const tracks: AnimationTrack3D[] = [];
    for (const [modelId, group] of perModelCurves) {
      const model = models.get(modelId)!;
      const objName = docObjectNameByModelId.get(modelId);
      if (!objName || (!group.T && !group.R && !group.S)) continue;

      const collectTimes = (...axes: Array<CurveNodeAxes | undefined>): number[] => {
        const all: number[] = [];
        for (const a of axes) {
          if (!a) continue;
          if (a.x) all.push(...a.x.times);
          if (a.y) all.push(...a.y.times);
          if (a.z) all.push(...a.z.times);
        }
        all.sort((a, b) => a - b);
        const minTime = all.length && all[0]! < 0 ? all[0]! : 0;
        const unique: number[] = [];
        for (const rawT of all) {
          const shifted = Math.max(0, rawT - minTime);
          if (!unique.length || Math.fround(shifted) > Math.fround(unique[unique.length - 1]!)) {
            unique.push(shifted);
          }
        }
        return unique;
      };

      const rawMinTime = (() => {
        let m = Infinity;
        for (const a of [group.T, group.R, group.S]) {
          for (const c of [a?.x, a?.y, a?.z]) if (c?.times.length && c.times[0]! < m) m = c.times[0]!;
        }
        return m < 0 ? m : 0;
      })();

      const hasPivot = model.tf.rotationPivot.some(v => v !== 0) || model.tf.scalingPivot.some(v => v !== 0);
      const unifiedTimes = collectTimes(group.T, group.R, group.S);
      if (!unifiedTimes.length) continue;

      const emitT = Boolean(group.T) || (hasPivot && Boolean(group.R || group.S));
      const emitR = Boolean(group.R);
      const emitS = Boolean(group.S);
      const tVals: number[] = [];
      const rVals: number[] = [];
      const sVals: number[] = [];
      let prevQuat: number[] | null = null;

      for (const shiftedSec of unifiedTimes) {
        const evalSec = shiftedSec + rawMinTime;
        const curT: [number, number, number] = group.T
          ? [
              group.T.x ? sampleLinearCurve(group.T.x.times, group.T.x.values, evalSec, model.tf.translation[0]) : model.tf.translation[0],
              group.T.y ? sampleLinearCurve(group.T.y.times, group.T.y.values, evalSec, model.tf.translation[1]) : model.tf.translation[1],
              group.T.z ? sampleLinearCurve(group.T.z.times, group.T.z.values, evalSec, model.tf.translation[2]) : model.tf.translation[2],
            ]
          : model.tf.translation;
        const curR: [number, number, number] = group.R
          ? [
              group.R.x ? sampleLinearCurve(group.R.x.times, group.R.x.values, evalSec, model.tf.rotationDeg[0]) : model.tf.rotationDeg[0],
              group.R.y ? sampleLinearCurve(group.R.y.times, group.R.y.values, evalSec, model.tf.rotationDeg[1]) : model.tf.rotationDeg[1],
              group.R.z ? sampleLinearCurve(group.R.z.times, group.R.z.values, evalSec, model.tf.rotationDeg[2]) : model.tf.rotationDeg[2],
            ]
          : model.tf.rotationDeg;
        const curS: [number, number, number] = group.S
          ? [
              group.S.x ? sampleLinearCurve(group.S.x.times, group.S.x.values, evalSec, model.tf.scale[0]) : model.tf.scale[0],
              group.S.y ? sampleLinearCurve(group.S.y.times, group.S.y.values, evalSec, model.tf.scale[1]) : model.tf.scale[1],
              group.S.z ? sampleLinearCurve(group.S.z.times, group.S.z.values, evalSec, model.tf.scale[2]) : model.tf.scale[2],
            ]
          : model.tf.scale;

        const fbxMat = composeFbxLocalMatrix(model.tf, curT, curR, curS);
        const docMat = convertFbxMatrixToDoc(fbxMat, basis.basis4, basisInv4, unitScale);
        const trs = matrixToTransform(docMat);
        if (emitT) tVals.push(trs.location.x, trs.location.y, trs.location.z);
        if (emitR) {
          let q = trs.rotationQuaternion ?? [0, 0, 0, 1];
          if (prevQuat && q[0]! * prevQuat[0]! + q[1]! * prevQuat[1]! + q[2]! * prevQuat[2]! + q[3]! * prevQuat[3]! < 0) {
            q = [-q[0]!, -q[1]!, -q[2]!, -q[3]!];
          }
          prevQuat = q;
          rVals.push(q[0]!, q[1]!, q[2]!, q[3]!);
        }
        if (emitS) sVals.push(trs.scale.x, trs.scale.y, trs.scale.z);
      }

      const restObj = doc.objects.find(o => o.name === objName);
      const restLoc = restObj ? [restObj.transform.location.x, restObj.transform.location.y, restObj.transform.location.z] : [0, 0, 0];
      const restQuat = restObj?.transform.rotationQuaternion ?? [0, 0, 0, 1];
      const restScl = restObj ? [restObj.transform.scale.x, restObj.transform.scale.y, restObj.transform.scale.z] : [1, 1, 1];

      const pushCompactTrack = (pathName: 'translation' | 'rotation' | 'scale', stride: number, vals: number[], restRef: number[]): void => {
        if (!vals.length) return;
        let variesFromFirst = false;
        let variesFromRest = false;
        for (let k = 0; k < unifiedTimes.length; k++) {
          const base = k * stride;
          if (stride === 4) {
            const dotFirst = Math.abs(vals[base]! * vals[0]! + vals[base + 1]! * vals[1]! + vals[base + 2]! * vals[2]! + vals[base + 3]! * vals[3]!);
            const dotRest = Math.abs(vals[base]! * restRef[0]! + vals[base + 1]! * restRef[1]! + vals[base + 2]! * restRef[2]! + vals[base + 3]! * restRef[3]!);
            if (1 - dotFirst > 1e-6) variesFromFirst = true;
            if (1 - dotRest > 1e-6) variesFromRest = true;
          } else {
            for (let c = 0; c < stride; c++) {
              if (Math.abs(vals[base + c]! - vals[c]!) > 1e-5) variesFromFirst = true;
              if (Math.abs(vals[base + c]! - restRef[c]!) > 1e-5) variesFromRest = true;
            }
          }
          if (variesFromFirst && variesFromRest) break;
        }
        if (!variesFromFirst && !variesFromRest) return;
        if (!variesFromFirst && unifiedTimes.length > 2) {
          const firstTuple = vals.slice(0, stride);
          tracks.push({
            object: objName,
            path: pathName,
            times: [unifiedTimes[0]!, unifiedTimes[unifiedTimes.length - 1]!],
            values: [...firstTuple, ...firstTuple],
            interpolation: 'LINEAR',
          });
          return;
        }
        tracks.push({ object: objName, path: pathName, times: unifiedTimes, values: vals, interpolation: 'LINEAR' });
      };

      if (emitT) pushCompactTrack('translation', 3, tVals, restLoc);
      if (emitR) pushCompactTrack('rotation', 4, rVals, restQuat);
      if (emitS) pushCompactTrack('scale', 3, sVals, restScl);
    }

    for (const [objName, morphEntry] of perMeshMorphCurves) {
      const allTimes: number[] = [];
      for (const curve of morphEntry.channels.values()) allTimes.push(...curve.times);
      allTimes.sort((a, b) => a - b);
      const minT = allTimes.length && allTimes[0]! < 0 ? allTimes[0]! : 0;
      const times: number[] = [];
      for (const rawT of allTimes) {
        const s = Math.max(0, rawT - minT);
        if (!times.length || Math.fround(s) > Math.fround(times[times.length - 1]!)) times.push(s);
      }
      if (!times.length) continue;
      const obj = doc.objects.find(o => o.name === objName);
      const defaults = obj?.morphInfluences ?? new Array<number>(morphEntry.count).fill(0);
      const values: number[] = [];
      for (const s of times) {
        const evalT = s + minT;
        for (let m = 0; m < morphEntry.count; m++) {
          const curve = morphEntry.channels.get(m);
          const pct = curve ? sampleLinearCurve(curve.times, curve.values, evalT, (defaults[m] ?? 0) * 100) : (defaults[m] ?? 0) * 100;
          values.push(Math.max(0, Math.min(1, pct / 100)));
        }
      }
      tracks.push({ object: objName, path: 'weights', times, values, interpolation: 'LINEAR' });
    }

    if (tracks.length) {
      const clipName = safeName(rawClipName, 'Clip', Object.keys(doc.clips!));
      doc.clips![clipName] = { name: clipName, tracks };
    }
  }

  const parsed = parseDocument(doc);
  return {
    meshes: parsed.meshes,
    materials: parsed.materials,
    objects: parsed.objects,
    textures: parsed.textures,
    skins: parsed.skins,
    clips: parsed.clips,
    unitScale,
  };
}

export async function importFbx(path: string, options: FbxImportOptions = {}): Promise<ImportedMeshes & { unitScale?: number }> {
  const scene = await importFbxScene(path, options);
  const imported: ImportedMeshes & { unitScale?: number } = Object.values(scene.meshes).map((mesh): ImportedMesh => {
    const material = mesh.materials[0] ? scene.materials[mesh.materials[0]] : undefined;
    return {
      name: mesh.name,
      positions: mesh.positions!,
      normals: mesh.normals ?? [],
      indices: mesh.indices!,
      ...(mesh.uvs ? { uvs: mesh.uvs } : {}),
      ...(mesh.skinIndices ? { skinIndices: mesh.skinIndices, skinWeights: mesh.skinWeights } : {}),
      ...(material ? { material: { name: material.name, baseColor: material.baseColor, metallic: material.metallic, roughness: material.roughness } } : {}),
    };
  });
  imported.scene = scene;
  imported.unitScale = scene.unitScale;
  return imported;
}
