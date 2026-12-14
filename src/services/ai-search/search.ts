import { haversineKm } from '../locations.js';
import { findCandidates, rankCandidates, type CandidateFilter } from './match.js';
import { parseShoppingRequest } from './parse.js';
import { keywordsFrom, termsFor } from './rules.js';
import type { Candidate, ParseEngine, ShoppingItem } from './types.js';

export const CURRENCY = 'CAD' as const;

export interface SearchInput extends CandidateFilter {
  query: string;
  /** Rounded device position. Only used to show distances for this request; never stored. */
  latitude?: number;
  longitude?: number;
}

export interface Offer {
  merchantId: string;
  merchantName: string;
  storeName: string | null;
  city: string | null;
  distanceKm: number | null;
  priceCents: number | null;
  flyerId: string;
  flyerTitle: string;
  validFrom: string | null;
  validTo: string | null;
}

/** A further product that fits an item, shown under the best match. */
export interface ProductOption {
  product: ProductMatch['product'];
  priceCents: number | null;
  regularPriceCents: number | null;
  offer: Offer;
}

export interface ProductMatch {
  itemId: string;
  label: string;
  product: { id: string; name: string; brand: string; unit: string; imageUrl: string };
  priceCents: number | null;
  regularPriceCents: number | null;
  currency: typeof CURRENCY;
  best: Offer;
  alternatives: Offer[];
  /** Stores compared, the best one included. */
  compared: number;
  isLowest: boolean;
  /** Other current products that fit the item just as well, cheapest first. */
  others: ProductOption[];
}

export interface SearchResponse {
  query: string;
  status: 'ok' | 'partial' | 'none' | 'no_items';
  engine: ParseEngine;
  items: { id: string; label: string }[];
  assistantTitle: string;
  assistantSummary: string;
  disclaimer: string;
  matches: ProductMatch[];
  notFound: { itemId: string; label: string }[];
  basket: {
    itemCount: number;
    storesCount: number;
    totalCents: number;
    currency: typeof CURRENCY;
    items: { itemId: string; name: string; merchantName: string; priceCents: number }[];
  } | null;
  /** Set when the best offers are spread over several stores: the store that wins the most items. */
  shopOnlyAt: { merchantId: string; name: string } | null;
  /** Set when the request itself found nothing and these are matches for single words in it. */
  matchedBy?: 'keywords';
}

const DISCLAIMER =
  'Prices come from current store flyers and can change. Confirm in the flyer before you shop. Taxes, deposits and fees are extra.';
const WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'];

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const list = (labels: string[]) =>
  labels.length < 3 ? labels.join(' and ') : `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;

function toOffer(c: Candidate, here: Pick<SearchInput, 'latitude' | 'longitude'>): Offer {
  const distance =
    here.latitude != null && here.longitude != null && c.latitude != null && c.longitude != null
      ? Math.round(haversineKm(here.latitude, here.longitude, c.latitude, c.longitude) * 10) / 10
      : null;
  return {
    merchantId: c.merchantId,
    merchantName: c.merchantName,
    storeName: c.storeName,
    city: c.city,
    distanceKm: distance,
    priceCents: c.priceCents,
    flyerId: c.flyerId,
    flyerTitle: c.flyerTitle,
    validFrom: c.validFrom?.toISOString() ?? null,
    validTo: c.validTo?.toISOString() ?? null,
  };
}

const toProduct = (c: Candidate): ProductMatch['product'] => ({
  id: c.productId,
  name: c.name,
  brand: c.brand,
  unit: c.unit,
  imageUrl: c.imageUrl,
});

/** Pure: builds the response from parsed items and each item's candidate products. */
export function buildResponse(
  input: Pick<SearchInput, 'query' | 'latitude' | 'longitude'>,
  items: ShoppingItem[],
  engine: ParseEngine,
  candidatesByItem: Candidate[][],
): SearchResponse {
  const matches: ProductMatch[] = [];
  const notFound: SearchResponse['notFound'] = [];
  const rankedByItem = items.map((item, i) => rankCandidates(item, candidatesByItem[i] ?? []));
  // Each product is listed once, even when two items both fit it.
  const listed = new Set(rankedByItem.flatMap((ranked) => (ranked ? [ranked.best.productId] : [])));
  items.forEach((item, i) => {
    const itemId = `i${i + 1}`;
    const ranked = rankedByItem[i];
    if (!ranked) {
      notFound.push({ itemId, label: item.label });
      return;
    }
    const { best, alternatives, compared } = ranked;
    const others = ranked.others.filter((c) => !listed.has(c.productId));
    for (const c of others) listed.add(c.productId);
    matches.push({
      itemId,
      label: item.label,
      product: toProduct(best),
      priceCents: best.priceCents,
      regularPriceCents: best.regularPriceCents,
      currency: CURRENCY,
      best: toOffer(best, input),
      alternatives: alternatives.map((a) => toOffer(a, input)),
      compared,
      isLowest:
        best.priceCents != null && alternatives.every((a) => a.priceCents == null || a.priceCents >= best.priceCents!),
      others: others.map((c) => ({
        product: toProduct(c),
        priceCents: c.priceCents,
        regularPriceCents: c.regularPriceCents,
        offer: toOffer(c, input),
      })),
    });
  });

  const priced = matches.filter((m) => m.priceCents != null);
  const basket =
    priced.length === 0
      ? null
      : {
          itemCount: priced.length,
          storesCount: new Set(priced.map((m) => m.best.merchantId)).size,
          totalCents: priced.reduce((sum, m) => sum + m.priceCents!, 0),
          currency: CURRENCY,
          items: priced.map((m) => ({
            itemId: m.itemId,
            name: m.product.name,
            merchantName: m.best.merchantName,
            priceCents: m.priceCents!,
          })),
        };

  let shopOnlyAt: SearchResponse['shopOnlyAt'] = null;
  if (basket && basket.storesCount > 1) {
    const wins = new Map<string, { name: string; count: number }>();
    for (const m of matches) {
      const w = wins.get(m.best.merchantId) ?? { name: m.best.merchantName, count: 0 };
      w.count += 1;
      wins.set(m.best.merchantId, w);
    }
    const [merchantId, top] = [...wins.entries()].sort(
      (a, b) => b[1].count - a[1].count || a[1].name.localeCompare(b[1].name),
    )[0];
    shopOnlyAt = { merchantId, name: top.name };
  }

  const flyerCount = new Set(
    matches.flatMap((m) => [m.best, ...m.alternatives, ...m.others.map((o) => o.offer)].map((offer) => offer.flyerId)),
  ).size;
  const missing = list(notFound.map((n) => n.label));
  const found = matches.length;
  const total = items.length;

  let status: SearchResponse['status'];
  let assistantTitle: string;
  let assistantSummary: string;
  if (total === 0) {
    status = 'no_items';
    assistantTitle = 'What are you shopping for?';
    assistantSummary = 'I couldn’t spot a product in that. Try something like “milk, eggs and Pepsi”.';
  } else if (found === 0) {
    status = 'none';
    assistantTitle = total === 1 ? 'No match this week.' : 'No matches this week.';
    assistantSummary = `I couldn’t find ${missing} in any current flyer. Try a different brand or a simpler name, or check back when new flyers arrive.`;
  } else if (found < total) {
    status = 'partial';
    assistantTitle = `${found} of ${total} found.`;
    assistantSummary = `I found ${found} of your ${total} items across ${plural(flyerCount, 'flyer')}. I couldn’t find ${missing} in current flyers.`;
  } else {
    status = 'ok';
    assistantTitle = found === 1 ? 'Here’s your best match.' : `${WORDS[found] ?? found} finds, brought together.`;
    const choices = found === 1 ? 1 + matches[0].others.length : 0;
    assistantSummary =
      choices > 1
        ? `I found ${choices} products that match in ${plural(flyerCount, 'flyer')}, lowest price first. These are the current flyers, not every store.`
        : found === 1
        ? `I found it in ${plural(flyerCount, 'flyer')}. This is the lowest price among the offers compared below, not every store.`
        : `I found all ${found} items across ${plural(flyerCount, 'flyer')}. These are the lowest prices among the offers compared below, not every store.`;
  }

  return {
    query: input.query,
    status,
    engine,
    items: items.map((item, i) => ({ id: `i${i + 1}`, label: item.label })),
    assistantTitle,
    assistantSummary,
    disclaimer: DISCLAIMER,
    matches,
    notFound,
    basket,
    shopOnlyAt,
  };
}

/**
 * Pure: the answer for single words of the sentence. Only words with a match are listed, and there
 * is no basket or store advice, because a loose word match is not a shopping list. Null when no
 * word matches anything.
 */
export function buildKeywordResponse(
  input: Pick<SearchInput, 'query' | 'latitude' | 'longitude'>,
  items: ShoppingItem[],
  engine: ParseEngine,
  candidatesByItem: Candidate[][],
): SearchResponse | null {
  const hits = items
    .map((item, i) => ({ item, candidates: candidatesByItem[i] ?? [] }))
    .filter((h) => rankCandidates(h.item, h.candidates));
  // Two words often point at one product ("chocolate", "milk"): show it once.
  const shown = new Set<string>();
  const unique = hits.filter((h) => {
    const id = rankCandidates(h.item, h.candidates)!.best.productId;
    if (shown.has(id)) return false;
    shown.add(id);
    return true;
  });
  if (unique.length === 0) return null;

  const response = buildResponse(
    input,
    unique.map((h) => h.item),
    engine,
    unique.map((h) => h.candidates),
  );
  return {
    ...response,
    assistantTitle: 'Matches for your words.',
    assistantSummary: `I couldn’t match your request exactly, so here are current flyer products for ${list(unique.map((h) => `“${h.item.label}”`))}. Check they’re what you meant.`,
    basket: null,
    shopOnlyAt: null,
    matchedBy: 'keywords',
  };
}

export async function searchShoppingList(input: SearchInput): Promise<SearchResponse> {
  const { items, engine } = await parseShoppingRequest(input.query);
  const filter: CandidateFilter = { cityId: input.cityId, merchantId: input.merchantId };
  const candidatesFor = (list: ShoppingItem[]) => Promise.all(list.map((item) => findCandidates(item, filter)));

  const response = buildResponse(input, items, engine, await candidatesFor(items));
  if (response.matches.length > 0) return response;

  // Nothing was recognised or found: try the sentence's words one by one.
  const words = keywordsFrom(input.query).map((word) => ({
    label: word.charAt(0).toUpperCase() + word.slice(1),
    terms: termsFor(word),
  }));
  if (words.length === 0) return response;
  return buildKeywordResponse(input, words, engine, await candidatesFor(words)) ?? response;
}
