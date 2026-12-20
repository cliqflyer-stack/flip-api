/** SwippeAI searches kept on the shopper's account, so every phone they sign in on shows them. */
import { and, desc, eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import { aiSearchHistory as history, users, type SearchedProduct } from '../db/schema.js';
import { CURRENCY, findListedProducts } from './list-products.js';
import { describeProduct, type ListProduct } from './shopping-list.js';

/** The oldest searches make room for new ones. */
export const MAX_SEARCHES = 50;
export const MAX_SEARCH_PRODUCTS = 12;

export interface SearchEntry {
  id: string;
  query: string;
  searchedAt: string;
  products: ListProduct[];
}

export interface NewSearch {
  id: string;
  query: string;
  searchedAt: Date;
  productIds: string[];
}

const keyOf = (query: string) => query.trim().toLowerCase().replace(/\s+/g, ' ');

/** Newest first. Prices and offer status are today's, not those of the day of the search. */
export async function getSearchHistory(userId: string): Promise<SearchEntry[]> {
  const rows = await db
    .select()
    .from(history)
    .where(eq(history.userId, userId))
    .orderBy(desc(history.searchedAt), desc(history.id))
    .limit(MAX_SEARCHES);
  const live = await findListedProducts([...new Set(rows.flatMap((r) => r.products.map((p) => p.productId)))]);
  return rows.map((row) => ({
    id: row.id,
    query: row.query,
    searchedAt: row.searchedAt.toISOString(),
    products: row.products.map((saved) => {
      const product = live.get(saved.productId);
      return product
        ? describeProduct(product)
        : { ...saved, flyerId: null, currency: CURRENCY, offerStatus: 'ended' as const };
    }),
  }));
}

/**
 * Adds searches. Safe to repeat: an id that is already stored is left alone. A search with the same
 * words as a stored one takes its place when it is newer. Product details are copied from the
 * catalogue, never from the request; unknown products are left out.
 */
export async function saveSearches(userId: string, searches: NewSearch[]): Promise<void> {
  const known = await findListedProducts([...new Set(searches.flatMap((s) => s.productIds))]);
  const now = Date.now();

  await db.transaction(async (tx) => {
    // One change to a user's history at a time, so the size limit holds.
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('update');
    const stored = await tx
      .select({ id: history.id, key: history.queryKey, at: history.searchedAt })
      .from(history)
      .where(eq(history.userId, userId));

    const ids = new Set(stored.map((s) => s.id));
    const newest = new Map<string, { id: string; key: string; at: Date; search?: NewSearch }>(
      stored.map((s) => [s.key, s]),
    );
    for (const search of searches) {
      if (ids.has(search.id)) continue;
      ids.add(search.id);
      const key = keyOf(search.query);
      // A phone with a wrong clock must not keep its searches on top for good.
      const at = new Date(Math.min(search.searchedAt.getTime(), now));
      const rival = newest.get(key);
      if (!rival || rival.at <= at) newest.set(key, { id: search.id, key, at, search });
    }

    const kept = [...newest.values()].sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, MAX_SEARCHES);
    const keptIds = new Set(kept.map((k) => k.id));
    const dropped = stored.filter((s) => !keptIds.has(s.id)).map((s) => s.id);
    if (dropped.length > 0) {
      await tx.delete(history).where(and(eq(history.userId, userId), inArray(history.id, dropped)));
    }
    const added = kept.flatMap(({ id, key, at, search }) =>
      search
        ? [{ userId, id, queryKey: key, query: search.query, searchedAt: at, products: snapshots(search.productIds, known) }]
        : [],
    );
    if (added.length > 0) await tx.insert(history).values(added);
  });
}

function snapshots(productIds: string[], known: Awaited<ReturnType<typeof findListedProducts>>): SearchedProduct[] {
  return [...new Set(productIds)].flatMap((id) => {
    const product = known.get(id);
    if (!product) return [];
    const { currency: _currency, offerStatus: _offerStatus, ...copy } = describeProduct(product);
    return [copy];
  });
}

export async function removeSearch(userId: string, id: string): Promise<void> {
  await db.delete(history).where(and(eq(history.userId, userId), eq(history.id, id)));
}

export async function clearSearchHistory(userId: string): Promise<void> {
  await db.delete(history).where(eq(history.userId, userId));
}
