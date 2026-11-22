import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import sharp from 'sharp';
import { createWorker, type Worker as TesseractWorker } from 'tesseract.js';
import { cropFlyerArea, CropRect } from './image-crop.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const uploadDir = path.resolve(__dirname, '../../uploads');

export interface DetectedItem {
  tempId: string;
  name: string;
  brand: string;
  description: string;
  regularPrice: number;
  offerPrice: number;
  unit: string;
  badgeText: string;
  category: string;
  box: CropRect;
  confidence: number;
  croppedImageUrl?: string;
  matchedProductId?: string | null;
  isNew?: boolean;
}

export interface DetectionOptions {
  imagePathOrUrl: string;
  merchantId?: string;
  useAi?: boolean;
  apiKey?: string; // Optional Gemini or OpenAI key
  cropThumbnails?: boolean;
}

/**
 * Resolves local file buffer from path or URL.
 */
async function getImageBuffer(imagePathOrUrl: string): Promise<{ buffer: Buffer; mimeType: string }> {
  let fileBuffer: Buffer;
  let mimeType = 'image/jpeg';

  if (imagePathOrUrl.startsWith('http://') || imagePathOrUrl.startsWith('https://')) {
    const res = await fetch(imagePathOrUrl);
    if (!res.ok) throw new Error(`Failed to fetch image: ${res.statusText}`);
    const arrayBuf = await res.arrayBuffer();
    fileBuffer = Buffer.from(arrayBuf);
    mimeType = res.headers.get('content-type') || 'image/jpeg';
  } else {
    let resolved = imagePathOrUrl;
    if (imagePathOrUrl.startsWith('/uploads/')) {
      resolved = path.join(uploadDir, imagePathOrUrl.replace('/uploads/', ''));
    } else if (!fs.existsSync(resolved)) {
      const p1 = path.join(uploadDir, 'flyers', path.basename(imagePathOrUrl));
      if (fs.existsSync(p1)) resolved = p1;
      else {
        const p2 = path.join(uploadDir, path.basename(imagePathOrUrl));
        if (fs.existsSync(p2)) resolved = p2;
      }
    }
    if (!fs.existsSync(resolved)) {
      throw new Error(`Flyer image file not found: ${imagePathOrUrl}`);
    }
    fileBuffer = fs.readFileSync(resolved);
    const ext = path.extname(resolved).toLowerCase();
    if (ext === '.png') mimeType = 'image/png';
    else if (ext === '.webp') mimeType = 'image/webp';
  }

  return { buffer: fileBuffer, mimeType };
}

/**
 * High-Accuracy AI Vision detection using Google Gemini API.
 */
