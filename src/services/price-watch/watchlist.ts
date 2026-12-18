import { and, desc, eq } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { merchants, priceWatches, users } from '../../db/schema.js';
import { CURRENCY, findListedProducts } from '../list-products.js';
import { newId } from '../sessions.js';
import { matchKey, normalizeUpc } from './match.js';
import { currentOffers, offersFor, type Offer, type Watch } from './offers.js';

export const MAX_WATCHES = 100;

/** The price now against the price when the watch was added. */
export type PriceStatus = 'drop' | 'up' | 'same' | 'unavailable';

export interface WatchItem {
  id: string;
  /** What to open: the current offer, else the product the watch was started from. */
  productId: string;
  flyerId: string | null;
  /** Every product id that stands for this watch, so a flyer can show it as watched. */
  productIds: string[];
  merchantId: string;
  merchantName: string;
  city: string | null;
  name: string;
  unit: string | null;
  imageUrl: string;
  currency: string;
  baselineCents: number;
  currentCents: number | null;
  status: PriceStatus;
  /** How far the price moved, never negative. */
  changeCents: number;
  validTo: string | null;
  notify: boolean;
  addedAt: string;
}

export function priceStatus(baselineCents: number, currentCents: number | null): PriceStatus {
  if (currentCents === null) return 'unavailable';
  if (currentCents === baselineCents) return 'same';
  return currentCents < baselineCents ? 'drop' : 'up';
}

function toItem(watch: Watch, merchantName: string, offers: Offer[]): WatchItem {
  const mine = offersFor(watch, offers);
  const best = mine[0];
  const currentCents = best?.priceCents ?? null;
  return {
    id: watch.id,
    productId: best?.productId ?? watch.productId,
    flyerId: best?.flyerId ?? null,
    productIds: [...new Set([watch.productId, ...mine.map((o) => o.productId)])],
    merchantId: watch.merchantId,
    merchantName,
    city: best?.city ?? null,
    name: best?.name ?? watch.name,
    unit: best ? best.unit : watch.unit,
    imageUrl: best?.imageUrl ?? watch.imageUrl,
    currency: CURRENCY,
    baselineCents: watch.baselineCents,
    currentCents,
    status: priceStatus(watch.baselineCents, currentCents),
    changeCents: currentCents === null ? 0 : Math.abs(watch.baselineCents - currentCents),
    validTo: best?.validTo?.toISOString() ?? null,
    notify: watch.notify,
    addedAt: watch.createdAt.toISOString(),
  };
}

export async function getWatchlist(userId: string, now = new Date()): Promise<WatchItem[]> {
  const rows = await db
    .select({ watch: priceWatches, merchantName: merchants.name })
    .from(priceWatches)
    .innerJoin(merchants, eq(priceWatches.merchantId, merchants.id))
    .where(eq(priceWatches.userId, userId))
    .orderBy(desc(priceWatches.createdAt), desc(priceWatches.id))
    .limit(MAX_WATCHES);
  const offers = await currentOffers([...new Set(rows.map((r) => r.watch.merchantId))], now);
  return rows.map((row) => toItem(row.watch, row.merchantName, offers));
}

async function describe(watch: Watch): Promise<WatchItem> {
  const merchant = await db.query.merchants.findFirst({ where: eq(merchants.id, watch.merchantId) });
  return toItem(watch, merchant?.name ?? '', await currentOffers([watch.merchantId], new Date()));
}

export type AddWatchResult =
  | { ok: true; created: boolean; item: WatchItem }
  | { ok: false; reason: 'unknown_product' | 'no_price' | 'watchlist_full' };

/** Starts watching a product. Watching it again, also from a later flyer, changes nothing. */
export async function addWatch(userId: string, productId: string): Promise<AddWatchResult> {
  const product = (await findListedProducts([productId])).get(productId);
  if (!product) return { ok: false, reason: 'unknown_product' };
  const { priceCents } = product;
  if (priceCents === null) return { ok: false, reason: 'no_price' };
  const key = matchKey(product) || `id ${product.productId}`;

  const result = await db.transaction(async (tx) => {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('update');
    const [existing] = await tx
      .select()
      .from(priceWatches)
      .where(
        and(
          eq(priceWatches.userId, userId),
          eq(priceWatches.merchantId, product.merchantId),
          eq(priceWatches.matchKey, key),
        ),
      );
    if (existing) return { watch: existing, created: false };
    if ((await tx.$count(priceWatches, eq(priceWatches.userId, userId))) >= MAX_WATCHES) return null;
    const [watch] = await tx
      .insert(priceWatches)
      .values({
        id: newId('watch'),
        userId,
        merchantId: product.merchantId,
        matchKey: key,
        upc: normalizeUpc(product.upc),
        productId: product.productId,
        flyerId: product.flyerId,
        name: product.name,
        unit: product.unit,
        imageUrl: product.imageUrl,
        baselineCents: priceCents,
      })
      .returning();
    return { watch: watch!, created: true };
  });
  if (!result) return { ok: false, reason: 'watchlist_full' };
  return { ok: true, created: result.created, item: await describe(result.watch) };
}

/** Turns alerts on or off. A drop that is already on screen is not announced again. */
export async function setNotify(userId: string, watchId: string, notify: boolean): Promise<WatchItem | null> {
  const mine = and(eq(priceWatches.id, watchId), eq(priceWatches.userId, userId));
  const [watch] = await db.select().from(priceWatches).where(mine);
  if (!watch) return null;
  const current = offersFor(watch, await currentOffers([watch.merchantId], new Date()))[0]?.priceCents ?? null;
  const [updated] = await db
    .update(priceWatches)
    .set({ notify, lastNotifiedCents: current !== null && current < watch.baselineCents ? current : null })
    .where(mine)
    .returning();
  return updated ? describe(updated) : null;
}

export async function removeWatch(userId: string, watchId: string): Promise<void> {
  await db.delete(priceWatches).where(and(eq(priceWatches.id, watchId), eq(priceWatches.userId, userId)));
}
