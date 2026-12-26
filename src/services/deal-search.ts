/**
 * The deal results and deal details screens: products on current flyers with their price, store
 * and end date. Prices follow the shopping list's rule (offer price, else the regular one), so an
 * item costs the same here, on its flyer and on the list.
 */
import { and, asc, desc, eq, inArray, isNull, ne, or, type SQL } from 'drizzle-orm';
import { db } from '../db/index.js';
import { flyers, hotspots, merchants, products, storeLocations } from '../db/schema.js';
import { scoreTerm } from './ai-search/match.js';
import { isCurrent, matches, searchWords } from './catalog-search.js';
import { CURRENCY, offerStatus, toCents, type OfferStatus } from './list-products.js';
import { cityId } from './locations.js';
import { isSameProduct, matchKey, normalizeUpc } from './price-watch/match.js';
import { unitPrice, type UnitPrice } from './unit-price.js';
import { hasWords, inPriceRange, likelyMatch, wordsOf, type PriceRange } from './watch-words/match.js';

/** Most matches read for one search. Sorting and paging happen in memory on these. */
const MAX_MATCHES = 1000;

export const DEAL_SORTS = ['relevance', 'price', 'ending'] as const;
export type DealSort = (typeof DEAL_SORTS)[number];

export interface DealOffer {
  productId: string;
  flyerId: string;
  name: string;
  brand: string;
  unit: string | null;
  imageUrl: string;
  /** Null when the flyer shows the product without a price. */
  priceCents: number | null;
  /** Only when the offer is a real cut from it. */
  regularPriceCents: number | null;
  currency: typeof CURRENCY;
  merchantId: string;
  merchantName: string;
  /** Set when the flyer is for one store; null when it runs at every store of the chain. */
  storeLocationId: string | null;
  city: string | null;
  validTo: string | null;
}

export interface DealSearchInput extends Partial<PriceRange> {
  query: string;
  cityId?: string;
  merchantIds?: string[];
  /** Shown before the others, whatever the order. */
  firstMerchantIds?: string[];
  /** Matches as the watch list does: "ham" does not find "shampoo". */
  wholeWords?: boolean;
  onSale?: boolean;
  sort: DealSort;
  limit: number;
  offset: number;
}

const offerColumns = {
  productId: products.id,
  flyerId: flyers.id,
  name: products.name,
  brand: products.brand,
  unit: products.unit,
  imageUrl: products.imageUrl,
  offerPrice: products.offerPrice,
  regularPrice: products.regularPrice,
  merchantId: merchants.id,
  merchantName: merchants.name,
  storeLocationId: flyers.storeLocationId,
  city: storeLocations.city,
  validTo: flyers.validTo,
};

interface OfferRow extends Omit<DealOffer, 'priceCents' | 'regularPriceCents' | 'currency' | 'validTo'> {
  offerPrice: string | null;
  regularPrice: string | null;
  validTo: Date | null;
}

function toOffer(row: OfferRow): DealOffer {
  const offer = toCents(row.offerPrice);
  const regular = toCents(row.regularPrice);
  return {
    productId: row.productId,
    flyerId: row.flyerId,
    name: row.name,
    brand: row.brand,
    unit: row.unit,
    imageUrl: row.imageUrl,
    priceCents: offer ?? regular,
    regularPriceCents: offer !== null && regular !== null && regular > offer ? regular : null,
    currency: CURRENCY,
    merchantId: row.merchantId,
    merchantName: row.merchantName,
    storeLocationId: row.storeLocationId,
    city: row.city,
    validTo: row.validTo?.toISOString() ?? null,
  };
}

const byPrice = (a: DealOffer, b: DealOffer) => (a.priceCents ?? Infinity) - (b.priceCents ?? Infinity) || 0;
const byEnd = (a: DealOffer, b: DealOffer) => (a.validTo ?? '9999').localeCompare(b.validTo ?? '9999');
const byName = (a: DealOffer, b: DealOffer) =>
  a.name.localeCompare(b.name) || a.productId.localeCompare(b.productId) || a.flyerId.localeCompare(b.flyerId);