async function detectWithGeminiVision(
  imageBuffer: Buffer,
  mimeType: string,
  apiKey: string
): Promise<DetectedItem[]> {
  const base64Data = imageBuffer.toString('base64');

  const prompt = `Analyze this retail promotional flyer / circular image in detail.
Identify every distinct product deal/offer featured on this flyer.
For each product deal:
1. Detect its exact bounding box enclosing the product image, title, and price. Normalize coordinates as values between 0.0 and 1.0:
   - x (left ratio 0.0 to 1.0)
   - y (top ratio 0.0 to 1.0)
   - width (width ratio 0.0 to 1.0)
   - height (height ratio 0.0 to 1.0)
2. Extract the product name/title (e.g., "Coca-Cola 12 Pack", "Honeycrisp Apples").
3. Extract the brand if visible (e.g., "Coca-Cola", "Lay's", "Oreo", "Tide").
4. Extract the offer / promotional price as a number (e.g., 5.99).
5. Extract the regular / original price if shown as a number (e.g., 8.99). If not shown, default to offer price * 1.25.
6. Extract unit (e.g., "each", "lb", "12 pk", "200g", "box").
7. Extract promotional badge text if any (e.g., "SAVE $3", "2 FOR $5", "HOT DEAL", "NEW", "50% OFF").
8. Guess the general category (e.g., "Beverages", "Snacks", "Produce", "Household", "Health & Beauty", "Dairy").

Return ONLY valid JSON with this exact structure:
{
  "deals": [
    {
      "name": "Coca-Cola 12 Pack",
      "brand": "Coca-Cola",
      "description": "12 cans of 355ml",
      "offerPrice": 5.99,
      "regularPrice": 8.99,
      "unit": "12 pk",
      "badgeText": "SAVE $3.00",
      "category": "Beverages",
      "box": { "x": 0.05, "y": 0.12, "width": 0.28, "height": 0.24 },
      "confidence": 0.95
    }
  ]
}`;

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${apiKey}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { text: prompt },
              {
                inlineData: {
                  mimeType,
                  data: base64Data,
                },
              },
            ],
          },
        ],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: 'application/json',
        },
      }),
    }
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Gemini Vision API error (${response.status}): ${errorText}`);
  }

  const json: any = await response.json();
  const rawText = json.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawText) return [];

  const parsed = JSON.parse(rawText);
  const deals = Array.isArray(parsed.deals) ? parsed.deals : [];

  return deals.map((d: any, index: number) => ({
    tempId: `det_${Date.now().toString(36)}_${index}`,
    name: String(d.name || `Product Deal #${index + 1}`),
    brand: String(d.brand || ''),
    description: String(d.description || ''),
    offerPrice: Number(d.offerPrice || 0),
    regularPrice: Number(d.regularPrice || (d.offerPrice ? d.offerPrice * 1.25 : 0)),
    unit: String(d.unit || 'each'),
    badgeText: String(d.badgeText || (d.offerPrice && d.regularPrice && d.regularPrice > d.offerPrice ? `SAVE $${(d.regularPrice - d.offerPrice).toFixed(2)}` : '')),
    category: String(d.category || 'General'),
    box: {
      x: Math.max(0, Math.min(0.95, Number(d.box?.x || 0))),
      y: Math.max(0, Math.min(0.95, Number(d.box?.y || 0))),
      width: Math.max(0.05, Math.min(0.95, Number(d.box?.width || 0.25))),
      height: Math.max(0.05, Math.min(0.95, Number(d.box?.height || 0.2))),
    },
    confidence: Number(d.confidence || 0.9),
  }));
}

/**
 * Built-in Standalone OCR Engine using Tesseract.js with spatial text/price clustering.
 * Runs completely locally without requiring any external paid API keys.
 */
