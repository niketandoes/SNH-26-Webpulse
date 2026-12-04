import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import type { MediaTier } from '@webpulse/shared';
import { ASSET_FAMILIES, type AssetFamilyMeta } from '../db/seedData.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ASSETS_DIR = path.resolve(__dirname, '../../assets');

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function clampByte(n: number): number {
  return n < 0 ? 0 : n > 255 ? 255 : n | 0;
}

function encodeRgbPng(
  width: number,
  height: number,
  rgbPixels: Uint8Array,
  compressionLevel: number,
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolor RGB
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filter
  ihdr[12] = 0; // no interlace

  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowOut = y * (stride + 1);
    raw[rowOut] = 0; // filter type 0 (None)
    const rowIn = y * stride;
    raw.set(rgbPixels.subarray(rowIn, rowIn + stride), rowOut + 1);
  }

  const compressed = zlib.deflateSync(raw, { level: compressionLevel });
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Generates a realistic field-inspection thermal/radar site visual at the requested
 * resolution and sensor-detail grain level so PNG byte sizes authentically mirror
 * high (~900KB-1.1MB), medium (~160-230KB), and thumbnail (~15-26KB) tiers.
 */
function renderFieldSitePixels(
  meta: AssetFamilyMeta,
  assetIndex: number,
  width: number,
  height: number,
  grainAmplitude: number,
): Uint8Array {
  const pixels = new Uint8Array(width * height * 3);
  const [br, bg, bb] = meta.rgbBase;
  const [ar, ag, ab] = meta.rgbAccent;

  const hotspotX = 0.28 + ((assetIndex * 19) % 45) / 100;
  const hotspotY = 0.28 + ((assetIndex * 29) % 44) / 100;
  const secondaryX = 0.72 - ((assetIndex * 11) % 30) / 100;
  const secondaryY = 0.68 - ((assetIndex * 17) % 28) / 100;

  // Deterministic fast LCG for high-frequency sensor grain on high/medium tiers
  let rng = (assetIndex + 1) * 1664525 + width * 31 + height * 17;

  for (let y = 0; y < height; y += 1) {
    const ny = y / height;
    const isGridY = y % Math.max(8, Math.floor(height / 10)) === 0;
    for (let x = 0; x < width; x += 1) {
      const nx = x / width;
      const isGridX = x % Math.max(8, Math.floor(width / 16)) === 0;

      const dx1 = nx - hotspotX;
      const dy1 = ny - hotspotY;
      const d1 = Math.sqrt(dx1 * dx1 + dy1 * dy1);

      const dx2 = nx - secondaryX;
      const dy2 = ny - secondaryY;
      const d2 = Math.sqrt(dx2 * dx2 + dy2 * dy2);

      const heat1 = Math.exp(-d1 * d1 * 18);
      const heat2 = Math.exp(-d2 * d2 * 26) * 0.65;
      const contour = Math.abs(Math.sin((d1 * 28 + assetIndex) * Math.PI)) < 0.06 ? 0.25 : 0;
      const mix = Math.min(1, heat1 + heat2 + contour);

      const vignette = 0.75 + 0.25 * Math.cos((nx - 0.5) * Math.PI) * Math.cos((ny - 0.5) * Math.PI);
      const gridBoost = isGridX || isGridY ? 26 : 0;

      rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
      const grain =
        grainAmplitude > 0 ? (((rng >>> 24) / 255) * 2 - 1) * grainAmplitude : 0;

      const r = clampByte((br + (ar - br) * mix) * vignette + gridBoost + grain);
      const g = clampByte((bg + (ag - bg) * mix) * vignette + gridBoost + grain * 0.9);
      const b = clampByte((bb + (ab - bb) * mix) * vignette + gridBoost + grain * 0.8);

      const idx = (y * width + x) * 3;
      pixels[idx] = r;
      pixels[idx + 1] = g;
      pixels[idx + 2] = b;
    }
  }

  return pixels;
}

export interface GeneratedAssetReport {
  assetId: string;
  sizes: Record<MediaTier, number>;
  highToThumbRatio: number;
}

export interface TextOnlyAssetPayload {
  assetId: string;
  sector: string;
  caption: string;
  dominantColor: string;
  accentColor: string;
  altText: string;
  tiersAvailable: MediaTier[];
}

export function getAssetFilePath(
  assetsDir: string,
  assetId: string,
  tier: MediaTier,
): string {
  const ext = tier === 'text-only' ? 'json' : 'png';
  return path.join(assetsDir, assetId, `${tier}.${ext}`);
}

export function assetsAlreadyGenerated(assetsDir: string = DEFAULT_ASSETS_DIR): boolean {
  for (const meta of ASSET_FAMILIES) {
    for (const tier of ['high', 'medium', 'thumbnail', 'text-only'] as const) {
      if (!fs.existsSync(getAssetFilePath(assetsDir, meta.assetId, tier))) {
        return false;
      }
    }
  }
  return true;
}

export function generateTieredAssets(
  assetsDir: string = DEFAULT_ASSETS_DIR,
  force = false,
): GeneratedAssetReport[] {
  fs.mkdirSync(assetsDir, { recursive: true });
  const reports: GeneratedAssetReport[] = [];

  for (let i = 0; i < ASSET_FAMILIES.length; i += 1) {
    const meta = ASSET_FAMILIES[i]!;
    const assetFolder = path.join(assetsDir, meta.assetId);
    fs.mkdirSync(assetFolder, { recursive: true });

    const highPath = getAssetFilePath(assetsDir, meta.assetId, 'high');
    const medPath = getAssetFilePath(assetsDir, meta.assetId, 'medium');
    const thumbPath = getAssetFilePath(assetsDir, meta.assetId, 'thumbnail');
    const textPath = getAssetFilePath(assetsDir, meta.assetId, 'text-only');

    if (force || !fs.existsSync(highPath)) {
      const px = renderFieldSitePixels(meta, i, 768, 480, 18);
      fs.writeFileSync(highPath, encodeRgbPng(768, 480, px, 1));
    }

    if (force || !fs.existsSync(medPath)) {
      const px = renderFieldSitePixels(meta, i, 360, 225, 11);
      fs.writeFileSync(medPath, encodeRgbPng(360, 225, px, 3));
    }

    if (force || !fs.existsSync(thumbPath)) {
      const px = renderFieldSitePixels(meta, i, 144, 90, 2);
      fs.writeFileSync(thumbPath, encodeRgbPng(144, 90, px, 6));
    }

    if (force || !fs.existsSync(textPath)) {
      const payload: TextOnlyAssetPayload = {
        assetId: meta.assetId,
        sector: meta.sector,
        caption: meta.caption,
        dominantColor: meta.dominantColor,
        accentColor: meta.accentColor,
        altText: `${meta.caption} (${meta.sector}) - offline/low-bandwidth text placeholder`,
        tiersAvailable: ['high', 'medium', 'thumbnail', 'text-only'],
      };
      fs.writeFileSync(textPath, JSON.stringify(payload, null, 2), 'utf8');
    }

    const sizes: Record<MediaTier, number> = {
      high: fs.statSync(highPath).size,
      medium: fs.statSync(medPath).size,
      thumbnail: fs.statSync(thumbPath).size,
      'text-only': fs.statSync(textPath).size,
    };

    reports.push({
      assetId: meta.assetId,
      sizes,
      highToThumbRatio: Number((sizes.high / Math.max(1, sizes.thumbnail)).toFixed(1)),
    });
  }

  return reports;
}
