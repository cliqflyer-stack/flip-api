import { randomBytes } from 'crypto';
import { eq } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { flyerExtractionJobs, flyers, hotspots, products } from '../../db/schema.js';
import { cropImage } from '../image-crop.js';
import { ExtractionError } from './errors.js';
import { iou } from './geometry.js';
import { loadUploadedImage } from './image.js';
import type { Job } from './jobs.js';
import type { Box, ExtractedItem } from './types.js';

export interface Selection {
  /** An item of this extraction, or null for a region the admin drew by hand. */
  itemId: string | null;
  name: string;
  brand: string;
  description: string;
  category: string;
  unit: string;
  /** Null when the flyer shows no price; the regular price must then be null too. */
  offerPrice: number | null;
  regularPrice: number | null;
  box: Box;
  /** An existing product of this flyer; null creates one. */
  productId: string | null;
}

export interface ApplyOptions {
  replaceExisting?: boolean;
  /** Used by automation so it can never touch a flyer someone has already mapped. */
  onlyIfEmpty?: boolean;
}

export const selectionFromItem = (item: ExtractedItem): Selection => ({
  itemId: item.id,
  name: item.name,
  brand: item.brand,
  description: item.description,
  category: item.category,
  unit: item.unit,
  offerPrice: item.offerPrice,
  regularPrice: item.regularPrice,
  box: item.box,
  productId: item.matchedProductId,
});

/** A hotspot overlapping this much with an existing one is the same deal. */
const SAME_AREA = 0.6;

/**
 * Writes reviewed deals as products and hotspots. Ids are derived from the job and item,
 * so applying the same selection again updates rows instead of duplicating them.
 */
export async function applyExtraction(job: Job, selections: Selection[], options: ApplyOptions = {}) {
  if (job.status !== 'ready' && job.status !== 'applied') {
    throw new ExtractionError('EXTRACTION_NOT_READY', 'This extraction has not finished', { status: 409 });
  }
  const known = new Set(job.items.map((i) => i.id));
  const detected = selections.flatMap((s) => (s.itemId === null ? [] : [s.itemId]));
  if (detected.some((id) => !known.has(id)) || new Set(detected).size !== detected.length) {
    throw new ExtractionError('UNKNOWN_ITEM', 'Items must come from this extraction, each at most once', { status: 422 });
  }
  if (selections.some((s) => s.offerPrice === null && s.regularPrice !== null)) {
    throw new ExtractionError('INVALID_PRICE', 'A regular price needs an offer price', { status: 422 });
  }
  // Hand-drawn regions become items of this extraction, so applying again updates them.
  const resolved = selections.map((s) => ({ ...s, itemId: s.itemId ?? `m${randomBytes(5).toString('hex')}` }));
  const manual: ExtractedItem[] = resolved
    .filter((_, i) => selections[i]!.itemId === null)
    .map((s) => ({
      id: s.itemId,
      name: s.name,
      brand: s.brand,
      description: s.description,
      category: s.category,
      unit: s.unit,
      offerPrice: s.offerPrice,
      regularPrice: s.regularPrice,
      badgeText: '',
      box: s.box,
      confidence: 1,
      flags: ['MANUAL'],
      needsReview: false,
      matchedProductId: s.productId,
      applied: false,
    }));

  // Thumbnails are written before the transaction: file storage cannot be rolled back, and
  // fixed names mean a retry simply overwrites them.
  const image = resolved.some((s) => !s.productId) ? await loadUploadedImage(job.imageUrl) : null;
  const thumbnails = new Map<string, string>();
  for (const s of resolved) {
    if (s.productId || !image) continue;
    thumbnails.set(s.itemId, (await cropImage(image, s.box, `${job.id}_${s.itemId}.jpg`)).url);
  }

  return db.transaction(async (tx) => {
    const [flyer] = await tx.select().from(flyers).where(eq(flyers.id, job.flyerId)).for('update');
    if (!flyer) throw new ExtractionError('FLYER_NOT_FOUND', 'Flyer not found', { status: 404 });
    if (flyer.flyerImageUrl !== job.imageUrl) {
      throw new ExtractionError('STALE_EXTRACTION', 'The flyer image changed since it was read. Run extraction again.', { status: 409 });
    }
    const [current] = await tx.select().from(flyerExtractionJobs).where(eq(flyerExtractionJobs.id, job.id)).for('update');
    if (!current) throw new ExtractionError('EXTRACTION_NOT_FOUND', 'Extraction not found', { status: 404 });

    let existing = await tx.select().from(hotspots).where(eq(hotspots.flyerId, flyer.id));
    if (options.onlyIfEmpty && existing.length > 0) return { applied: 0, skipped: selections.length };
    if (options.replaceExisting) {
      await tx.delete(hotspots).where(eq(hotspots.flyerId, flyer.id));
      existing = [];
    }
    const flyerProducts = new Set(
      (await tx.select({ id: products.id }).from(products).where(eq(products.flyerId, flyer.id))).map((p) => p.id),
    );

    const applied = new Set<string>();
    for (const s of resolved) {
      if (s.productId && !flyerProducts.has(s.productId)) {
        throw new ExtractionError('UNKNOWN_PRODUCT', 'A selected product does not belong to this flyer', { status: 422 });
      }
      const hotspotId = `hs_${job.id}_${s.itemId}`;
      if (existing.some((h) => h.id !== hotspotId && iou(h, s.box) > SAME_AREA)) continue;

      let productId = s.productId;
      if (!productId) {
        productId = `prod_${job.id}_${s.itemId}`;
        const values = {
          name: s.name,
          brand: s.brand,
          description: s.description,
          category: s.category,
          unit: s.unit,
          offerPrice: s.offerPrice?.toFixed(2) ?? null,
          // Equal prices mean "no discount shown"; both null means "no price shown".
          regularPrice: (s.regularPrice ?? s.offerPrice)?.toFixed(2) ?? null,
          imageUrl: thumbnails.get(s.itemId)!,
        };
        await tx
          .insert(products)
          .values({ id: productId, flyerId: flyer.id, merchantId: flyer.merchantId, options: [], ...values })
          .onConflictDoUpdate({ target: products.id, set: values });
      }

      const spot = {
        productId,
        ...s.box,
        priceOverride: s.productId ? (s.offerPrice?.toFixed(2) ?? null) : null,
      };
      await tx
        .insert(hotspots)
        .values({ id: hotspotId, flyerId: flyer.id, ...spot })
        .onConflictDoUpdate({ target: hotspots.id, set: spot });
      applied.add(s.itemId);
    }

    if (applied.size > 0) {
      await tx
        .update(flyerExtractionJobs)
        .set({
          status: 'applied',
          items: [...current.items, ...manual.filter((m) => applied.has(m.id))].map((i) =>
            applied.has(i.id) ? { ...i, applied: true } : i,
          ),
          updatedAt: new Date(),
        })
        .where(eq(flyerExtractionJobs.id, job.id));
    }
    return { applied: applied.size, skipped: selections.length - applied.size };
  });
}
