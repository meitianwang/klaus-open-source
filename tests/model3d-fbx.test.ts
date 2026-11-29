import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import type { WorkspaceStore } from '../main/services/workspaces';
import { Model3DService } from '../main/model3d/service';
import { decodeTgaToPng, exportDocumentGlb, importFbx, importGltf } from '../main/model3d/io';
import { createTexture } from '../main/model3d/texture-edit';
import { record, type Data } from '../main/visuals/data';
import { assert, assertEqual, Harness } from './harness';

const h = new Harness();
const root = mkdtempSync(join(__dirname, 'model3d-fbx-store-'));

const workspaces = {
  resolveSessionDirectory: (id: string): string => join(root, 'sessions', id.replace(/[^a-zA-Z0-9_-]/g, '_')),
  sessionDirectory: async (id: string): Promise<string> => {
    const dir = join(root, 'sessions', id.replace(/[^a-zA-Z0-9_-]/g, '_'));
    await mkdir(dir, { recursive: true });
    return dir;
  },
  withDirectoryOperation: async <T>(_roots: () => Promise<string[]>, op: () => T | Promise<T>): Promise<T> => op(),
} as unknown as Pick<WorkspaceStore, 'resolveSessionDirectory' | 'sessionDirectory' | 'withDirectoryOperation'>;

const service = new Model3DService({
  configRoot: root,
  windowId: 77,
  workspaces,
  emit: () => {},
});

const toolValue = (result: Data): Data => {
  assert(result.isError !== true, `tool returned an error: ${JSON.stringify(result)}`);
  return record(result.structuredContent);
};

function decodePngRgba(png: Buffer): { width: number; height: number; pixels: Uint8Array } {
  assertEqual(png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), true, 'valid PNG header');
  let offset = 8;
  let width = 0;
  let height = 0;
  const idat: Buffer[] = [];
  while (offset + 12 <= png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.subarray(offset + 4, offset + 8).toString('ascii');
    const data = png.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const pixels = new Uint8Array(width * height * 4);
  const stride = width * 4 + 1;
  for (let y = 0; y < height; y++) {
    assertEqual(raw[y * stride], 0, 'unfiltered scanline');
    pixels.set(raw.subarray(y * stride + 1, y * stride + 1 + width * 4), y * width * 4);
  }
  return { width, height, pixels };
}

function makeTgaHeader(options: {
  imageType: number;
  width: number;
  height: number;
  bpp: number;
  descriptor?: number;
  colorMapLength?: number;
  colorMapEntryBits?: number;
}): Buffer {
  const header = Buffer.alloc(18, 0);
  if (options.colorMapLength) {
    header[1] = 1;
    header.writeUInt16LE(options.colorMapLength, 5);
    header[7] = options.colorMapEntryBits ?? 24;
  }
  header[2] = options.imageType;
  header.writeUInt16LE(options.width, 12);
  header.writeUInt16LE(options.height, 14);
  header[16] = options.bpp;
  header[17] = options.descriptor ?? 0x20; // top-left origin unless overridden
  return header;
}

// ───────────────────────── TGA decoding & PNG padding ─────────────────────────

h.test('TGA decoder handles uncompressed BGR, bottom-up flip, XRGB zero-alpha, RLE RGBA and paletted images', async () => {
  // 1. Bottom-up 24-bit BGR (2x2)
  const bgrBottomUp = Buffer.concat([
    makeTgaHeader({ imageType: 2, width: 2, height: 2, bpp: 24, descriptor: 0x00 }),
    // Bottom row first: blue, green; Top row second: red, white
    Buffer.from([
      255, 0, 0, 0, 255, 0,
      0, 0, 255, 255, 255, 255,
    ]),
  ]);
  const decodedBgr = decodePngRgba(decodeTgaToPng(bgrBottomUp).png);
  assertEqual(decodedBgr.width, 2, 'BGR width');
  assertEqual(decodedBgr.height, 2, 'BGR height');
  // Top-left pixel should be red (255,0,0,255)
  assertEqual(JSON.stringify(Array.from(decodedBgr.pixels.slice(0, 4))), JSON.stringify([255, 0, 0, 255]), 'bottom-up top-left pixel flipped to red');
  // Bottom-left pixel should be blue (0,0,255,255)
  assertEqual(JSON.stringify(Array.from(decodedBgr.pixels.slice(8, 12))), JSON.stringify([0, 0, 255, 255]), 'bottom-up bottom-left pixel flipped to blue');

  // 2. DirectX/UE 32-bit X8R8G8B8 with alphaBits=0 and all-zero alpha bytes -> opaque 255
  const xrgb = Buffer.concat([
    makeTgaHeader({ imageType: 2, width: 2, height: 1, bpp: 32, descriptor: 0x20 }),
    Buffer.from([10, 20, 30, 0, 40, 50, 60, 0]),
  ]);
  const decodedXrgb = decodePngRgba(decodeTgaToPng(xrgb).png);
  assertEqual(JSON.stringify(Array.from(decodedXrgb.pixels)), JSON.stringify([30, 20, 10, 255, 60, 50, 40, 255]), 'XRGB zero alpha promoted to opaque');

  // 3. RLE 32-bit BGRA (type 10, 3x1: run of 2 cyan pixels + 1 literal semi-transparent magenta)
  const rle = Buffer.concat([
    makeTgaHeader({ imageType: 10, width: 3, height: 1, bpp: 32, descriptor: 0x28 }),
    Buffer.from([
      0x81, 255, 255, 0, 255, // RLE packet: 2 pixels of B=255,G=255,R=0,A=255
      0x00, 255, 0, 255, 128, // Raw packet: 1 pixel of B=255,G=0,R=255,A=128
    ]),
  ]);
  const decodedRle = decodePngRgba(decodeTgaToPng(rle).png);
  assertEqual(JSON.stringify(Array.from(decodedRle.pixels)), JSON.stringify([0, 255, 255, 255, 0, 255, 255, 255, 255, 0, 255, 128]), 'RLE BGRA decoded');

  // 4. Paletted 8-bit (type 1, 2 entries of 24-bit BGR)
  const paletted = Buffer.concat([
    makeTgaHeader({ imageType: 1, width: 2, height: 1, bpp: 8, descriptor: 0x20, colorMapLength: 2, colorMapEntryBits: 24 }),
    Buffer.from([0, 128, 255, 255, 64, 0]), // palette[0] = RGB(255,128,0), palette[1] = RGB(0,64,255)
    Buffer.from([1, 0]),
  ]);
  const decodedPal = decodePngRgba(decodeTgaToPng(paletted).png);
  assertEqual(JSON.stringify(Array.from(decodedPal.pixels)), JSON.stringify([0, 64, 255, 255, 255, 128, 0, 255]), 'paletted TGA decoded');

  // 5. Native model3d_texture action=import on a .tga file
  const tgaPath = join(root, 'albedo.tga');
  writeFileSync(tgaPath, rle);
  const scene = toolValue(await service.execute('sess-tga', 'model3d_scene', { action: 'new', title: 'TGA Scene' }));
  const importedTex = toolValue(await service.execute('sess-tga', 'model3d_texture', {
    id: String(scene.id),
    action: 'import',
    name: 'Hero_Albedo',
    path: tgaPath,
  }));
  assertEqual(importedTex.width, 3, 'imported TGA width');
  assertEqual(importedTex.height, 1, 'imported TGA height');
  service.releaseSession('sess-tga');
});

