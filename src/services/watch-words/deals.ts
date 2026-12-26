import { currentDeals, sortOffers, storesFirst, type DealOffer } from '../deal-search.js';
import { anyLikelyMatch, hasWords, inPriceRange, wordsOf, type PriceRange, type WatchSort } from './match.js';

/** Deals sent with each word; the rest are on the results screen. */
export const DEALS_PER_WORD = 10;
/** Most products read for all words together. */
const MAX_ROWS = 5000;

export interface WordSettings extends PriceRange {
  word: string;
  favoritesOnly: boolean;
  sort: WatchSort;
}

export interface WordDeals {
  id: string;
  total: number;
  offers: DealOffer[];
}

/** Today's deals for each word, in the order they came. Nothing is stored. */
export async function dealsForWords(
  input: { words: (WordSettings & { id: string })[]; cityId?: string; favoriteIds: string[] },
  now = new Date(),
): Promise<WordDeals[]> {
  const watched = input.words.map((settings) => ({ settings, wanted: wordsOf(settings.word) }));
  const searched = watched.map(({ wanted }) => wanted).filter((wanted) => wanted.length > 0);
  const offers =
    searched.length === 0
      ? []
      : await currentDeals(anyLikelyMatch(searched), { cityId: input.cityId, now, limit: MAX_ROWS });
  const favorites = new Set(input.favoriteIds);

  return watched.map(({ settings, wanted }) => {
    const found = offers.filter(
      (offer) =>
        wanted.length > 0 &&
        (!settings.favoritesOnly || favorites.has(offer.merchantId)) &&
        inPriceRange(offer.priceCents, settings) &&
        hasWords(offer, wanted),
    );
    const sorted =
      settings.sort === 'favorites'
        ? storesFirst(sortOffers(found, 'price', settings.word), favorites)
        : sortOffers(found, settings.sort, settings.word);
    return { id: settings.id, total: sorted.length, offers: sorted.slice(0, DEALS_PER_WORD) };
  });
}