/** A new, fully ordered list, so that pages never overlap. Missing prices and dates go last. */
export function sortOffers(offers: DealOffer[], sort: DealSort, query: string): DealOffer[] {
  if (sort === 'price') return [...offers].sort((a, b) => byPrice(a, b) || byName(a, b));
  if (sort === 'ending') return [...offers].sort((a, b) => byEnd(a, b) || byPrice(a, b) || byName(a, b));
  const scores = new Map(
    offers.map((o) => [o, scoreTerm(query, { name: o.name, brand: o.brand, description: '', category: '' })]),
  );
  return [...offers].sort((a, b) => scores.get(b)! - scores.get(a)! || byPrice(a, b) || byName(a, b));
}

/** Flyers for a store in this city, and those that run at every store of their chain. */
async function inCity(id: string): Promise<SQL | undefined> {
  const places = await db
    .selectDistinct({ city: storeLocations.city, province: storeLocations.province })
    .from(storeLocations);
  // One city can be spelled in several ways; the id is what they share.
  const spellings = places.filter((p) => cityId(p.city.trim(), p.province) === id);
  return or(
    isNull(flyers.storeLocationId),
    ...spellings.map((p) => and(eq(storeLocations.city, p.city), eq(storeLocations.province, p.province))),
  );
}

/** Offers on current flyers, each product once per flyer, cheapest first. */
export async function currentDeals(
  where: SQL | undefined,
  options: { cityId?: string; now: Date; limit: number },
): Promise<DealOffer[]> {
  const rows = await db
    // A product can have several hotspots on one flyer.
    .selectDistinct(offerColumns)
    .from(hotspots)
    .innerJoin(products, eq(hotspots.productId, products.id))
    .innerJoin(flyers, eq(hotspots.flyerId, flyers.id))
    .innerJoin(merchants, eq(flyers.merchantId, merchants.id))
    .leftJoin(storeLocations, eq(flyers.storeLocationId, storeLocations.id))
    .where(and(isCurrent(options.now), where, options.cityId ? await inCity(options.cityId) : undefined))
    .orderBy(asc(products.offerPrice), asc(products.id), asc(flyers.id))
    .limit(options.limit);
  return rows.map(toOffer);
}

/** Every offer a search finds, before any filter. */
async function findOffers({ query, cityId, wholeWords }: DealSearchInput, now: Date): Promise<DealOffer[]> {
  const options = { cityId, now, limit: MAX_MATCHES };
  if (wholeWords) {
    const wanted = wordsOf(query);
    if (wanted.length === 0) return [];
    return (await currentDeals(likelyMatch(wanted), options)).filter((offer) => hasWords(offer, wanted));
  }
  const words = searchWords(query);
  return words.length === 0 ? [] : currentDeals(matches(words, products.brand, products.name), options);
}

/** The same order, with the offers of these chains moved to the front. */
export function storesFirst(offers: DealOffer[], merchantIds: ReadonlySet<string>): DealOffer[] {
  if (merchantIds.size === 0) return offers;
  return [
    ...offers.filter((offer) => merchantIds.has(offer.merchantId)),
    ...offers.filter((offer) => !merchantIds.has(offer.merchantId)),
  ];
}

export async function searchDeals(input: DealSearchInput, now = new Date()) {
  const range: PriceRange = { minCents: input.minCents ?? null, maxCents: input.maxCents ?? null };
  const found = (await findOffers(input, now)).filter(
    (offer) => (!input.onSale || offer.regularPriceCents !== null) && inPriceRange(offer.priceCents, range),
  );

  // Counted before the store filter, so the filter keeps offering the stores that are not ticked.
  const stores = new Map<string, { merchantId: string; name: string; count: number }>();
  for (const { merchantId, merchantName } of found) {
    const store = stores.get(merchantId) ?? { merchantId, name: merchantName, count: 0 };
    store.count += 1;
    stores.set(merchantId, store);
  }

  const wanted = input.merchantIds?.length ? new Set(input.merchantIds) : null;
  const sorted = storesFirst(
    sortOffers(wanted ? found.filter((o) => wanted.has(o.merchantId)) : found, input.sort, input.query),
    new Set(input.firstMerchantIds),
  );
  const end = input.offset + input.limit;
  return {
    query: input.query,
    total: sorted.length,
    offers: sorted.slice(input.offset, end),
    stores: [...stores.values()].sort((a, b) => a.name.localeCompare(b.name)),
    nextOffset: end < sorted.length ? end : null,
  };
}