h.test('glTF importer accepts 1 to 3 zero alignment bytes after PNG IEND and rejects non-zero trailing garbage', async () => {
  const basePng = Buffer.from(createTexture('pad_tex', 2, 2, [0.2, 0.5, 0.8, 1]).dataBase64, 'base64');

  function makeGlbWithImageBytes(imageBytes: Buffer): Buffer {
    const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const uv = new Float32Array([0, 0, 1, 0, 0, 1]);
    const idx = new Uint16Array([0, 1, 2, 0]); // padded to 8 bytes
    const geomBuf = Buffer.concat([Buffer.from(pos.buffer), Buffer.from(uv.buffer), Buffer.from(idx.buffer)]);
    const binOffset = geomBuf.length;
    const totalUnpadded = geomBuf.length + imageBytes.length;
    const binPad = (4 - (totalUnpadded % 4)) % 4;
    const binChunk = Buffer.concat([geomBuf, imageBytes, Buffer.alloc(binPad, 0)]);
    const gltf = {
      asset: { version: '2.0' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ name: 'Tri', mesh: 0 }],
      meshes: [{ name: 'Tri', primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2, material: 0 }] }],
      materials: [{ name: 'Mat', pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
      textures: [{ source: 0 }],
      images: [{ bufferView: 3, mimeType: 'image/png' }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 36 },
        { buffer: 0, byteOffset: 36, byteLength: 24 },
        { buffer: 0, byteOffset: 60, byteLength: 6 },
        { buffer: 0, byteOffset: binOffset, byteLength: imageBytes.length },
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
        { bufferView: 1, componentType: 5126, count: 3, type: 'VEC2' },
        { bufferView: 2, componentType: 5123, count: 3, type: 'SCALAR' },
      ],
      buffers: [{ byteLength: binChunk.length }],
    };
    const jsonRaw = Buffer.from(JSON.stringify(gltf), 'utf8');
    const jsonPad = (4 - (jsonRaw.length % 4)) % 4;
    const jsonChunk = Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]);
    const header = Buffer.alloc(12);
    header.writeUInt32LE(0x46546c67, 0);
    header.writeUInt32LE(2, 4);
    header.writeUInt32LE(12 + 8 + jsonChunk.length + 8 + binChunk.length, 8);
    const jsonHdr = Buffer.alloc(8);
    jsonHdr.writeUInt32LE(jsonChunk.length, 0);
    jsonHdr.writeUInt32LE(0x4e4f534a, 4);
    const binHdr = Buffer.alloc(8);
    binHdr.writeUInt32LE(binChunk.length, 0);
    binHdr.writeUInt32LE(0x004e4942, 4);
    return Buffer.concat([header, jsonHdr, jsonChunk, binHdr, binChunk]);
  }

  const okPath = join(root, 'padded-ok.glb');
  writeFileSync(okPath, makeGlbWithImageBytes(Buffer.concat([basePng, Buffer.from([0, 0, 0])])));
  const imported = await importGltf(okPath);
  const texEntry = Object.values(imported.scene!.textures ?? {})[0]!;
  assertEqual(Buffer.from(texEntry.dataBase64, 'base64').length, basePng.length, 'trailing zero padding stripped cleanly');

  const badPath = join(root, 'padded-bad.glb');
  writeFileSync(badPath, makeGlbWithImageBytes(Buffer.concat([basePng, Buffer.from([0, 0x42])])));
  let badError = '';
  try { await importGltf(badPath); } catch (error) { badError = String(error); }
  assert(badError.includes('PNG end chunk') || badError.includes('trailing'), `expected PNG end/trailing rejection, got: ${badError}`);
});

// ───────────────────────── ASCII & Binary FBX Importer ─────────────────────────

interface BinProp {
  type: 'I' | 'L' | 'D' | 'S' | 'd' | 'f' | 'i' | 'l';
  value: number | bigint | string | number[] | bigint[];
  compressed?: boolean;
}
interface BinNode {
  name: string;
  props?: BinProp[];
  children?: BinNode[];
}

