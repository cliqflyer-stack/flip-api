/**
 * What a watched word matches. A search may be generous, but the watch list is always on screen,
 * so words match whole: "ham" finds neither "shampoo" nor "hammer". Singular and plural are the
 * same word.
 */
import { and, or, sql, type SQL } from 'drizzle-orm';
import { products } from '../../db/schema.js';
import { normalizeText } from '../ai-search/rules.js';

/** "favorites" puts favourite stores first, each part cheapest first. */
export const WATCH_SORTS = ['price', 'favorites', 'relevance', 'ending'] as const;
export type WatchSort = (typeof WATCH_SORTS)[number];

export interface PriceRange {
  /** Null for an open end. */
  minCents: number | null;
  maxCents: number | null;
}

/** Joins words without saying anything about the product. */
const GLUE = new Set(['a', 'an', 'and', 'at', 'for', 'in', 'of', 'on', 'or', 'the', 'to', 'with']);

/** The words that count, lower case and without accents. "Lay's" is "lays" and "M&M's" is "mms". */
export function wordsOf(text: string): string[] {
  const joined = text.replace(/['’]/g, '').replace(/\b(\w)&(?=\w(s|S)?\b)/g, '$1');
  const words = normalizeText(joined)
    .split(/[\s-]+/)
    .filter((word) => word && word !== '%' && !GLUE.has(word));
  return [...new Set(words)];
}

/** The word and every singular it may be the plural of. English does not say which one is right. */
function forms(word: string): string[] {
  const found = [word];
  if (word.length > 2 && word.endsWith('s') && !word.endsWith('ss')) found.push(word.slice(0, -1));
  if (word.length > 4 && /(ch|sh|x|s|z|o)es$/.test(word)) found.push(word.slice(0, -2));
  if (word.length > 4 && word.endsWith('ies')) found.push(`${word.slice(0, -3)}y`);
  if (word.length > 4 && word.endsWith('ves')) found.push(`${word.slice(0, -3)}f`, `${word.slice(0, -3)}fe`);
  return found;
}

function hasEvery(text: readonly string[], wanted: readonly string[]): boolean {
  const known = new Set(text.flatMap(forms));
  return wanted.every((word) => forms(word).some((form) => known.has(form)));
}

/** True when the brand and name together hold every word. */
export const hasWords = (product: { brand: string; name: string }, wanted: readonly string[]): boolean =>
  hasEvery(wordsOf(`${product.brand} ${product.name}`), wanted);

/** True when two watched words would show the same deals, as "Eggs" and "egg" do. */
export const sameWords = (a: readonly string[], b: readonly string[]): boolean => hasEvery(a, b) && hasEvery(b, a);

/** The letters that a word shares with its singular and its plural. */
function stemOf(word: string): string {
  let stem = word;
  for (const form of forms(word)) while (!form.startsWith(stem)) stem = stem.slice(0, -1);
  // "berry" becomes "berries" and "knife" becomes "knives".
  return stem.length > 3 ? stem.replace(/(y|fe?)$/, '') : stem;
}

const ACCENTED = 'àáâãäåçèéêëìíîïñòóôõöùúûüýÿ';
const PLAIN = 'aaaaaaceeeeiiiinooooouuuuyy';
/** Without a counterpart in PLAIN these are removed, as in `wordsOf`. */
const REMOVED = "'’&";

/**
 * Narrows the products the database reads. It lets too much through, never too little; `hasWords`
 * decides.
 */
export function likelyMatch(wanted: readonly string[]): SQL | undefined {
  const text = sql`translate(lower(${products.brand} || ' ' || ${products.name}), ${ACCENTED + REMOVED}, ${PLAIN})`;
  return and(...wanted.map((word) => sql`${text} like ${`%${stemOf(word).replace(/[\\%_]/g, '\\$&')}%`}`));
}

export const anyLikelyMatch = (words: readonly (readonly string[])[]): SQL | undefined => or(...words.map(likelyMatch));

/** A product without a price is only left out once a range is set. */
export function inPriceRange(priceCents: number | null, { minCents, maxCents }: PriceRange): boolean {
  if (minCents === null && maxCents === null) return true;
  return priceCents !== null && priceCents >= (minCents ?? 0) && priceCents <= (maxCents ?? Infinity);
}
