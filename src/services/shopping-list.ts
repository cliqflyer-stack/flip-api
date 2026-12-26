import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { merchants, shoppingListItems as items, type ListSource } from '../db/schema.js';
import { changeList, listOwnerSql } from './list-access.js';
import { CURRENCY, findListedProducts, type ListedProduct, type OfferStatus } from './list-products.js';

export const MAX_LIST_ITEMS = 200;
export const MAX_QUANTITY = 99;
export const MAX_CUSTOM_NAME = 100;

/** Made by the app, so an item that is sent twice is stored once. */
export const CUSTOM_ID_RE = /^custom_[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export interface ListProduct {
  productId: string;
  flyerId: string | null;
  merchantId: string | null;
  merchantName: string;
  city: string | null;
  name: string;
  brand: string;
  unit: string | null;
  imageUrl: string;
  priceCents: number | null;
  currency: string;
  offerStatus: OfferStatus;
}

export interface ListItem extends ListProduct {
  quantity: number;
  completed: boolean;
  source: ListSource;
  addedAt: string;
}

export type ProductSource = Exclude<ListSource, 'custom'>;

interface GuestBase {
  productId: string;
  quantity: number;
  completed: boolean;
}

export type GuestItem =
  | (GuestBase & { source: ProductSource })
  | (GuestBase & { source: 'custom'; name: string; merchantId: string | null });

type Row = typeof items.$inferSelect;

export const describeProduct = (p: ListedProduct): ListProduct => ({
  productId: p.productId,
  flyerId: p.flyerId,
  merchantId: p.merchantId,
  merchantName: p.merchantName,
  city: p.city,
  name: p.name,
  brand: p.brand,
  unit: p.unit,
  imageUrl: p.imageUrl,
  priceCents: p.priceCents,
  currency: CURRENCY,
  offerStatus: p.offerStatus,
});

/** The live product when it still exists, else what was copied when it was added. */
function toItem(row: Row, live: ListedProduct | undefined): ListItem {
  const product: ListProduct = live
    ? describeProduct(live)
    : {
        productId: row.productId,
        flyerId: null,
        merchantId: row.merchantId,
        merchantName: row.merchantName,
        city: null,
        name: row.name,
        brand: row.brand,
        unit: row.unit,
        imageUrl: row.imageUrl,
        priceCents: row.priceCents,
        currency: CURRENCY,
        // A typed item is no offer, so it has none that could end.
        offerStatus: row.source === 'custom' ? 'current' : 'ended',
      };
  return {
    ...product,
    quantity: row.quantity,
    completed: row.completedAt !== null,
    source: row.source,
    addedAt: row.createdAt.toISOString(),
  };
}

const snapshot = (p: ListedProduct) => ({
  flyerId: p.flyerId,
  merchantId: p.merchantId,
  merchantName: p.merchantName,
  name: p.name,
  brand: p.brand,
  unit: p.unit,
  imageUrl: p.imageUrl,
  priceCents: p.priceCents,
});

const customSnapshot = (name: string, store: Store | undefined) => ({
  // Without a store the item belongs to the shopper's own list.
  merchantId: store?.id ?? null,
  merchantName: store?.name ?? '',
  name,
  imageUrl: '',
});

interface Store {
  id: string;
  name: string;
}

async function findStores(ids: (string | null)[]): Promise<Map<string, Store>> {
  const wanted = [...new Set(ids.filter((id) => id !== null))];
  if (wanted.length === 0) return new Map();
  const rows = await db
    .select({ id: merchants.id, name: merchants.name })
    .from(merchants)
    .where(inArray(merchants.id, wanted));
  return new Map(rows.map((row) => [row.id, row]));
}

/** `ownerId` is whose list it is, which on a shared list is not always the person asking. */
const owned = (ownerId: string, productId: string) => and(eq(items.userId, ownerId), eq(items.productId, productId));

export async function getList(userId: string): Promise<ListItem[]> {
  const rows = await db
    .select()
    .from(items)
    .where(eq(items.userId, listOwnerSql(userId)))
    .orderBy(asc(items.createdAt), asc(items.productId))
    .limit(MAX_LIST_ITEMS);
  const live = await findListedProducts(rows.filter((r) => r.source !== 'custom').map((r) => r.productId));
  return rows.map((row) => toItem(row, live.get(row.productId)));
}

/** Current details of products on a list that is kept on the device. Unknown ids are left out. */
export async function previewProducts(productIds: string[]): Promise<ListProduct[]> {
  return [...(await findListedProducts(productIds)).values()].map(describeProduct);
}

export type PutResult = { ok: true; item: ListItem } | { ok: false; reason: 'unknown_product' | 'list_full' };

type NewRow = Omit<typeof items.$inferInsert, 'userId' | 'productId' | 'quantity'>;

/** Adds a product. When it is already listed, only a quantity that was sent is changed. */
export async function putItem(
  userId: string,
  productId: string,
  input: { quantity?: number; source?: ProductSource },
): Promise<PutResult> {
  const product = (await findListedProducts([productId])).get(productId);
  const values = product && { source: input.source ?? 'flyer', ...snapshot(product) };
  return putRow(userId, productId, input.quantity, values, product);
}

/**
 * Adds something the shopper typed, under a store or on their own list. A store that no longer
 * exists is not worth losing the item over: it then goes on their own list.
 */
export async function putCustomItem(
  userId: string,
  id: string,
  input: { name: string; merchantId: string | null; quantity?: number },
): Promise<PutResult> {
  const store = [...(await findStores([input.merchantId])).values()][0];
  return putRow(userId, id, input.quantity, { source: 'custom', ...customSnapshot(input.name, store) }, undefined);
}

async function putRow(
  userId: string,
  productId: string,
  quantity: number | undefined,
  values: NewRow | undefined,
  product: ListedProduct | undefined,
): Promise<PutResult> {
  return changeList(userId, async (tx, ownerId) => {
    const [existing] = await tx.select().from(items).where(owned(ownerId, productId));
    if (existing) {
      if (quantity === undefined) return { ok: true, item: toItem(existing, product) };
      const [row] = await tx
        .update(items)
        .set({ quantity, updatedAt: new Date() })
        .where(owned(ownerId, productId))
        .returning();
      return { ok: true, item: toItem(row!, product) };
    }
    if (!values) return { ok: false, reason: 'unknown_product' };
    if ((await tx.$count(items, eq(items.userId, ownerId))) >= MAX_LIST_ITEMS) return { ok: false, reason: 'list_full' };
    const [row] = await tx
      .insert(items)
      .values({ ...values, userId: ownerId, productId, quantity: quantity ?? 1 })
      .returning();
    return { ok: true, item: toItem(row!, product) };
  });
}

export async function updateItem(
  userId: string,
  productId: string,
  input: { quantity?: number; completed?: boolean },
): Promise<ListItem | null> {
  const now = new Date();
  const [row] = await changeList(userId, (tx, ownerId) =>
    tx
      .update(items)
      .set({
        updatedAt: now,
        ...(input.quantity === undefined ? {} : { quantity: input.quantity }),
        ...(input.completed === undefined ? {} : { completedAt: input.completed ? now : null }),
      })
      .where(owned(ownerId, productId))
      .returning(),
  );
  if (!row) return null;
  if (row.source === 'custom') return toItem(row, undefined);
  return toItem(row, (await findListedProducts([productId])).get(productId));
}

export async function removeItem(userId: string, productId: string): Promise<void> {
  await changeList(userId, (tx, ownerId) => tx.delete(items).where(owned(ownerId, productId)));
}

/**
 * Adds the list kept on a device to the account. Safe to repeat: a product on both keeps the
 * larger quantity and the account's done mark. `skipped` holds unknown products and any that no
 * longer fit.
 */
export async function mergeList(userId: string, guest: GuestItem[]): Promise<{ skipped: string[] }> {
  const unique = [...new Map(guest.map((item) => [item.productId, item])).values()];
  const known = await findListedProducts(unique.filter((i) => i.source !== 'custom').map((i) => i.productId));
  const stores = await findStores(unique.map((item) => (item.source === 'custom' ? item.merchantId : null)));
  return changeList(userId, async (tx, ownerId) => {
    const rows = await tx.select({ productId: items.productId }).from(items).where(eq(items.userId, ownerId));
    const listed = new Set(rows.map((r) => r.productId));
    const skipped: string[] = [];
    const now = Date.now();

    for (const [index, item] of unique.entries()) {
      const product = known.get(item.productId);
      const values =
        item.source === 'custom'
          ? customSnapshot(item.name, stores.get(item.merchantId ?? ''))
          : product && snapshot(product);
      if (!listed.has(item.productId) && (!values || listed.size >= MAX_LIST_ITEMS)) {
        skipped.push(item.productId);
        continue;
      }
      if (listed.has(item.productId)) {
        await tx
          .update(items)
          .set({ quantity: sql`greatest(${items.quantity}, ${item.quantity})`, updatedAt: new Date(now) })
          .where(owned(ownerId, item.productId));
        continue;
      }
      listed.add(item.productId);
      await tx.insert(items).values({
        userId: ownerId,
        productId: item.productId,
        quantity: item.quantity,
        source: item.source,
        completedAt: item.completed ? new Date(now) : null,
        // Keeps the order the items had on the device.
        createdAt: new Date(now + index),
        ...values!,
      });
    }
    return { skipped };
  });
}