function encodeBinProp(prop: BinProp): Buffer {
  if (prop.type === 'I') {
    const b = Buffer.alloc(5); b[0] = 'I'.charCodeAt(0); b.writeInt32LE(Number(prop.value), 1); return b;
  }
  if (prop.type === 'L') {
    const b = Buffer.alloc(9); b[0] = 'L'.charCodeAt(0); b.writeBigInt64LE(BigInt(prop.value as bigint | number | string), 1); return b;
  }
  if (prop.type === 'D') {
    const b = Buffer.alloc(9); b[0] = 'D'.charCodeAt(0); b.writeDoubleLE(Number(prop.value), 1); return b;
  }
  if (prop.type === 'S') {
    const raw = Buffer.from(String(prop.value), 'utf8');
    const b = Buffer.alloc(5 + raw.length); b[0] = 'S'.charCodeAt(0); b.writeUInt32LE(raw.length, 1); raw.copy(b, 5); return b;
  }
  const arr = prop.value as Array<number | bigint>;
  let payload: Buffer;
  if (prop.type === 'd') {
    payload = Buffer.alloc(arr.length * 8);
    arr.forEach((v, i) => payload.writeDoubleLE(Number(v), i * 8));
  } else if (prop.type === 'f') {
    payload = Buffer.alloc(arr.length * 4);
    arr.forEach((v, i) => payload.writeFloatLE(Number(v), i * 4));
  } else if (prop.type === 'i') {
    payload = Buffer.alloc(arr.length * 4);
    arr.forEach((v, i) => payload.writeInt32LE(Number(v), i * 4));
  } else {
    payload = Buffer.alloc(arr.length * 8);
    arr.forEach((v, i) => payload.writeBigInt64LE(BigInt(v), i * 8));
  }
  const stored = prop.compressed ? deflateSync(payload) : payload;
  const hdr = Buffer.alloc(13);
  hdr[0] = prop.type.charCodeAt(0);
  hdr.writeUInt32LE(arr.length, 1);
  hdr.writeUInt32LE(prop.compressed ? 1 : 0, 5);
  hdr.writeUInt32LE(stored.length, 9);
  return Buffer.concat([hdr, stored]);
}

function buildBinaryFbx(version: number, nodes: BinNode[]): Buffer {
  const is64 = version >= 7500;
  const sentinelLen = is64 ? 25 : 13;
  const magic = Buffer.alloc(27);
  Buffer.from('Kaydara FBX Binary  \x00\x1a\x00', 'binary').copy(magic, 0);
  magic.writeUInt32LE(version, 23);

  const chunks: Buffer[] = [magic];
  let cursor = magic.length;

  function emitNode(node: BinNode): void {
    const nameBytes = Buffer.from(node.name, 'utf8');
    const propBuf = Buffer.concat((node.props ?? []).map(encodeBinProp));
    const headerLen = (is64 ? 25 : 13) + nameBytes.length;
    const headerPos = chunks.length;
    chunks.push(Buffer.alloc(headerLen));
    cursor += headerLen;
    if (propBuf.length) { chunks.push(propBuf); cursor += propBuf.length; }
    const children = node.children ?? [];
    if (children.length) {
      for (const child of children) emitNode(child);
      chunks.push(Buffer.alloc(sentinelLen, 0));
      cursor += sentinelLen;
    }
    const hdr = Buffer.alloc(headerLen);
    if (is64) {
      hdr.writeBigUInt64LE(BigInt(cursor), 0);
      hdr.writeBigUInt64LE(BigInt((node.props ?? []).length), 8);
      hdr.writeBigUInt64LE(BigInt(propBuf.length), 16);
      hdr[24] = nameBytes.length;
      nameBytes.copy(hdr, 25);
    } else {
      hdr.writeUInt32LE(cursor, 0);
      hdr.writeUInt32LE((node.props ?? []).length, 4);
      hdr.writeUInt32LE(propBuf.length, 8);
      hdr[12] = nameBytes.length;
      nameBytes.copy(hdr, 13);
    }
    chunks[headerPos] = hdr;
  }

  for (const node of nodes) emitNode(node);
  chunks.push(Buffer.alloc(sentinelLen, 0));
  return Buffer.concat(chunks);
}

