/**
 * Store locations for the shopper map. Only stores with coordinates, and only flyers that are
 * published and current now, so drafts and ended flyers never leave the API.
 */
import { and, asc, countDistinct, desc, eq, inArray, isNotNull } from 'drizzle-orm';
import { db } from '../db/index.js';
import { categories, flyers, hotspots, merchants, storeLocations } from '../db/schema.js';
import { isCurrent } from './catalog-search.js';
import { cityId } from './locations.js';

export interface MapStoreFlyer {
  id: string;
  title: string;
  subtitle: string | null;
  imageUrl: string;
  validTo: string | null;
  dealCount: number;
}

export async function listMapStores({ limit, offset }: { limit: number; offset: number }, now = new Date()) {
  // One extra row tells us whether there is another page.
  const rows = await db
    .select({
      id: storeLocations.id,
      merchantId: merchants.id,
      merchantName: merchants.name,
      initial: merchants.initial,
      logoBg: merchants.logoBg,
      logoColor: merchants.logoColor,
      category: categories.name,
      name: storeLocations.name,
      address: storeLocations.address,
      city: storeLocations.city,
      province: storeLocations.province,
      postalCode: storeLocations.postalCode,
      phone: storeLocations.phone,
      latitude: storeLocations.latitude,
      longitude: storeLocations.longitude,
    })
    .from(storeLocations)
    .innerJoin(merchants, eq(storeLocations.merchantId, merchants.id))
    .leftJoin(categories, eq(merchants.categoryId, categories.id))
    .where(and(isNotNull(storeLocations.latitude), isNotNull(storeLocations.longitude)))
    .orderBy(asc(storeLocations.name), asc(storeLocations.id))
    .limit(limit + 1)
    .offset(offset);
  const page = rows.slice(0, limit);

  const merchantIds = [...new Set(page.map((s) => s.merchantId))];
  const current = merchantIds.length
    ? await db
        .select({
          id: flyers.id,
          merchantId: flyers.merchantId,
          storeLocationId: flyers.storeLocationId,
          title: flyers.title,
          subtitle: flyers.subtitle,
          imageUrl: flyers.flyerImageUrl,
          validTo: flyers.validTo,
        })
        .from(flyers)
        .where(and(isCurrent(now), inArray(flyers.merchantId, merchantIds)))
        .orderBy(desc(flyers.createdAt), asc(flyers.id))
    : [];

  const counts = current.length
    ? await db
        .select({ flyerId: hotspots.flyerId, deals: countDistinct(hotspots.productId) })
        .from(hotspots)
        .where(inArray(hotspots.flyerId, current.map((f) => f.id)))
        .groupBy(hotspots.flyerId)
    : [];
  const dealCounts = new Map(counts.map((c) => [c.flyerId, Number(c.deals)]));

  const stores = page.map((store) => {
    // A flyer with no store runs at every store of the franchise. One made for this store wins.
    const flyer =
      current.find((f) => f.storeLocationId === store.id) ??
      current.find((f) => f.merchantId === store.merchantId && f.storeLocationId === null);
    const summary: MapStoreFlyer | null = flyer
      ? {
          id: flyer.id,
          title: flyer.title,
          subtitle: flyer.subtitle,
          imageUrl: flyer.imageUrl,
          validTo: flyer.validTo?.toISOString() ?? null,
          dealCount: dealCounts.get(flyer.id) ?? 0,
        }
      : null;
    return { ...store, cityId: cityId(store.city.trim(), store.province), flyer: summary };
  });

  return { stores, nextOffset: rows.length > limit ? offset + limit : null };
}
