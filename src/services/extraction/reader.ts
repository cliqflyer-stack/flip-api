/** Chooses how a flyer is read: Textract with rules when available, otherwise AI. */
import sharp from 'sharp';
import { aiConfigured, aiEngine, type AiDeal, detectDeals, type DetectDeals } from './ai.js';
import { ExtractionError } from './errors.js';
import { containment, iou } from './geometry.js';
import { type AiTile, planAiTiles, type PreparedImage, renderTile } from './image.js';
import * as queue from './jobs.js';
import { type DetectText, readFlyerText } from './ocr.js';
import { itemsFromAiDeals, parseFlyer } from './parser.js';
import type { ExtractedItem } from './types.js';

/** Enough to read small print while keeping image tokens down. */
const AI_MAX_WIDTH = 1536;
/** Narrower flyers are enlarged to this width before the AI reads them. */
const AI_MIN_WIDTH = 1024;
const UNAVAILABLE = new Set(['OCR_NOT_CONFIGURED', 'OCR_NOT_SUBSCRIBED']);

export interface Readers {
  text?: DetectText;
  ai?: DetectDeals;
}

export const dailyPageLimit = () => {
  const limit = Number(process.env.TEXTRACT_DAILY_PAGE_LIMIT || 300);
  return Number.isFinite(limit) && limit >= 0 ? limit : 300;
};

/** auto (default): Textract, falling back to AI. Or force one with `textract` / `ai`. */
const readerMode = () => {
  const mode = process.env.FLYER_READER?.trim().toLowerCase();
  return mode === 'textract' || mode === 'ai' ? mode : 'auto';
};

async function assertBudget(pages: number) {
  if ((await queue.pagesBilledLastDay()) + pages > dailyPageLimit()) {
    throw new ExtractionError('OCR_BUDGET_EXCEEDED', 'The daily flyer reading limit is reached');
  }
}

export function dedupeDeals(deals: AiDeal[]): AiDeal[] {
  return deals.filter(
    (deal, i) =>
      !deals.slice(0, i).some((o) => iou(o.box, deal.box) > 0.5 || (o.p === deal.p && containment(o.box, deal.box) > 0.6)),
  );
}

async function readWithAi(job: queue.Job, image: PreparedImage, detect?: DetectDeals): Promise<AiDeal[]> {
  const tiles = planAiTiles(image.width, image.height);
  await assertBudget(tiles.length);
  const all: AiDeal[] = [];
  const billed = () => queue.recordBilledPage(job);
  for (const tile of tiles) {
    // Small flyers are enlarged: the model reads small print far better at this size.
    const jpeg = await sharp(await renderTile(image, tile))
      .resize({ width: image.width < AI_MIN_WIDTH ? AI_MIN_WIDTH : Math.min(image.width, AI_MAX_WIDTH), kernel: 'lanczos3' })
      .jpeg({ quality: 88 })
      .toBuffer();
    const deals = detect ? await detect(jpeg) : await detectDeals(jpeg, billed);
    if (detect) await billed();
    all.push(...keepOwnDeals(deals, tile, image.height));
  }
  return dedupeDeals(all);
}

/** Maps a slice's deals onto the whole flyer, keeping those centred in the rows it owns. */
export function keepOwnDeals(deals: AiDeal[], tile: AiTile, flyerHeight: number): AiDeal[] {
  return deals.flatMap((deal) => {
    const top = tile.top + deal.box.y * tile.height;
    const height = deal.box.height * tile.height;
    const centre = top + height / 2;
    if (centre < tile.ownTop || centre >= tile.ownBottom) return [];
    return [{ ...deal, box: { ...deal.box, y: top / flyerHeight, height: height / flyerHeight } }];
  });
}

export async function readItems(
  job: queue.Job,
  imageHash: string,
  image: PreparedImage,
  knownBrands: string[],
  readers: Readers = {},
): Promise<ExtractedItem[]> {
  const mode = readerMode();
  let unavailable: ExtractionError | undefined;

  if (mode !== 'ai') {
    try {
      let lines = await queue.findCachedText(imageHash);
      if (!lines) {
        await assertBudget(image.tiles.length);
        lines = await readFlyerText(image, () => queue.recordBilledPage(job), readers.text);
      }
      await queue.saveText(job, imageHash, lines);
      return parseFlyer(lines, { aspect: image.height / image.width, knownBrands });
    } catch (err) {
      if (mode === 'textract' || !(err instanceof ExtractionError) || !UNAVAILABLE.has(err.code)) throw err;
      unavailable = err;
    }
  }

  if (!aiConfigured()) {
    throw new ExtractionError(
      unavailable?.code ?? 'OCR_NOT_CONFIGURED',
      `${unavailable ? `${unavailable.message} ` : ''}Set GEMINI_API_KEY to read flyers with AI.`,
    );
  }
  const engine = aiEngine();
  const deals = (await queue.findCachedDeals(imageHash, engine)) ?? (await readWithAi(job, image, readers.ai));
  await queue.saveDeals(job, imageHash, engine, deals);
  return itemsFromAiDeals(deals, { autoApply: process.env.FLYER_AI_AUTO_APPLY === 'true' });
}