h.test('Binary FBX 7700 (64-bit) imports >2^53 IDs, cm scaling, UE stem TGA PBR maps, duplicate clusters, BlendShape and AnimationStack', async () => {
  const fbxDir = mkdtempSync(join(root, 'fbx7700-'));
  // Write stem-matched PBR TGA maps in the same directory: MI_chr99_armor1 -> T_Chr99_armor_C/N/ORM.tga
  const makeSolidTga = (r: number, g: number, b: number): Buffer => Buffer.concat([
    makeTgaHeader({ imageType: 2, width: 2, height: 2, bpp: 24, descriptor: 0x20 }),
    Buffer.from([b, g, r, b, g, r, b, g, r, b, g, r]),
  ]);
  writeFileSync(join(fbxDir, 'T_Chr99_armor_C.tga'), makeSolidTga(220, 180, 90));
  writeFileSync(join(fbxDir, 'T_Chr99_armor_N.tga'), makeSolidTga(128, 128, 255));
  writeFileSync(join(fbxDir, 'T_Chr99_armor_ORM.tga'), makeSolidTga(255, 140, 200));

  // Object IDs deliberately above Number.MAX_SAFE_INTEGER (9007199254740991)
  const ID_GEOM = 9007199254741001n;
  const ID_MESH = 9007199254741003n;
  const ID_MAT1 = 9007199254741005n;
  const ID_MAT2 = 9007199254741007n;
  const ID_ROOT_BONE = 9007199254741009n;
  const ID_TIP_BONE = 9007199254741011n;
  const ID_SKIN = 9007199254741013n;
  const ID_CLUSTER_A = 9007199254741015n;
  const ID_CLUSTER_B_DUP = 9007199254741017n; // duplicate cluster pointing to same ROOT_BONE!
  const ID_CLUSTER_TIP = 9007199254741019n;
  const ID_BS = 9007199254741021n;
  const ID_BS_CH = 9007199254741023n;
  const ID_SHAPE = 9007199254741025n;
  const ID_STACK = 9007199254741027n;
  const ID_LAYER = 9007199254741029n;
  const ID_CNODE = 9007199254741031n;
  const ID_CURVE_X = 9007199254741033n;
  const ID_CURVE_Y = 9007199254741035n;
  const ID_CURVE_Z = 9007199254741037n;

  const p70 = (name: string, type: string, values: Array<number | string>): BinNode => ({
    name: 'P',
    props: [
      { type: 'S', value: name },
      { type: 'S', value: type },
      { type: 'S', value: '' },
      { type: 'S', value: '' },
      ...values.map(v => (typeof v === 'string' ? { type: 'S' as const, value: v } : { type: 'D' as const, value: v })),
    ],
  });

  // Two quads in FBX +Y up centimetres (height 200 cm -> 2.0 m in +Z up!)
  const vertices = [
    -50, 0, 0, 50, 0, 0, 50, 100, 0, -50, 100, 0,
    -50, 100, 0, 50, 100, 0, 50, 200, 0, -50, 200, 0,
  ];
  const polyIdx = [0, 1, 2, ~3, 4, 5, 6, ~7];
  const uvs = [0, 0, 1, 0, 1, 1, 0, 1];
  const uvIdx = [0, 1, 2, 3, 0, 1, 2, 3];
  const ident16 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const tipLink16 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 100, 0, 1];
  const KTIME = 46186158000n;

  const fbxBytes = buildBinaryFbx(7700, [
    {
      name: 'GlobalSettings',
      children: [{
        name: 'Properties70',
        children: [
          p70('UpAxis', 'int', [1]),
          p70('UpAxisSign', 'int', [1]),
          p70('FrontAxis', 'int', [2]),
          p70('FrontAxisSign', 'int', [1]),
          p70('CoordAxis', 'int', [0]),
          p70('CoordAxisSign', 'int', [1]),
          p70('UnitScaleFactor', 'double', [1.0]), // 1 cm per FBX unit -> 0.01 m
        ],
      }],
    },
    {
      name: 'Objects',
      children: [
        {
          name: 'Geometry',
          props: [{ type: 'L', value: ID_GEOM }, { type: 'S', value: 'BodyGeo\x00\x01Geometry' }, { type: 'S', value: 'Mesh' }],
          children: [
            { name: 'Vertices', props: [{ type: 'd', value: vertices, compressed: true }] },
            { name: 'PolygonVertexIndex', props: [{ type: 'i', value: polyIdx, compressed: true }] },
            {
              name: 'LayerElementUV',
              props: [{ type: 'I', value: 0 }],
              children: [
                { name: 'MappingInformationType', props: [{ type: 'S', value: 'ByPolygonVertex' }] },
                { name: 'ReferenceInformationType', props: [{ type: 'S', value: 'IndexToDirect' }] },
                { name: 'UV', props: [{ type: 'd', value: uvs }] },
                { name: 'UVIndex', props: [{ type: 'i', value: uvIdx }] },
              ],
            },
            {
              name: 'LayerElementMaterial',
              props: [{ type: 'I', value: 0 }],
              children: [
                { name: 'MappingInformationType', props: [{ type: 'S', value: 'ByPolygon' }] },
                { name: 'ReferenceInformationType', props: [{ type: 'S', value: 'IndexToDirect' }] },
                { name: 'Materials', props: [{ type: 'i', value: [0, 1] }] },
              ],
            },
          ],
        },
        {
          name: 'Geometry',
          props: [{ type: 'L', value: ID_SHAPE }, { type: 'S', value: 'RoarOpen\x00\x01Geometry' }, { type: 'S', value: 'Shape' }],
          children: [
            { name: 'Indexes', props: [{ type: 'i', value: [6, 7] }] },
            { name: 'Vertices', props: [{ type: 'd', value: [0, 20, 0, 0, 20, 0] }] }, // +0.2m upward in FBX Y -> +0.2m Z in doc
          ],
        },
        {
          name: 'Model',
          props: [{ type: 'L', value: ID_MESH }, { type: 'S', value: 'DragonBody\x00\x01Model' }, { type: 'S', value: 'Mesh' }],
          children: [{ name: 'Properties70', children: [] }],
        },
        {
          name: 'Model',
          props: [{ type: 'L', value: ID_ROOT_BONE }, { type: 'S', value: 'Spine_Root\x00\x01Model' }, { type: 'S', value: 'LimbNode' }],
          children: [{ name: 'Properties70', children: [p70('Lcl Translation', 'Lcl Translation', [0, 0, 0])] }],
        },
        {
          name: 'Model',
          props: [{ type: 'L', value: ID_TIP_BONE }, { type: 'S', value: 'Spine_Upper\x00\x01Model' }, { type: 'S', value: 'LimbNode' }],
          children: [{
            name: 'Properties70',
            children: [
              p70('Lcl Translation', 'Lcl Translation', [0, 100, 0]),
              p70('PreRotation', 'Vector3D', [0, 0, 0]),
            ],
          }],
        },
        {
          name: 'Material',
          props: [{ type: 'L', value: ID_MAT1 }, { type: 'S', value: 'MI_chr99_armor1\x00\x01Material' }, { type: 'S', value: '' }],
          children: [{ name: 'Properties70', children: [p70('DiffuseColor', 'Color', [1, 1, 1])] }],
        },
        {
          name: 'Material',
          props: [{ type: 'L', value: ID_MAT2 }, { type: 'S', value: 'Claws_Gold\x00\x01Material' }, { type: 'S', value: '' }],
          children: [{ name: 'Properties70', children: [p70('DiffuseColor', 'Color', [0.9, 0.7, 0.2])] }],
        },
        { name: 'Deformer', props: [{ type: 'L', value: ID_SKIN }, { type: 'S', value: 'DragonSkin\x00\x01Deformer' }, { type: 'S', value: 'Skin' }] },
        {
          name: 'Deformer',
          props: [{ type: 'L', value: ID_CLUSTER_A }, { type: 'S', value: 'ClusterA\x00\x01SubDeformer' }, { type: 'S', value: 'Cluster' }],
          children: [
            { name: 'Indexes', props: [{ type: 'i', value: [0, 1, 2, 3] }] },
            { name: 'Weights', props: [{ type: 'd', value: [1, 1, 0.5, 0.5] }] },
            { name: 'Transform', props: [{ type: 'd', value: ident16 }] },
            { name: 'TransformLink', props: [{ type: 'd', value: ident16 }] },
          ],
        },
        {
          name: 'Deformer',
          props: [{ type: 'L', value: ID_CLUSTER_B_DUP }, { type: 'S', value: 'ClusterDup\x00\x01SubDeformer' }, { type: 'S', value: 'Cluster' }],
          children: [
            { name: 'Indexes', props: [{ type: 'i', value: [2, 3] }] },
            { name: 'Weights', props: [{ type: 'd', value: [0.5, 0.5] }] },
            { name: 'Transform', props: [{ type: 'd', value: ident16 }] },
            { name: 'TransformLink', props: [{ type: 'd', value: ident16 }] },
          ],
        },
        {
          name: 'Deformer',
          props: [{ type: 'L', value: ID_CLUSTER_TIP }, { type: 'S', value: 'ClusterTip\x00\x01SubDeformer' }, { type: 'S', value: 'Cluster' }],
          children: [
            { name: 'Indexes', props: [{ type: 'i', value: [4, 5, 6, 7] }] },
            { name: 'Weights', props: [{ type: 'd', value: [1, 1, 1, 1] }] },
            { name: 'Transform', props: [{ type: 'd', value: ident16 }] },
            { name: 'TransformLink', props: [{ type: 'd', value: tipLink16 }] },
          ],
        },
        { name: 'Deformer', props: [{ type: 'L', value: ID_BS }, { type: 'S', value: 'FacialBS\x00\x01Deformer' }, { type: 'S', value: 'BlendShape' }] },
        {
          name: 'Deformer',
          props: [{ type: 'L', value: ID_BS_CH }, { type: 'S', value: 'RoarOpen\x00\x01SubDeformer' }, { type: 'S', value: 'BlendShapeChannel' }],
          children: [{ name: 'DeformPercent', props: [{ type: 'D', value: 50 }] }], // 50% -> 0.5 morphInfluence
        },
        { name: 'AnimationStack', props: [{ type: 'L', value: ID_STACK }, { type: 'S', value: 'Idle_Breathe\x00\x01AnimStack' }, { type: 'S', value: '' }] },
        { name: 'AnimationLayer', props: [{ type: 'L', value: ID_LAYER }, { type: 'S', value: 'BaseLayer\x00\x01AnimLayer' }, { type: 'S', value: '' }] },
        {
          name: 'AnimationCurveNode',
          props: [{ type: 'L', value: ID_CNODE }, { type: 'S', value: 'R\x00\x01AnimCurveNode' }, { type: 'S', value: '' }],
          children: [{ name: 'Properties70', children: [p70('d|X', 'Number', [0]), p70('d|Y', 'Number', [0]), p70('d|Z', 'Number', [0])] }],
        },
        {
          name: 'AnimationCurve',
          props: [{ type: 'L', value: ID_CURVE_X }, { type: 'S', value: '\x00\x01AnimCurve' }, { type: 'S', value: '' }],
          children: [
            { name: 'KeyTime', props: [{ type: 'l', value: [0n, KTIME / 2n, KTIME] }] },
            { name: 'KeyValueFloat', props: [{ type: 'f', value: [0, 30, 0] }] },
          ],
        },
        {
          name: 'AnimationCurve',
          props: [{ type: 'L', value: ID_CURVE_Y }, { type: 'S', value: '\x00\x01AnimCurve' }, { type: 'S', value: '' }],
          children: [
            { name: 'KeyTime', props: [{ type: 'l', value: [0n, KTIME] }] },
            { name: 'KeyValueFloat', props: [{ type: 'f', value: [0, 0] }] },
          ],
        },
        {
          name: 'AnimationCurve',
          props: [{ type: 'L', value: ID_CURVE_Z }, { type: 'S', value: '\x00\x01AnimCurve' }, { type: 'S', value: '' }],
          children: [
            { name: 'KeyTime', props: [{ type: 'l', value: [0n, KTIME] }] },
            { name: 'KeyValueFloat', props: [{ type: 'f', value: [0, 0] }] },
          ],
        },
      ],
    },
    {
      name: 'Connections',
      children: [
        { name: 'C', props: [{ type: 'S', value: 'OO' }, { type: 'L', value: ID_MESH }, { type: 'L', value: 0n }] },
        { name: 'C', props: [{ type: 'S', value: 'OO' }, { type: 'L', value: ID_ROOT_BONE }, { type: 'L', value: 0n }] },
        { name: 'C', props: [{ type: 'S', value: 'OO' }, { type: 'L', value: ID_TIP_BONE }, { type: 'L', value: ID_ROOT_BONE }] },
        { name: 'C', props: [{ type: 'S', value: 'OO' }, { type: 'L', value: ID_GEOM }, { type: 'L', value: ID_MESH }] },
        { name: 'C', props: [{ type: 'S', value: 'OO' }, { type: 'L', value: ID_MAT1 }, { type: 'L', value: ID_MESH }] },
        { name: 'C', props: [{ type: 'S', value: 'OO' }, { type: 'L', value: ID_MAT2 }, { type: 'L', value: ID_MESH }] },
        { name: 'C', props: [{ type: 'S', value: 'OO' }, { type: 'L', value: ID_SKIN }, { type: 'L', value: ID_GEOM }] },
        { name: 'C', props: [{ type: 'S', value: 'OO' }, { type: 'L', value: ID_CLUSTER_A }, { type: 'L', value: ID_SKIN }] },
        { name: 'C', props: [{ type: 'S', value: 'OO' }, { type: 'L', value: ID_CLUSTER_B_DUP }, { type: 'L', value: ID_SKIN }] },
        { name: 'C', props: [{ type: 'S', value: 'OO' }, { type: 'L', value: ID_CLUSTER_TIP }, { type: 'L', value: ID_SKIN }] },
        { name: 'C', props: [{ type: 'S', value: 'OO' }, { type: 'L', value: ID_ROOT_BONE }, { type: 'L', value: ID_CLUSTER_A }] },
        { name: 'C', props: [{ type: 'S', value: 'OO' }, { type: 'L', value: ID_ROOT_BONE }, { type: 'L', value: ID_CLUSTER_B_DUP }] },
        { name: 'C', props: [{ type: 'S', value: 'OO' }, { type: 'L', value: ID_TIP_BONE }, { type: 'L', value: ID_CLUSTER_TIP }] },
        { name: 'C', props: [{ type: 'S', value: 'OO' }, { type: 'L', value: ID_BS }, { type: 'L', value: ID_GEOM }] },
        { name: 'C', props: [{ type: 'S', value: 'OO' }, { type: 'L', value: ID_BS_CH }, { type: 'L', value: ID_BS }] },
        { name: 'C', props: [{ type: 'S', value: 'OO' }, { type: 'L', value: ID_SHAPE }, { type: 'L', value: ID_BS_CH }] },
        { name: 'C', props: [{ type: 'S', value: 'OO' }, { type: 'L', value: ID_LAYER }, { type: 'L', value: ID_STACK }] },
        { name: 'C', props: [{ type: 'S', value: 'OO' }, { type: 'L', value: ID_CNODE }, { type: 'L', value: ID_LAYER }] },
        { name: 'C', props: [{ type: 'S', value: 'OP' }, { type: 'L', value: ID_CNODE }, { type: 'L', value: ID_TIP_BONE }, { type: 'S', value: 'Lcl Rotation' }] },
        { name: 'C', props: [{ type: 'S', value: 'OP' }, { type: 'L', value: ID_CURVE_X }, { type: 'L', value: ID_CNODE }, { type: 'S', value: 'd|X' }] },
        { name: 'C', props: [{ type: 'S', value: 'OP' }, { type: 'L', value: ID_CURVE_Y }, { type: 'L', value: ID_CNODE }, { type: 'S', value: 'd|Y' }] },
        { name: 'C', props: [{ type: 'S', value: 'OP' }, { type: 'L', value: ID_CURVE_Z }, { type: 'L', value: ID_CNODE }, { type: 'S', value: 'd|Z' }] },
      ],
    },
  ]);

  const fbxPath = join(fbxDir, 'dragon.fbx');
  writeFileSync(fbxPath, fbxBytes);

  const sess = 'sess-fbx7700';
  const scene = toolValue(await service.execute(sess, 'model3d_scene', { action: 'new', title: 'Dragon Rig' }));
  const sceneId = String(scene.id);
  const imported = toolValue(await service.execute(sess, 'model3d_io', { id: sceneId, action: 'import', path: fbxPath }));
  assertEqual(imported.unit_scale, 0.01, 'centimetre FBX scaled to 0.01m');

  const doc = service.store.load(sceneId, sess);
  const skins = Object.values(doc.skins ?? {});
  assertEqual(skins.length, 1, 'one skin imported');
  assertEqual(JSON.stringify(skins[0]!.joints), JSON.stringify(['Spine_Root', 'Spine_Upper']), 'duplicate clusters collapsed onto unique bone palette');

  // Verify stem-matched PBR textures (Albedo + Normal + ORM) attached automatically!
  const armorMat = Object.values(doc.materials).find(m => m.name === 'MI_chr99_armor1');
  assert(Boolean(armorMat?.baseColorTexture), 'stem-matched _C TGA attached as baseColorTexture');
  assert(Boolean(armorMat?.normalTexture), 'stem-matched _N TGA attached as normalTexture');
  assert(Boolean(armorMat?.metallicRoughnessTexture), 'stem-matched _ORM TGA attached as metallicRoughnessTexture');
  assert(Boolean(armorMat?.occlusionTexture), 'stem-matched _ORM TGA attached as occlusionTexture');

  // Verify +Y up 200cm converted to +Z up 2.0m, UV V flipped, BlendShape & AnimationStack preserved
  const meshObj = doc.objects.find(o => o.name === 'DragonBody')!;
  const meshBlock = doc.meshes[meshObj.mesh!]!;
  assertEqual(meshBlock.groups?.length, 2, 'two material groups preserved');
  assertEqual(meshBlock.morphTargets?.length, 1, 'BlendShape target preserved');
  assertEqual(JSON.stringify(meshObj.morphInfluences), JSON.stringify([0.5]), 'DeformPercent 50% converted to 0.5');
  const maxZ = Math.max(...meshBlock.positions!.filter((_, i) => i % 3 === 2));
  assert(Math.abs(maxZ - 2.0) < 1e-5, `expected +2.0m height in Z-up, got ${maxZ}`);
  assert(Boolean(doc.clips?.Idle_Breathe), 'AnimationStack imported as clip');

  // Inspect rig (read-only: must NOT increment document version!)
  const versionBeforeInspect = doc.version;
  const inspected = toolValue(await service.execute(sess, 'model3d_rig', {
    id: sceneId,
    action: 'inspect',
    filter: 'upper',
  }));
  assertEqual(service.store.load(sceneId, sess).version, versionBeforeInspect, 'rig inspect is read-only');
  const skinsArr = inspected.skins as Array<{ matchedJoints: number; joints: Array<{ name: string; worldHead: number[] }> }>;
  assertEqual(skinsArr[0]!.matchedJoints, 1, 'filter narrowed to Spine_Upper');
  assert(Math.abs(skinsArr[0]!.joints[0]!.worldHead[2]! - 1.0) < 1e-5, 'Spine_Upper worldHead is at +1.0m Z');

  // World-space axis-angle posing: rotate root around Z by +90 deg, then bend Spine_Upper around world X by +90 deg!
  toolValue(await service.execute(sess, 'model3d_rig', {
    id: sceneId,
    action: 'pose',
    poses: [
      { name: 'Spine_Root', world_axis_angle: { axis: [0, 0, 1], angle_deg: 90 } },
      { name: 'Spine_Upper', world_axis_angle: { axis: [1, 0, 0], angle_deg: 90 } },
    ],
  }));

  // Reset to bind pose and verify Spine_Upper returns to upright identity orientation
  toolValue(await service.execute(sess, 'model3d_rig', {
    id: sceneId,
    action: 'pose',
    reset_to_bind: true,
  }));
  const afterReset = service.store.load(sceneId, sess);
  const resetUpper = afterReset.objects.find(o => o.name === 'Spine_Upper')!;
  assert(Math.abs((resetUpper.transform.rotationQuaternion?.[3] ?? 1) - 1) < 1e-5, 'reset_to_bind restored rest rotation');

  // Pose Spine_Upper around world X by -90 deg (bending upper 1m + 0.1m morph from +Z into +Y!)
  toolValue(await service.execute(sess, 'model3d_rig', {
    id: sceneId,
    action: 'pose',
    poses: [{ name: 'Spine_Upper', world_axis_angle: { axis: [1, 0, 0], angle_deg: -90 } }],
  }));

  // Export posed rigged asset to GLB and verify round-trip
  const glbOut = join(fbxDir, 'dragon-posed.glb');
  await exportDocumentGlb(glbOut, service.store.load(sceneId, sess));
  const reimported = await importGltf(glbOut);
  assertEqual(Object.keys(reimported.scene!.skins ?? {}).length, 1, 'GLB round-trip preserved skin');
  assertEqual(Object.keys(reimported.scene!.clips ?? {}).length, 1, 'GLB round-trip preserved animation clip');

  // Bake pose with split_by_material + remove_unused_rig, then sculpt directly on baked geometry!
  const baked = toolValue(await service.execute(sess, 'model3d_rig', {
    id: sceneId,
    action: 'bake_pose',
    split_by_material: true,
    remove_unused_rig: true,
  }));
  const splitObjects = baked.splitObjects as string[];
  assertEqual(splitObjects.length, 1, 'two-material mesh split into DragonBody + second part');
  const bakedDoc = service.store.load(sceneId, sess);
  assertEqual(Object.keys(bakedDoc.skins ?? {}).length, 0, 'unused skin removed after static bake');
  const upperPart = bakedDoc.objects.find(o => o.name === splitObjects[0]!)!;
  const upperPositions = bakedDoc.meshes[upperPart.mesh!]!.positions!;
  const maxY = Math.max(...upperPositions.filter((_, i) => i % 3 === 1));
  // Original top was Z=2.0m + 0.5*0.2m morph = 2.1m (1.1m above Spine_Upper at Z=1.0m); -90 deg around world X maps +Z offset into +Y = +1.1m!
  assert(Math.abs(maxY - 1.1) < 1e-4, `expected baked morph+pose Y=1.1m, got ${maxY}`);

  // Immediately sculpt the baked static part with model3d_sculpt!
  const sculpted = toolValue(await service.execute(sess, 'model3d_sculpt', {
    id: sceneId,
    name: upperPart.name,
    strokes: [{ brush: 'inflate', point: [0, 1.1, 1.0], radius: 0.8, strength: 0.25 }],
  }));
  assert(Number(sculpted.affectedVertices) > 0, 'baked mesh is immediately sculptable');

  service.releaseSession(sess);
});

