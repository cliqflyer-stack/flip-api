import { and, desc, eq, inArray } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { merchants, priceWatches, users } from '../../db/schema.js';
import { CURRENCY, findListedProducts, type ListedProduct } from '../list-products.js';
import { newId } from '../sessions.js';
import { matchKey, normalizeUpc } from './match.js';
import { currentOffers, inCity, offersFor, type Offer, type Watch } from './offers.js';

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

/** What an item is made of; a watch kept on a phone has it all without being stored here. */
type Described = Omit<Watch, 'userId' | 'flyerId' | 'lastNotifiedCents'>;

function toItem(watch: Described, merchantName: string, offers: Offer[]): WatchItem {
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

type Refusal = { ok: false; reason: 'unknown_product' | 'no_price' };

/** What a new watch of this product is tied to and compared with. */
async function startFrom(
  productId: string,
): Promise<{ ok: true; product: ListedProduct; matchKey: string; upc: string | null; baselineCents: number } | Refusal> {
  const product = (await findListedProducts([productId])).get(productId);
  if (!product) return { ok: false, reason: 'unknown_product' };
  if (product.priceCents === null) return { ok: false, reason: 'no_price' };
  return {
    ok: true,
    product,
    matchKey: matchKey(product) || `id ${product.productId}`,
    upc: normalizeUpc(product.upc),
    baselineCents: product.priceCents,
  };
}

export type AddWatchResult =
  | { ok: true; created: boolean; item: WatchItem }
  | { ok: false; reason: Refusal['reason'] | 'watchlist_full' };

/** Starts watching a product. Watching it again, also from a later flyer, changes nothing. */
export async function addWatch(userId: string, productId: string): Promise<AddWatchResult> {
  const start = await startFrom(productId);
  if (!start.ok) return start;
  const { product, matchKey: key, upc, baselineCents } = start;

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
        upc,
        productId: product.productId,
        flyerId: product.flyerId,
        name: product.name,
        unit: product.unit,
        imageUrl: product.imageUrl,
        baselineCents,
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
  const [row] = await db
    .select({ watch: priceWatches, cityId: users.preferredCityId })
    .from(priceWatches)
    .innerJoin(users, eq(priceWatches.userId, users.id))
    .where(mine);
  if (!row) return null;
  const { watch } = row;
  // Compared like the alerts are: a lower price in another city must not silence one here.
  const offers = inCity(await currentOffers([watch.merchantId], new Date()), row.cityId);
  const current = offersFor(watch, offers)[0]?.priceCents ?? null;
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

/**
 * A watch kept on the phone of someone without an account. It carries what finds the product on
 * later flyers, because the product it was started from is deleted along with its flyer.
 */
export interface GuestWatch {
  productId: string;
  merchantId: string;
  matchKey: string;
  upc: string | null;
  name: string;
  unit: string | null;
  baselineCents: number;
  addedAt: string;
}

/** The product id stands in for the id that a stored watch would have. */
const describedGuest = (guest: GuestWatch, imageUrl: string): Described => ({
  ...guest,
  id: guest.productId,
  imageUrl,
  notify: false,
  createdAt: new Date(guest.addedAt),
});

/** Starts a watch that only the phone keeps. Nothing is stored here. */
export async function startGuestWatch(
  productId: string,
  now = new Date(),
): Promise<{ ok: true; watch: GuestWatch; item: WatchItem } | Refusal> {
  const start = await startFrom(productId);
  if (!start.ok) return start;
  const { product, matchKey: key, upc, baselineCents } = start;
  const watch: GuestWatch = {
    productId,
    merchantId: product.merchantId,
    matchKey: key,
    upc,
    name: product.name,
    unit: product.unit,
    baselineCents,
    addedAt: now.toISOString(),
  };
  const offers = await currentOffers([product.merchantId], now);
  return { ok: true, watch, item: toItem(describedGuest(watch, product.imageUrl), product.merchantName, offers) };
}

async function merchantNames(watches: GuestWatch[]): Promise<Map<string, string>> {
  const ids = [...new Set(watches.map((watch) => watch.merchantId))];
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ id: merchants.id, name: merchants.name })
    .from(merchants)
    .where(inArray(merchants.id, ids));
  return new Map(rows.map((row) => [row.id, row.name]));
}

/**
 * Today's prices for watches kept on a phone, in the order they came. Those of a chain that is
 * gone are left out. Without a current offer there is no image; the phone has its own copy.
 */
export async function previewWatches(watches: GuestWatch[], now = new Date()): Promise<WatchItem[]> {
  const names = await merchantNames(watches);
  const offers = await currentOffers([...names.keys()], now);
  return watches.flatMap((watch) => {
    const merchantName = names.get(watch.merchantId);
    return merchantName === undefined ? [] : [toItem(describedGuest(watch, ''), merchantName, offers)];
  });
}

/**
 * Adds the watches kept on a phone to the account, with the price they started at. Safe to
 * repeat: a product that is already watched keeps the account's price and alert setting.
 * `skipped` holds those of unknown chains and any that no longer fit.
 */
export async function mergeWatches(userId: string, guest: GuestWatch[]): Promise<{ skipped: string[] }> {
  const names = await merchantNames(guest);
  const live = await findListedProducts([...new Set(guest.map((watch) => watch.productId))]);
  return db.transaction(async (tx) => {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('update');
    const rows = await tx
      .select({ merchantId: priceWatches.merchantId, matchKey: priceWatches.matchKey })
      .from(priceWatches)
      .where(eq(priceWatches.userId, userId));
    const identity = (watch: { merchantId: string; matchKey: string }) => JSON.stringify([watch.merchantId, watch.matchKey]);
    const watched = new Set(rows.map(identity));
    const skipped: string[] = [];
    const added: (typeof priceWatches.$inferInsert)[] = [];
    const now = Date.now();

    for (const { addedAt, ...watch } of guest) {
      if (watched.has(identity(watch))) continue;
      if (!names.has(watch.merchantId) || watched.size >= MAX_WATCHES) {
        skipped.push(watch.productId);
        continue;
      }
      watched.add(identity(watch));
      const product = live.get(watch.productId);
      added.push({
        ...watch,
        id: newId('watch'),
        userId,
        flyerId: product?.flyerId ?? null,
        // Never an address the phone sent. A later offer brings its own image.
        imageUrl: product?.imageUrl ?? '',
        // A phone whose clock runs ahead must not stay on top of the list.
        createdAt: new Date(Math.min(Date.parse(addedAt), now)),
      });
    }
    if (added.length > 0) await tx.insert(priceWatches).values(added);
    return { skipped };
  });
}
