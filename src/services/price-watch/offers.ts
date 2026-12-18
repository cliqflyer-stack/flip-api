import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { flyers, hotspots, merchants, priceWatches, products, storeLocations } from '../../db/schema.js';
import { isCurrent } from '../catalog-search.js';
import { toCents } from '../list-products.js';
import { isSameProduct, matchKey, normalizeUpc } from './match.js';

export type Watch = typeof priceWatches.$inferSelect;

export interface Offer {
  productId: string;
  flyerId: string;
  merchantId: string;
  city: string | null;
  validTo: Date | null;
  name: string;
  unit: string | null;
  imageUrl: string;
  priceCents: number;
  matchKey: string;
  upc: string | null;
}

/** Every priced product on the current flyers of these chains, cheapest first. */
export async function currentOffers(merchantIds: string[], now: Date): Promise<Offer[]> {
  if (merchantIds.length === 0) return [];
  const rows = await db
    .selectDistinct({
      productId: products.id,
      flyerId: flyers.id,
      merchantId: merchants.id,
      city: storeLocations.city,
      validTo: flyers.validTo,
      name: products.name,
      brand: products.brand,
      unit: products.unit,
      upc: products.upc,
      imageUrl: products.imageUrl,
      offerPrice: products.offerPrice,
      regularPrice: products.regularPrice,
    })
    .from(hotspots)
    .innerJoin(products, eq(hotspots.productId, products.id))
    .innerJoin(flyers, eq(hotspots.flyerId, flyers.id))
    .innerJoin(merchants, eq(flyers.merchantId, merchants.id))
    .leftJoin(storeLocations, eq(flyers.storeLocationId, storeLocations.id))
    .where(and(isCurrent(now), inArray(merchants.id, merchantIds)));

  return rows
    .flatMap(({ offerPrice, regularPrice, brand, ...row }) => {
      const priceCents = toCents(offerPrice ?? regularPrice);
      if (priceCents === null) return [];
      return [{ ...row, priceCents, matchKey: matchKey({ ...row, brand }), upc: normalizeUpc(row.upc) }];
    })
    .sort((a, b) => a.priceCents - b.priceCents || a.productId.localeCompare(b.productId));
}

/** The watched product's current offers, cheapest first. */
export const offersFor = (watch: Pick<Watch, 'merchantId' | 'matchKey' | 'upc'>, offers: Offer[]): Offer[] =>
  offers.filter((offer) => offer.merchantId === watch.merchantId && isSameProduct(offer, watch));