h.test('ASCII FBX and Binary 7300 (32-bit) import cleanly, bake_pose keep_rig updates inverseBindMatrices, and path traversal is refused', async () => {
  const asciiDir = mkdtempSync(join(root, 'fbx-ascii-'));
  // 1. ASCII FBX with PreRotation + quad polygon + unsafe ../ texture path (must be ignored safely, never read outside asset dir)
  const asciiFbx = `; FBX 7.4.0 project file
FBXHeaderExtension:  {
\tFBXVersion: 7400
}
GlobalSettings:  {
\tProperties70:  {
\t\tP: "UpAxis", "int", "Integer", "",1
\t\tP: "UpAxisSign", "int", "Integer", "",1
\t\tP: "FrontAxis", "int", "Integer", "",2
\t\tP: "FrontAxisSign", "int", "Integer", "",1
\t\tP: "CoordAxis", "int", "Integer", "",0
\t\tP: "CoordAxisSign", "int", "Integer", "",1
\t\tP: "UnitScaleFactor", "double", "Number", "",100
\t}
}
Objects:  {
\tGeometry: 100, "Geometry::QuadGeo", "Mesh" {
\t\tVertices: *12 {
\t\t\ta: 0,0,0,1,0,0,1,2,0,0,2,0
\t\t}
\t\tPolygonVertexIndex: *4 {
\t\t\ta: 0,1,2,-4
\t\t}
\t}
\tModel: 200, "Model::Blade", "Mesh" {
\t\tProperties70:  {
\t\t\tP: "PreRotation", "Vector3D", "Vector", "",0,0,0
\t\t}
\t}
\tModel: 300, "Model::RootBone", "LimbNode" {
\t\tProperties70:  {
\t\t\tP: "Lcl Translation", "Lcl Translation", "", "A",0,0,0
\t\t}
\t}
\tMaterial: 400, "Material::Steel", "" {
\t\tProperties70:  {
\t\t\tP: "DiffuseColor", "Color", "", "A",0.7,0.75,0.8
\t\t}
\t}
\tTexture: 500, "Texture::EscapeAttempt", "" {
\t\tRelativeFilename: "../outside-secret.png"
\t}
\tDeformer: 600, "Deformer::Skin", "Skin" {
\t}
\tDeformer: 601, "SubDeformer::RootCluster", "Cluster" {
\t\tIndexes: *4 {
\t\t\ta: 0,1,2,3
\t\t}
\t\tWeights: *4 {
\t\t\ta: 1,1,1,1
\t\t}
\t\tTransform: *16 {
\t\t\ta: 1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1
\t\t}
\t\tTransformLink: *16 {
\t\t\ta: 1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1
\t\t}
\t}
}
Connections:  {
\tC: "OO",200,0
\tC: "OO",300,0
\tC: "OO",100,200
\tC: "OO",400,200
\tC: "OP",500,400, "DiffuseColor"
\tC: "OO",600,100
\tC: "OO",601,600
\tC: "OO",300,601
}
`;
  writeFileSync(join(root, 'outside-secret.png'), Buffer.from(createTexture('secret', 2, 2, [1, 0, 0, 1]).dataBase64, 'base64'));
  const asciiPath = join(asciiDir, 'blade.fbx');
  writeFileSync(asciiPath, asciiFbx, 'utf8');

  const sess = 'sess-ascii';
  const scene = toolValue(await service.execute(sess, 'model3d_scene', { action: 'new', title: 'ASCII Blade' }));
  const asciiSceneId = String(scene.id);
  toolValue(await service.execute(sess, 'model3d_io', { id: asciiSceneId, action: 'import', path: asciiPath }));
  const doc = service.store.load(asciiSceneId, sess);
  assertEqual(Object.keys(doc.textures ?? {}).length, 0, 'escaping ../ relative texture was refused');

  // Pose RootBone with world_delta_location (+2m X) and bake with keep_rig=true
  toolValue(await service.execute(sess, 'model3d_rig', {
    id: asciiSceneId,
    action: 'pose',
    poses: [{ name: 'RootBone', world_delta_location: [2, 0, 0] }],
  }));
  toolValue(await service.execute(sess, 'model3d_rig', {
    id: asciiSceneId,
    action: 'bake_pose',
    keep_rig: true,
  }));
  const reboundDoc = service.store.load(asciiSceneId, sess);
  const bladeObj = reboundDoc.objects.find(o => o.name === 'Blade')!;
  assert(Boolean(bladeObj.skin), 'keep_rig retained skin binding');
  const bladeMesh = reboundDoc.meshes[bladeObj.mesh!]!;
  const minX = Math.min(...bladeMesh.positions!.filter((_, i) => i % 3 === 0));
  assert(Math.abs(minX - 2) < 1e-5, `expected baked rest X=2.0m, got ${minX}`);
  // New IBM must reflect RootBone at X=+2 (so IBM translation X = -2)
  const ibm = reboundDoc.skins![bladeObj.skin!]!.inverseBindMatrices;
  assert(Math.abs(ibm[12]! - (-2)) < 1e-5, `expected updated IBM tx=-2, got ${ibm[12]}`);

  // 2. Binary FBX 7300 (32-bit header) smoke check
  const bin7300Path = join(asciiDir, 'tri7300.fbx');
  writeFileSync(bin7300Path, buildBinaryFbx(7300, [
    {
      name: 'Objects',
      children: [
        {
          name: 'Geometry',
          props: [{ type: 'L', value: 10n }, { type: 'S', value: 'Tri\x00\x01Geometry' }, { type: 'S', value: 'Mesh' }],
          children: [
            { name: 'Vertices', props: [{ type: 'd', value: [0, 0, 0, 1, 0, 0, 0, 1, 0] }] },
            { name: 'PolygonVertexIndex', props: [{ type: 'i', value: [0, 1, ~2] }] },
          ],
        },
        { name: 'Model', props: [{ type: 'L', value: 11n }, { type: 'S', value: 'Tri7300\x00\x01Model' }, { type: 'S', value: 'Mesh' }] },
      ],
    },
    {
      name: 'Connections',
      children: [
        { name: 'C', props: [{ type: 'S', value: 'OO' }, { type: 'L', value: 11n }, { type: 'L', value: 0n }] },
        { name: 'C', props: [{ type: 'S', value: 'OO' }, { type: 'L', value: 10n }, { type: 'L', value: 11n }] },
      ],
    },
  ]));
  const imported7300 = await importFbx(bin7300Path);
  assertEqual(imported7300.scene!.objects.length, 1, '32-bit FBX 7300 imported');

  service.releaseSession(sess);
});

void h.finish(join(__dirname, 'model3d-fbx-result.json'), 'model3d-fbx').then(async code => {
  await service.shutdown();
  rmSync(root, { recursive: true, force: true });
  process.exit(code);
});
