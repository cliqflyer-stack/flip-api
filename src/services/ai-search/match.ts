import { and, eq, gt, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { flyers, merchants, products, storeLocations } from '../../db/schema.js';
import { cityId } from '../locations.js';
import { normalizeText, tokenize } from './rules.js';
import type { Candidate, ShoppingItem } from './types.js';

/** Most rows read per item. Ranking happens in memory on these. */
const CANDIDATE_LIMIT = 300;
/** A product must cover at least this share of the item's words to count as a match. */
const MIN_SCORE = 0.5;
/** Products scoring within this of the best are treated as the same thing and compared on price. */
const SCORE_TOLERANCE = 0.15;
const MAX_ALTERNATIVES = 3;
const MAX_OTHERS = 8;

const toCents = (value: string | null): number | null => {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
};

const likeEscape = (word: string) => word.replace(/[\\%_]/g, '\\$&');

/** How well a product fits one search term, 0 to 1. Words in name or brand count in full. */
export function scoreTerm(term: string, c: Pick<Candidate, 'name' | 'brand' | 'description' | 'category'>): number {
  const words = tokenize(term);
  if (words.length === 0) return 0;
  const strong = new Set(tokenize(`${c.name} ${c.brand}`));
  const weak = new Set(tokenize(`${c.category} ${c.description}`));
  const phrase = normalizeText(`${c.name} ${c.brand}`);
  let score = 0;
  for (const w of words) {
    if (strong.has(w)) score += 1;
    // Prefix match so "egg" finds "eggland's" but not the other way round, and "2%" finds "2%".
    else if ([...strong].some((s) => s.length > w.length && s.startsWith(w) && w.length >= 3)) score += 0.9;
    else if (weak.has(w)) score += 0.5;
  }
  const coverage = score / words.length;
  // A whole phrase in the name beats the same words scattered around it.
  return phrase.includes(normalizeText(term)) ? Math.min(1, coverage + 0.05) : coverage;
}

export function scoreItem(item: ShoppingItem, c: Candidate): number {
  return Math.max(0, ...item.terms.map((t) => scoreTerm(t, c)));
}

export interface RankedMatch {
  best: Candidate;
  alternatives: Candidate[];
  /** How many stores were compared, the best one included. */
  compared: number;
  /** Other products that fit just as well, such as another variety or size, cheapest first. */
  others: Candidate[];
}

/** One product at one store, however many times its flyer shows it. */
const listingKey = (c: Candidate) =>
  [c.merchantId, normalizeText(`${c.brand} ${c.name}`), normalizeText(c.unit)].join('|');

/**
 * Picks the lowest price among the products that fit the item equally well, the cheapest
 * product of every other store as alternatives, and the remaining ones as others. Products
 * without a price only win when nothing else fits.
 */
export function rankCandidates(item: ShoppingItem, candidates: Candidate[]): RankedMatch | null {
  const scored = candidates
    .map((c) => ({ c, score: scoreItem(item, c) }))
    .filter((s) => s.score >= MIN_SCORE);
  if (scored.length === 0) return null;

  const top = Math.max(...scored.map((s) => s.score));
  const close = scored.filter((s) => s.score >= top - SCORE_TOLERANCE);
  close.sort(
    (a, b) =>
      (a.c.priceCents ?? Infinity) - (b.c.priceCents ?? Infinity) ||
      b.score - a.score ||
      a.c.name.localeCompare(b.c.name) ||
      a.c.productId.localeCompare(b.c.productId),
  );
  const priced = close.filter((s) => s.c.priceCents != null);
  const pool = priced.length > 0 ? priced : close;

  const best = pool[0].c;
  const alternatives: Candidate[] = [];
  const stores = new Set([best.merchantId]);
  for (const { c } of pool.slice(1)) {
    if (stores.has(c.merchantId)) continue;
    stores.add(c.merchantId);
    alternatives.push(c);
    if (alternatives.length === MAX_ALTERNATIVES) break;
  }
  const listed = new Set([best, ...alternatives].map(listingKey));
  const others: Candidate[] = [];
  for (const { c } of close) {
    if (others.length === MAX_OTHERS) break;
    const key = listingKey(c);
    if (listed.has(key)) continue;
    listed.add(key);
    others.push(c);
  }
  return { best, alternatives, compared: 1 + alternatives.length, others };
}

export interface CandidateFilter {
  cityId?: string;
  merchantId?: string;
}

/** Products on a published, current flyer that mention any word of the item. */
export async function findCandidates(item: ShoppingItem, filter: CandidateFilter = {}): Promise<Candidate[]> {
  const words = [...new Set(item.terms.flatMap(tokenize))];
  if (words.length === 0) return [];

  const fields = [products.name, products.brand, products.category, products.description];
  const wordMatches: SQL[] = words.flatMap((w) =>
    fields.map((f) => sql`${f} ilike ${`%${likeEscape(w)}%`} escape '\\'`),
  );
  const now = new Date();
  const conditions: (SQL | undefined)[] = [
    or(...wordMatches),
    eq(flyers.status, 'published'),
    or(isNull(flyers.validFrom), lte(flyers.validFrom, now)),
    or(isNull(flyers.validTo), gt(flyers.validTo, now)),
  ];
  if (filter.merchantId) conditions.push(eq(flyers.merchantId, filter.merchantId));

  const rows = await db
    .select({
      productId: products.id,
      name: products.name,
      brand: products.brand,
      description: products.description,
      category: products.category,
      unit: products.unit,
      imageUrl: products.imageUrl,
      offerPrice: products.offerPrice,
      regularPrice: products.regularPrice,
      flyerId: flyers.id,
      flyerTitle: flyers.title,
      validFrom: flyers.validFrom,
      validTo: flyers.validTo,
      merchantId: merchants.id,
      merchantName: merchants.name,
      storeName: storeLocations.name,
      city: storeLocations.city,
      province: storeLocations.province,
      latitude: storeLocations.latitude,
      longitude: storeLocations.longitude,
    })
    .from(products)
    .innerJoin(flyers, eq(products.flyerId, flyers.id))
    .innerJoin(merchants, eq(flyers.merchantId, merchants.id))
    .leftJoin(storeLocations, eq(flyers.storeLocationId, storeLocations.id))
    .where(and(...conditions))
    .limit(CANDIDATE_LIMIT);

  const candidates = rows.map<Candidate>((r) => {
    const offer = toCents(r.offerPrice);
    const regular = toCents(r.regularPrice);
    return {
      productId: r.productId,
      name: r.name,
      brand: r.brand,
      description: r.description,
      category: r.category,
      unit: r.unit ?? 'each',
      imageUrl: r.imageUrl,
      priceCents: offer ?? regular,
      regularPriceCents: offer != null && regular != null && regular > offer ? regular : null,
      flyerId: r.flyerId,
      flyerTitle: r.flyerTitle,
      validFrom: r.validFrom,
      validTo: r.validTo,
      merchantId: r.merchantId,
      merchantName: r.merchantName,
      storeName: r.storeName ?? null,
      city: r.city ?? null,
      cityId: r.city && r.province ? cityId(r.city, r.province) : null,
      latitude: r.latitude,
      longitude: r.longitude,
    };
  });

  // A flyer with no store location is valid everywhere; one tied to a store only in its city.
  return filter.cityId ? candidates.filter((c) => c.cityId == null || c.cityId === filter.cityId) : candidates;
}
