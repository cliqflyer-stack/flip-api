import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import sharp from 'sharp';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const uploadDir = path.resolve(__dirname, '../../uploads');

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
 * Resolves a local or URL image into a readable local file path or buffer.
 */
function resolveLocalPath(imagePathOrUrl: string): string | null {
  // If it's a relative /uploads/... path
  if (imagePathOrUrl.startsWith('/uploads/')) {
    const rel = imagePathOrUrl.replace('/uploads/', '');
    const full = path.join(uploadDir, rel);
    if (fs.existsSync(full)) return full;
  }

  // If it's a direct filename inside uploads/flyers or uploads/products
  const directPath = path.join(uploadDir, imagePathOrUrl);
  if (fs.existsSync(directPath)) return directPath;

  const inFlyers = path.join(uploadDir, 'flyers', path.basename(imagePathOrUrl));
  if (fs.existsSync(inFlyers)) return inFlyers;

  const inProducts = path.join(uploadDir, 'products', path.basename(imagePathOrUrl));
  if (fs.existsSync(inProducts)) return inProducts;

  return null;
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
  const productsDir = path.join(uploadDir, 'products');
  if (!fs.existsSync(productsDir)) {
    fs.mkdirSync(productsDir, { recursive: true });
  }

  let input: Buffer | string;
  const localFile = resolveLocalPath(imagePathOrUrl);

  if (localFile) {
    input = localFile;
  } else if (imagePathOrUrl.startsWith('http://') || imagePathOrUrl.startsWith('https://')) {
    const res = await fetch(imagePathOrUrl);
    if (!res.ok) {
      throw new Error(`Failed to fetch image from URL: ${res.statusText}`);
    }
    const arrayBuf = await res.arrayBuffer();
    input = Buffer.from(arrayBuf);
  } else {
    throw new Error(`Cannot resolve image location for: ${imagePathOrUrl}`);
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
  const targetPath = path.join(productsDir, filename);

  await image
    .extract({ left, top, width, height })
    .jpeg({ quality: 90 })
    .toFile(targetPath);

  return {
    url: `/uploads/products/${filename}`,
    filename,
    pixelWidth: width,
    pixelHeight: height,
  };
}
