import sharp from 'sharp';
import { readUpload } from '../storage.js';
import { ExtractionError } from './errors.js';

/** Decoded-size guard against decompression bombs. */
export const MAX_INPUT_PIXELS = 80_000_000;
const MAX_WIDTH = 4000;
const MAX_TILE_BYTES = 5 * 1024 * 1024;
/** Taller than this (height / width) is scanned in overlapping tiles. */
const LONG_FLYER_RATIO = 1.8;
const TILE_RATIO = 1.5;
const TILE_OVERLAP = 0.15;
export const MAX_TILES = 20;

export interface Tile {
  top: number;
  height: number;
}

export function planTiles(width: number, height: number): Tile[] {
  if (height / width <= LONG_FLYER_RATIO) return [{ top: 0, height }];
  const tileHeight = Math.round(width * TILE_RATIO);
  const step = Math.round(tileHeight * (1 - TILE_OVERLAP));
  const tiles: Tile[] = [];
  for (let top = 0; ; top += step) {
    const h = Math.min(tileHeight, height - top);
    tiles.push({ top, height: h });
    if (top + h >= height) return tiles;
  }
}

/** A tile for the AI reader, with the band of rows whose products it is responsible for. */
export interface AiTile extends Tile {
  ownTop: number;
  ownBottom: number;
}

// The AI reader misses small products in tall slices, and drops products cut by a slice edge.
// Near-square slices that overlap by 40% show every product up to 0.4 x the flyer width tall
// whole in at least one slice.
const AI_TILE_RATIO = 1;
const AI_TILE_OVERLAP = 0.4;
/** Long flyers fall back to taller slices so one reading stays within this many calls. */
export const MAX_AI_TILES = 24;

/**
 * Overlapping slices for the AI reader. Each owns the rows from the middle of its overlap with
 * the slice above to the middle of its overlap with the slice below, so every product is kept
 * from exactly one slice.
 */
export function planAiTiles(width: number, height: number): AiTile[] {
  let ratio = AI_TILE_RATIO;
  let tiles: Tile[];
  for (;;) {
    const tileHeight = Math.round(width * ratio);
    if (height <= tileHeight * 1.15) {
      tiles = [{ top: 0, height }];
      break;
    }
    const count = Math.ceil((height - tileHeight) / (tileHeight * (1 - AI_TILE_OVERLAP))) + 1;
    if (count > MAX_AI_TILES) {
      ratio *= 1.25;
      continue;
    }
    // Spread the slices evenly so the last one is not a thin sliver.
    const step = (height - tileHeight) / (count - 1);
    tiles = Array.from({ length: count }, (_, i) => ({ top: Math.round(i * step), height: tileHeight }));
    break;
  }
  return tiles.map((tile, i) => {
    const prev = tiles[i - 1];
    const next = tiles[i + 1];
    return {
      ...tile,
      ownTop: prev ? (tile.top + prev.top + prev.height) / 2 : 0,
      ownBottom: next ? (next.top + tile.top + tile.height) / 2 : height,
    };
  });
}

/**
 * Turns a stored image reference into an upload path. Only our own uploads are readable:
 * an absolute URL is reduced to its path and the host is never contacted.
 */
export function toUploadRef(ref: string): string | null {
  let value = ref.trim();
  if (/^https?:\/\//i.test(value)) {
    try {
      value = new URL(value).pathname;
    } catch {
      return null;
    }
    if (!value.startsWith('/uploads/')) return null;
  }
  // Rejects data:, file: and other schemes.
  return !value || /^[a-z][a-z0-9+.-]*:/i.test(value) ? null : value;
}

export async function loadUploadedImage(ref: string): Promise<Buffer> {
  const uploadRef = toUploadRef(ref);
  const buffer = uploadRef ? await readUpload(uploadRef) : null;
  if (!buffer) {
    throw new ExtractionError('FLYER_IMAGE_NOT_FOUND', 'The flyer image is not in the upload store', {
      status: 422,
    });
  }
  return buffer;
}

export interface PreparedImage {
  /** Upright (EXIF applied) image, so coordinates match what a browser displays. */
  data: Buffer;
  width: number;
  height: number;
  tiles: Tile[];
}

export async function prepareImage(input: Buffer): Promise<PreparedImage> {
  let result;
  try {
    result = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS })
      .rotate()
      .resize({ width: MAX_WIDTH, withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .png({ compressionLevel: 3 })
      .toBuffer({ resolveWithObject: true });
  } catch {
    throw new ExtractionError('INVALID_IMAGE', 'The flyer file is not a readable image or is too large', {
      status: 422,
    });
  }
  const { width, height } = result.info;
  const tiles = planTiles(width, height);
  if (tiles.length > MAX_TILES) {
    throw new ExtractionError('FLYER_TOO_LONG', `The flyer needs more than ${MAX_TILES} scans; split it`, {
      status: 422,
    });
  }
  return { data: result.data, width, height, tiles };
}

/** JPEG bytes of one tile, kept within the OCR upload limit. */
export async function renderTile(image: PreparedImage, tile: Tile): Promise<Buffer> {
  for (const quality of [92, 80, 65]) {
    const out = await sharp(image.data, { limitInputPixels: MAX_INPUT_PIXELS })
      .extract({ left: 0, top: tile.top, width: image.width, height: tile.height })
      .jpeg({ quality })
      .toBuffer();
    if (out.length <= MAX_TILE_BYTES) return out;
  }
  throw new ExtractionError('INVALID_IMAGE', 'The flyer image is too detailed to scan', { status: 422 });
}
