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