export interface DealDetails extends DealOffer {
  description: string;
  storeName: string | null;
  saveCents: number | null;
  unitPrice: UnitPrice | null;
  /** Decided here: the app never works out for itself whether an offer is current. */
  offerStatus: OfferStatus;
  /** Chains with a current price for this exact product, this one included. */
  compared: number;
  /** True only when at least one other chain was compared and none is cheaper. */
  isLowest: boolean;
}

/** Other chains' lowest current price for the same product. Distinct names are never guessed at. */
async function otherChainPrices(
  deal: DealOffer & { upc: string | null },
  now: Date,
): Promise<Map<string, number>> {
  const key = matchKey(deal);
  // The longest plain word narrows the search; the exact comparison is made below.
  const word = key
    .split(' ')
    .filter((w) => /^[a-z]{3,}$/.test(w))
    .sort((a, b) => b.length - a.length)[0];
  if (!word) return new Map();

  const rows = await db
    .selectDistinct({ ...offerColumns, upc: products.upc })
    .from(hotspots)
    .innerJoin(products, eq(hotspots.productId, products.id))
    .innerJoin(flyers, eq(hotspots.flyerId, flyers.id))
    .innerJoin(merchants, eq(flyers.merchantId, merchants.id))
    .leftJoin(storeLocations, eq(flyers.storeLocationId, storeLocations.id))
    .where(
      and(
        isCurrent(now),
        ne(merchants.id, deal.merchantId),
        or(
          matches([word], products.brand, products.name, products.unit),
          deal.upc ? eq(products.upc, deal.upc) : undefined,
        ),
        // A price in another city is no use to this shopper.
        deal.city ? or(isNull(flyers.storeLocationId), eq(storeLocations.city, deal.city)) : undefined,
      ),
    )
    .limit(MAX_MATCHES);

  const self = { matchKey: key, upc: normalizeUpc(deal.upc) };
  const lowest = new Map<string, number>();
  for (const row of rows) {
    const { priceCents } = toOffer(row);
    if (priceCents === null) continue;
    if (!isSameProduct({ matchKey: matchKey(row), upc: normalizeUpc(row.upc) }, self)) continue;
    lowest.set(row.merchantId, Math.min(priceCents, lowest.get(row.merchantId) ?? Infinity));
  }
  return lowest;
}

/** One product on its flyer. Null when unknown or only on a draft. */
export async function findDeal(productId: string, flyerId?: string, now = new Date()): Promise<DealDetails | null> {
  const rows = await db
    .select({
      ...offerColumns,
      description: products.description,
      upc: products.upc,
      storeName: storeLocations.name,
      status: flyers.status,
      validFrom: flyers.validFrom,
    })
    .from(products)
    .innerJoin(
      flyers,
      or(
        eq(flyers.id, products.flyerId),
        // Older products carry no flyer of their own; the ones they are placed on count.
        inArray(
          flyers.id,
          db.select({ id: hotspots.flyerId }).from(hotspots).where(eq(hotspots.productId, productId)),
        ),
      ),
    )
    .innerJoin(merchants, eq(flyers.merchantId, merchants.id))
    .leftJoin(storeLocations, eq(flyers.storeLocationId, storeLocations.id))
    .where(and(eq(products.id, productId), ne(flyers.status, 'draft'), flyerId ? eq(flyers.id, flyerId) : undefined))
    .orderBy(desc(flyers.createdAt), asc(flyers.id));

  // Without a flyer id: the newest flyer that is current, else the newest one.
  const row = rows.find((r) => offerStatus(r, now) === 'current') ?? rows[0];
  if (!row) return null;

  const offer = toOffer(row);
  const status = offerStatus(row, now);
  const others =
    status === 'current' && offer.priceCents !== null
      ? await otherChainPrices({ ...offer, upc: row.upc }, now)
      : new Map<string, number>();
  return {
    ...offer,
    description: row.description,
    storeName: row.storeName,
    saveCents: offer.regularPriceCents === null ? null : offer.regularPriceCents - offer.priceCents!,
    unitPrice: unitPrice(offer, offer.priceCents),
    offerStatus: status,
    compared: 1 + others.size,
    isLowest: others.size > 0 && Math.min(...others.values()) >= offer.priceCents!,
  };
}
