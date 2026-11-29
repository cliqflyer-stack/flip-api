import sharp from 'sharp';
import { loadUploadedImage, MAX_INPUT_PIXELS } from './extraction/image.js';
import { saveFile } from './storage.js';

export interface CropRect {
  x: number; // 0..1 normalized
  y: number; // 0..1 normalized
  width: number; // 0..1 normalized
  height: number; // 0..1 normalized
}

export interface CropResult {
  url: string;
  filename: string;
  pixelWidth: number;
  pixelHeight: number;
}

/** Crops a region (0..1 coordinates) out of an image and saves it under /uploads/products/. */
export async function cropImage(input: Buffer, rect: CropRect, filename: string): Promise<CropResult> {
  // Coordinates refer to the upright image, as the browser shows it.
  const { autoOrient } = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
  const { width: imgW, height: imgH } = autoOrient;

  const left = Math.max(0, Math.min(imgW - 10, Math.round(rect.x * imgW)));
  const top = Math.max(0, Math.min(imgH - 10, Math.round(rect.y * imgH)));
  const width = Math.max(1, Math.min(imgW - left, Math.max(10, Math.round(rect.width * imgW))));
  const height = Math.max(1, Math.min(imgH - top, Math.max(10, Math.round(rect.height * imgH))));

  const output = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS })
    .autoOrient()
    .extract({ left, top, width, height })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 90 })
    .toBuffer();
  const url = await saveFile(`products/${filename}`, output);

  return { url, filename, pixelWidth: width, pixelHeight: height };
}

export async function cropFlyerArea(imageRef: string, rect: CropRect, outputPrefix = 'crop'): Promise<CropResult> {
  const filename = `${outputPrefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.jpg`;
  return cropImage(await loadUploadedImage(imageRef), rect, filename);
}
