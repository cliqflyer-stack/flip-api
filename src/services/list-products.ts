/** Products with the flyer and store they are offered in, shared by the shopping and watch lists. */
import { eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { flyers, hotspots, merchants, products, storeLocations } from '../db/schema.js';

export const CURRENCY = 'CAD';

/** `ended` also covers a flyer that was archived or deleted. */
export type OfferStatus = 'current' | 'upcoming' | 'ended';

export const toCents = (price: string | null): number | null => (price === null ? null : Math.round(Number(price) * 100));

export const PRODUCT_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;

export function offerStatus(
  flyer: { status: string; validFrom: Date | null; validTo: Date | null },
  now: Date,
): OfferStatus {
  if (flyer.status !== 'published' || (flyer.validTo && flyer.validTo <= now)) return 'ended';
  return flyer.validFrom && flyer.validFrom > now ? 'upcoming' : 'current';
}

export type ListedProduct = Awaited<ReturnType<typeof findListedProducts>> extends Map<string, infer P> ? P : never;

/** Looks products up by id. Unknown products, and those on a draft flyer, are left out. */
export async function findListedProducts(ids: string[], now = new Date()) {
  const rows =
    ids.length === 0
      ? []
      : await db
          .select({
            productId: products.id,
            name: products.name,
            brand: products.brand,
            unit: products.unit,
            upc: products.upc,
            imageUrl: products.imageUrl,
            offerPrice: products.offerPrice,
            regularPrice: products.regularPrice,
            flyerId: flyers.id,
            flyerStatus: flyers.status,
            validFrom: flyers.validFrom,
            validTo: flyers.validTo,
            merchantId: merchants.id,
            merchantName: merchants.name,
            city: storeLocations.city,
          })
          .from(products)
          // Older products carry no flyer of their own; the flyer they are placed on is used.
          .innerJoin(
            flyers,
            eq(
              flyers.id,
              sql`coalesce(${products.flyerId}, (select h.flyer_id from ${hotspots} h where h.product_id = ${products.id} order by h.created_at desc limit 1))`,
            ),
          )
          .innerJoin(merchants, eq(flyers.merchantId, merchants.id))
          .leftJoin(storeLocations, eq(flyers.storeLocationId, storeLocations.id))
          .where(inArray(products.id, ids));

  return new Map(
    rows
      .filter((row) => row.flyerStatus !== 'draft')
      .map(({ offerPrice, regularPrice, flyerStatus, ...row }) => [
        row.productId,
        {
          ...row,
          priceCents: toCents(offerPrice ?? regularPrice),
          offerStatus: offerStatus({ status: flyerStatus, validFrom: row.validFrom, validTo: row.validTo }, now),
        },
      ]),
  );
}
