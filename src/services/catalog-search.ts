/**
 * Home screen search across franchises, store locations, flyers and flyer products.
 * Only published flyers that are current now are returned, and products only when they can be
 * shown on such a flyer.
 */
import { and, asc, desc, eq, gt, isNull, lte, or, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { db } from '../db/index.js';
import { flyers, hotspots, merchants, products, storeLocations } from '../db/schema.js';

export const CATALOG_LIMITS = { franchises: 5, stores: 5, flyers: 8, products: 20 } as const;
const MAX_WORDS = 6;

/** Lower case words with apostrophes removed and LIKE wildcards escaped. */
export function searchWords(query: string): string[] {
  return query
    .toLowerCase()
    .replace(/['’]/g, '')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, MAX_WORDS)
    .map((word) => word.replace(/[\\%_]/g, '\\$&'));
}

/** Every word must appear somewhere in the joined columns, so "childrens" finds "Children's". */
export function matches(words: string[], ...columns: AnyColumn[]): SQL | undefined {
  const text = sql`replace(replace(concat_ws(' ', ${sql.join(columns, sql`, `)}), '''', ''), '’', '')`;
  return and(...words.map((word) => sql`${text} ilike ${`%${word}%`}`));
}

export const isCurrent = (now: Date) =>
  and(
    eq(flyers.status, 'published'),
    or(isNull(flyers.validFrom), lte(flyers.validFrom, now)),
    or(isNull(flyers.validTo), gt(flyers.validTo, now)),
  );

const brandColumns = {
  initial: merchants.initial,
  logoBg: merchants.logoBg,
  logoColor: merchants.logoColor,
};

export async function searchCatalog(query: string, now = new Date()) {
  const words = searchWords(query);
  if (words.length === 0) return { franchises: [], stores: [], flyers: [], products: [] };

  const [franchiseRows, storeRows, flyerRows, productRows] = await Promise.all([
    db
      .select({ id: merchants.id, name: merchants.name, ...brandColumns })
      .from(merchants)
      .where(matches(words, merchants.name))
      .orderBy(asc(merchants.name))
      .limit(CATALOG_LIMITS.franchises),
    db
      .select({
        id: storeLocations.id,
        merchantId: merchants.id,
        merchantName: merchants.name,
        name: storeLocations.name,
        address: storeLocations.address,
        city: storeLocations.city,
        province: storeLocations.province,
        ...brandColumns,
      })
      .from(storeLocations)
      .innerJoin(merchants, eq(storeLocations.merchantId, merchants.id))
      .where(matches(words, merchants.name, storeLocations.name, storeLocations.address, storeLocations.city))
      .orderBy(asc(storeLocations.name))
      .limit(CATALOG_LIMITS.stores),
    db
      .select({
        id: flyers.id,
        title: flyers.title,
        subtitle: flyers.subtitle,
        merchantName: merchants.name,
        imageUrl: flyers.flyerImageUrl,
      })
      .from(flyers)
      .innerJoin(merchants, eq(flyers.merchantId, merchants.id))
      .where(and(isCurrent(now), matches(words, merchants.name, flyers.title, flyers.subtitle)))
      .orderBy(desc(flyers.createdAt))
      .limit(CATALOG_LIMITS.flyers),
    db
      .select({
        id: products.id,
        flyerId: flyers.id,
        name: products.name,
        brand: products.brand,
        unit: products.unit,
        // The same price as the flyer's product sheet, the shopping list and the deal pages.
        price: sql<string | null>`coalesce(${products.offerPrice}, ${products.regularPrice})`,
        imageUrl: products.imageUrl,
        merchantName: merchants.name,
      })
      .from(hotspots)
      .innerJoin(products, eq(hotspots.productId, products.id))
      .innerJoin(flyers, eq(hotspots.flyerId, flyers.id))
      .innerJoin(merchants, eq(flyers.merchantId, merchants.id))
      .where(and(isCurrent(now), matches(words, products.brand, products.name)))
      // Cheapest first; Postgres sorts missing prices last.
      .orderBy(sql`coalesce(${products.offerPrice}, ${products.regularPrice})`, asc(products.name))
      // A product can have several hotspots on one flyer, so read extra before removing repeats.
      .limit(CATALOG_LIMITS.products * 3),
  ]);

  const unique = new Map<string, (typeof productRows)[number]>();
  for (const row of productRows) {
    const key = `${row.flyerId}:${row.id}`;
    if (!unique.has(key)) unique.set(key, row);
  }

  return {
    franchises: franchiseRows,
    stores: storeRows,
    flyers: flyerRows,
    products: [...unique.values()]
      .slice(0, CATALOG_LIMITS.products)
      .map((row) => ({ ...row, price: row.price === null ? null : Number(row.price) })),
  };
}
