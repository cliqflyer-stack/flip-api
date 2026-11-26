import sharp from 'sharp';
import { readUpload, saveFile } from './storage.js';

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

/**
 * Crops a sub-region from a flyer image given 0..1 normalized coordinates,
 * and saves the cropped product snippet to /uploads/products/crop_...
 */
export async function cropFlyerArea(
  imagePathOrUrl: string,
  rect: CropRect,
  outputPrefix = 'crop'
): Promise<CropResult> {
  let input: Buffer;
  if (imagePathOrUrl.startsWith('http://') || imagePathOrUrl.startsWith('https://')) {
    const res = await fetch(imagePathOrUrl);
    if (!res.ok) {
      throw new Error(`Failed to fetch image from URL: ${res.statusText}`);
    }
    input = Buffer.from(await res.arrayBuffer());
  } else {
    const stored = await readUpload(imagePathOrUrl);
    if (!stored) {
      throw new Error(`Cannot resolve image location for: ${imagePathOrUrl}`);
    }
    input = stored;
  }

  const image = sharp(input);
  const metadata = await image.metadata();

  const imgW = metadata.width || 1000;
  const imgH = metadata.height || 1000;

  // Convert 0..1 normalized coords to integer pixel bounds with clamping
  const left = Math.max(0, Math.min(imgW - 10, Math.round(rect.x * imgW)));
  const top = Math.max(0, Math.min(imgH - 10, Math.round(rect.y * imgH)));
  const width = Math.max(10, Math.min(imgW - left, Math.round(rect.width * imgW)));
  const height = Math.max(10, Math.min(imgH - top, Math.round(rect.height * imgH)));

  const filename = `${outputPrefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.jpg`;
  const output = await image
    .extract({ left, top, width, height })
    .jpeg({ quality: 90 })
    .toBuffer();
  const url = await saveFile(`products/${filename}`, output);

  return {
    url,
    filename,
    pixelWidth: width,
    pixelHeight: height,
  };
}