async function detectWithLocalOcr(imageBuffer: Buffer, worker: TesseractWorker): Promise<DetectedItem[]> {
  const metadata = await sharp(imageBuffer).metadata();
  const imgW = metadata.width || 1000;
  const imgH = metadata.height || 1000;

  const ret = await worker.recognize(imageBuffer);

  const lines = (ret.data as any).lines || [];
  const items: DetectedItem[] = [];

  // Regex to detect promotional prices: $4.99, 4.99, 2 FOR $5, 99c
  const priceRegex = /(?:\$|CAD\s*|\b)(\d{1,3}(?:\.\d{2})|\d{1,2}\s*¢)/i;
  const multiBuyRegex = /(\d+)\s*(?:for|\/)\s*\$?(\d+(?:\.\d{2})?)/i;
  const saveRegex = /save\s*\$?(\d+(?:\.\d{2})?)/i;

  interface TextBlock {
    text: string;
    bbox: { x0: number; y0: number; x1: number; y1: number };
    confidence: number;
    hasPrice: boolean;
    price?: number;
    badge?: string;
  }

  const blocks: TextBlock[] = [];

  for (const line of lines) {
    const text = line.text.trim();
    if (!text || text.length < 2) continue;

    let hasPrice = false;
    let price: number | undefined;
    let badge: string | undefined;

    const multiMatch = text.match(multiBuyRegex);
    if (multiMatch) {
      hasPrice = true;
      price = parseFloat(multiMatch[2]);
      badge = `${multiMatch[1]} for $${multiMatch[2]}`;
    } else {
      const priceMatch = text.match(priceRegex);
      if (priceMatch) {
        hasPrice = true;
        const raw = priceMatch[1].replace('¢', '');
        price = priceMatch[1].includes('¢') ? parseFloat(raw) / 100 : parseFloat(raw);
      }
    }

    const saveMatch = text.match(saveRegex);
    if (saveMatch) {
      badge = `SAVE $${saveMatch[1]}`;
    }

    blocks.push({
      text,
      bbox: line.bbox,
      confidence: line.confidence / 100,
      hasPrice,
      price,
      badge,
    });
  }

  // Find blocks with prices and expand bounding box around them to capture product image and title
  const priceBlocks = blocks.filter((b) => b.hasPrice && b.price && b.price > 0 && b.price < 500);

  // No price tags found in this tile: report nothing rather than inventing deals
  if (priceBlocks.length === 0) {
    return [];
  }

  let index = 0;
  for (const pb of priceBlocks) {
    index++;
    // Find nearby text above or below for product name
    const centerX = (pb.bbox.x0 + pb.bbox.x1) / 2;
    const centerY = (pb.bbox.y0 + pb.bbox.y1) / 2;

    const nearbyTextBlocks = blocks.filter(
      (b) =>
        b !== pb &&
        Math.abs((b.bbox.x0 + b.bbox.x1) / 2 - centerX) < imgW * 0.22 &&
        Math.abs((b.bbox.y0 + b.bbox.y1) / 2 - centerY) < imgH * 0.16
    );

    const productName = nearbyTextBlocks.map((b) => b.text).join(' ').slice(0, 50) || `Promotional Deal #${index}`;

    // Expand bounding box to encompass the product visual space
    // Typically products have an image above or to the side of the price tag
    const padX = imgW * 0.18;
    const padTop = imgH * 0.16;
    const padBottom = imgH * 0.08;

    const minX = Math.max(0, Math.min(pb.bbox.x0, ...nearbyTextBlocks.map((b) => b.bbox.x0)) - padX * 0.3);
    const maxX = Math.min(imgW, Math.max(pb.bbox.x1, ...nearbyTextBlocks.map((b) => b.bbox.x1)) + padX * 0.3);
    const minY = Math.max(0, pb.bbox.y0 - padTop);
    const maxY = Math.min(imgH, pb.bbox.y1 + padBottom);

    const normX = Math.max(0, minX / imgW);
    const normY = Math.max(0, minY / imgH);
    const normW = Math.min(0.95, (maxX - minX) / imgW);
    const normH = Math.min(0.95, (maxY - minY) / imgH);

    // Filter out boxes that are tiny slivers or cover the entire flyer
    if (normW < 0.1 || normH < 0.08 || normW > 0.9 || normH > 0.8) continue;

    items.push({
      tempId: `ocr_${Date.now().toString(36)}_${index}`,
      name: productName,
      brand: '',
      description: 'Auto-detected from circular',
      offerPrice: pb.price || 4.99,
      regularPrice: Number(((pb.price || 4.99) * 1.3).toFixed(2)),
      unit: 'each',
      badgeText: pb.badge || 'DEAL',
      category: 'General',
      box: {
        x: Number(normX.toFixed(3)),
        y: Number(normY.toFixed(3)),
        width: Number(normW.toFixed(3)),
        height: Number(normH.toFixed(3)),
      },
      confidence: pb.confidence || 0.82,
    });
  }

  return items;
}


/** Taller than this (height / width) counts as a "long" scrolling flyer and is scanned in tiles. */
const LONG_FLYER_RATIO = 1.8;
/** Each tile is roughly this tall (height / width) so text stays legible to the detector. */
const TILE_RATIO = 1.5;
/** Fraction of each tile repeated in the next one, so deals on a seam are seen whole at least once. */
const TILE_OVERLAP = 0.15;
const MAX_ITEMS_PER_TILE = 60;

interface Tile {
  top: number; // pixel offset in the full flyer
  height: number; // pixel height of this tile
}

/** Splits a long flyer into overlapping full-width tiles. Short flyers stay a single tile. */
function planTiles(width: number, height: number): Tile[] {
  if (height / width <= LONG_FLYER_RATIO) {
    return [{ top: 0, height }];
  }
  const tileHeight = Math.round(width * TILE_RATIO);
  const step = Math.round(tileHeight * (1 - TILE_OVERLAP));
  const tiles: Tile[] = [];
  for (let top = 0; ; top += step) {
    const h = Math.min(tileHeight, height - top);
    tiles.push({ top, height: h });
    if (top + h >= height) break;
  }
  return tiles;
}

