import sharp from 'sharp';
import { MAX_INPUT_PIXELS } from './extraction/image.js';

/**
 * Upload content checks. The file type comes from the bytes, never from the client's name
 * or MIME header. SVG is rasterized to PNG so active content is never stored or served.
 */

export class UploadRejectedError extends Error {
  constructor(
    message: string,
    readonly status: 415 | 422,
  ) {
    super(message);
    this.name = 'UploadRejectedError';
  }
}

const RASTER_EXTENSIONS: Record<string, string> = {
  jpeg: '.jpg',
  png: '.png',
  webp: '.webp',
  gif: '.gif',
};

/** Rasterized SVG width: wide enough for OCR, small enough to stay well under the pixel limit. */
const SVG_MIN_WIDTH = 1080;
const SVG_MAX_WIDTH = 2160;

export interface NormalizedUpload {
  body: Buffer;
  ext: string;
}

const isPdf = (input: Buffer) => input.subarray(0, 5).toString('latin1') === '%PDF-';

export async function normalizeUpload(input: Buffer): Promise<NormalizedUpload> {
  if (isPdf(input)) {
    throw new UploadRejectedError('PDF files must be converted to an image before upload', 415);
  }

  let format: string | undefined;
  let width: number | undefined;
  try {
    ({ format, width } = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS }).metadata());
  } catch {
    throw new UploadRejectedError('Unsupported file type. Upload a JPEG, PNG, WebP, GIF or SVG image', 415);
  }

  if (format && RASTER_EXTENSIONS[format]) {
    return { body: input, ext: RASTER_EXTENSIONS[format] };
  }
  if (format !== 'svg') {
    throw new UploadRejectedError('Unsupported file type. Upload a JPEG, PNG, WebP, GIF or SVG image', 415);
  }

  // sharp renders SVG at 72 dpi; scale the density so the output lands in a useful width range.
  const baseWidth = width && width > 0 ? width : SVG_MIN_WIDTH;
  const targetWidth = Math.min(Math.max(baseWidth, SVG_MIN_WIDTH), SVG_MAX_WIDTH);
  const density = Math.max(1, Math.min(2400, (72 * targetWidth) / baseWidth));
  try {
    const body = await sharp(input, { density, limitInputPixels: MAX_INPUT_PIXELS })
      .resize({ width: SVG_MAX_WIDTH, withoutEnlargement: true })
      .png({ compressionLevel: 6 })
      .toBuffer();
    return { body, ext: '.png' };
  } catch {
    throw new UploadRejectedError('The SVG could not be rendered or is too large', 422);
  }
}
