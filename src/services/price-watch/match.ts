/**
 * Recognises a product in a later flyer, where it is a new row with a new id.
 *
 * Flyers are read by OCR, so the same size can sit in the name ("... 100ml", "each") or in the
 * unit ("100ml"), and the brand may be missing from its own field. The key is therefore the set
 * of words, whichever field they came from. It has to match exactly: a different size is a
 * different product, and a missed price drop is better than a false one.
 */
const SIZE_UNIT = /(\d)\s+(ml|l|g|kg|mg|mcg|iu|oz|lb|lbs|s|ct|pk|pack)\b/g;

/** Says nothing about which product it is. */
const FILLER_UNITS = new Set(['', 'each', 'ea']);

const normalize = (text: string) =>
  text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ'’®™]/g, '')
    // "12x355 mL" and "12 × 355ml" are the same pack.
    .replace(/(\d)\s*[x×]\s*(?=\d)/g, '$1 x ')
    // Keep decimals ("1.5 L"), drop every other separator.
    .replace(/(\d)\.(?=\d)/g, '$1_')
    .replace(/[^a-z0-9_]+/g, ' ')
    .trim()
    .replace(SIZE_UNIT, '$1$2');

export interface Matchable {
  name: string;
  brand: string;
  unit: string | null;
}

export function matchKey({ name, brand, unit }: Matchable): string {
  const title = normalize(`${brand} ${name}`);
  const size = normalize(unit ?? '');
  // A unit without a number ("kg", "lb") matters for produce, but is noise (and sometimes
  // misread) once the name itself carries a size.
  const useUnit = !FILLER_UNITS.has(size) && (/\d/.test(size) || !/\d/.test(title));
  const words = `${title} ${useUnit ? size : ''}`.split(' ').filter(Boolean);
  return [...new Set(words)].sort().join(' ');
}

/** Digits only; null when there is no usable code. */
export function normalizeUpc(upc: string | null): string | null {
  const digits = (upc ?? '').replace(/\D/g, '').replace(/^0+/, '');
  return digits.length >= 6 ? digits : null;
}

/** Codes decide when both sides have one, otherwise the words do. */
export function isSameProduct(
  a: { matchKey: string; upc: string | null },
  b: { matchKey: string; upc: string | null },
): boolean {
  if (a.upc && b.upc) return a.upc === b.upc;
  return a.matchKey !== '' && a.matchKey === b.matchKey;
}