function intersectionOverUnion(a: CropRect, b: CropRect): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  if (inter === 0) return 0;
  const union = a.width * a.height + b.width * b.height - inter;
  return inter / union;
}

/** Keeps the most confident detection when the same deal is found in two overlapping tiles. */
function mergeDuplicates(items: DetectedItem[]): DetectedItem[] {
  const sorted = [...items].sort((a, b) => b.confidence - a.confidence);
  const kept: DetectedItem[] = [];
  for (const item of sorted) {
    const duplicate = kept.some((k) => intersectionOverUnion(k.box, item.box) > 0.5);
    if (!duplicate) kept.push(item);
  }
  return kept;
}

/** Maps a detection from tile-local normalized coordinates to full-flyer coordinates. */
function mapTileItemToFlyer(item: DetectedItem, tile: Tile, flyerHeight: number): DetectedItem {
  const y = (tile.top + item.box.y * tile.height) / flyerHeight;
  const height = (item.box.height * tile.height) / flyerHeight;
  const clampedY = Math.max(0, Math.min(0.98, y));
  return {
    ...item,
    box: {
      x: item.box.x,
      y: clampedY,
      width: item.box.width,
      height: Math.max(0.01, Math.min(1 - clampedY, height)),
    },
  };
}

/**
 * Main detection orchestrator.
 * - Long flyers (e.g. a tall scroll-style circular) are split into overlapping tiles so each
 *   deal is read at a legible scale; detections are mapped back onto the full flyer and
 *   duplicates from overlapping tiles are merged.
 * - Uses Gemini Vision if a key is available (per tile), falling back to local Tesseract OCR.
 * - Crops a thumbnail for each detected deal from the full flyer.
 */
export async function autoDetectFlyerProducts(options: DetectionOptions): Promise<DetectedItem[]> {
  const { imagePathOrUrl, useAi = true, apiKey = process.env.GEMINI_API_KEY, cropThumbnails = true } = options;

  const { buffer, mimeType } = await getImageBuffer(imagePathOrUrl);
  const meta = await sharp(buffer).metadata();
  const flyerWidth = meta.width || 1080;
  const flyerHeight = meta.height || 1920;
  const tiles = planTiles(flyerWidth, flyerHeight);

  const useGemini = useAi && Boolean(apiKey);
  let worker: TesseractWorker | null = null;
  const getWorker = async () => {
    if (!worker) worker = await createWorker('eng');
    return worker;
  };

  const allItems: DetectedItem[] = [];
  try {
    for (let t = 0; t < tiles.length; t++) {
      const tile = tiles[t];
      const tileBuffer =
        tiles.length === 1
          ? buffer
          : await sharp(buffer)
              .extract({ left: 0, top: tile.top, width: flyerWidth, height: tile.height })
              .png()
              .toBuffer();
      const tileMime = tiles.length === 1 ? mimeType : 'image/png';

      let tileItems: DetectedItem[] = [];
      if (useGemini) {
        try {
          tileItems = await detectWithGeminiVision(tileBuffer, tileMime, apiKey as string);
        } catch (err: any) {
          console.warn(`AI Vision failed on tile ${t + 1}/${tiles.length}, using OCR: ${err.message}`);
          tileItems = await detectWithLocalOcr(tileBuffer, await getWorker());
        }
      } else {
        tileItems = await detectWithLocalOcr(tileBuffer, await getWorker());
      }

      tileItems
        .slice(0, MAX_ITEMS_PER_TILE)
        .forEach((item) => allItems.push(mapTileItemToFlyer(item, tile, flyerHeight)));
    }
  } finally {
    if (worker) await (worker as TesseractWorker).terminate();
  }

  const detectedItems = mergeDuplicates(allItems);

  // Crop product thumbnails directly from the flyer for each detected area
  if (cropThumbnails && detectedItems.length > 0) {
    for (const item of detectedItems) {
      try {
        const cropRes = await cropFlyerArea(imagePathOrUrl, item.box, 'auto');
        item.croppedImageUrl = cropRes.url;
      } catch (cropErr: any) {
        console.warn(`Could not crop thumbnail for ${item.name}: ${cropErr.message}`);
      }
    }
  }

  return detectedItems;
}
